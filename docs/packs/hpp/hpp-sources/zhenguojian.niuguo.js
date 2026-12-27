globalThis.fetch = globalThis.fetch || ((url, options) => globalThis.__hghubFetch ? globalThis.__hghubFetch(url, options) : Promise.reject(new Error("host fetch is not ready")));
// src/_shared/cache.js — 單檔外掛共用的輕量快取層（由 scripts/build.mjs 內嵌）
// 純函式模組：不 import、不相依 host 以外的全域。
function createCache(hg, namespace, options = {}) {
  const clock = typeof options.now === 'function' ? options.now : () => Date.now();
  const prefix = String(namespace || 'cache') + '.';
  const memory = new Map();
  const inflight = new Map();
  const defaultTtlSec = options.ttlSec || 3600;

  function keyOf(key) { return prefix + (key === '' ? '' : String(key)); }

  function decode(raw) {
    if (!raw || typeof raw !== 'object') return null;
    let current = raw;
    for (let depth = 0; depth < 4; depth++) {
      if (typeof current.at === 'number' && 'v' in current) return current;
      const row = current && typeof current === 'object' ? current : {};
      if ('value' in row && typeof row.value === 'object') { current = row.value; continue; }
      if ('v' in row && typeof row.v === 'object' && current.at == null) { current = row.v; continue; }
      return null;
    }
    return null;
  }

  async function readStorage(key) {
    try {
      const raw = await hg.storage.get(keyOf(key));
      const record = decode(raw);
      if (record) return record;
      // 相容既有 {t,v} / {value} 外包裝：轉成 helper 內部格式。at=0 表示舊值已過期可 SWR 更新。
      let current = raw;
      for (let depth = 0; depth < 4; depth++) {
        if (current && typeof current === 'object' && 'at' in current && 'v' in current) return { v: current.v, at: Number(current.at) };
        const row = current && typeof current === 'object' ? current : {};
        if ('value' in row && typeof row.value === 'object') { current = row.value; continue; }
        if ('v' in row && row.t != null) return { v: row.v, at: 0 };
        break;
      }
      return null;
    } catch { return null; }
  }

  async function writeStorage(key, value, ttlSec) {
    const record = { v: value, at: clock() };
    memory.set(key, record);
    try { await hg.storage.set(keyOf(key), record, { ttlSec: ttlSec || defaultTtlSec }); } catch {}
    return record;
  }

  // loader: () => Promise<value>。SWR：過期先回，背景更新。
  async function get(key, loader, settings = {}) {
    const maxAgeMs = settings.maxAgeMs == null ? (options.maxAgeMs || 300000) : settings.maxAgeMs;
    const swrMs = settings.swrMs == null ? (options.swrMs || 86400000) : settings.swrMs;
    const ttlSec = settings.ttlSec || defaultTtlSec;
    const now = clock();
    const cached = decode(memory.get(key)) || await readStorage(key);
    const currentAt = cached ? cached.at : now;
    if (cached && Number.isFinite(cached.at)) {
      // 舊格式 {t,v} 沒有時間戳，相容既有行為：直接使用其值。
      if (cached.at === 0) return { value: cached.v, stale: false, refreshing: false };
      const age = now - (Number.isFinite(currentAt) ? currentAt : cached.at);
      if (age >= 0 && age < maxAgeMs) return { value: cached.v, stale: false, refreshing: false };
      if (age >= 0 && age < swrMs) {
        // 背景更新：不阻塞回傳；同一 key 同時只跑一個 refresh。
        if (!inflight.has(key)) {
          const task = Promise.resolve().then(loader).then(value => writeStorage(key, value, ttlSec)).catch(() => null).finally(() => { inflight.delete(key); });
          inflight.set(key, task);
        }
        return { value: cached.v, stale: true, refreshing: true };
      }
    }
    // 沒快取或已超過 SWR 視窗：阻塞等待。
    if (inflight.has(key)) {
      const fresh = await inflight.get(key);
      if (fresh) return { value: fresh.v, stale: false, refreshing: false };
    }
    const value = await loader();
    const record = await writeStorage(key, value, ttlSec);
    return { value: record.v, stale: false, refreshing: false };
  }

  async function set(key, value, ttlSec) {
    const record = await writeStorage(key, value, ttlSec);
    return record.v;
  }

  async function invalidate(key) {
    memory.delete(key);
    inflight.delete(key);
    try { await hg.storage.delete(keyOf(key)); } catch {}
  }

  async function invalidatePrefix(prefixOnly) {
    const p = prefix + String(prefixOnly || '');
    for (const key of [...memory.keys()]) if (key.startsWith(prefixOnly || '')) memory.delete(key);
    try {
      const keys = typeof hg.storage.keys === 'function' ? await hg.storage.keys(p) : [];
      await Promise.all(keys.map(key => hg.storage.delete(key).catch(() => {})));
    } catch {}
  }

  return { get, set, invalidate, invalidatePrefix, keyOf };
}

// 一般封面 ImageRef 穩定性：把 URL 標準化，禁止時戳／亂數 query 破壞 host 變換快取鍵。
const IMAGE_REF_NOISE = new Set(['t', '_t', 'ts', '_ts', 'timestamp', 'rand', 'random', 'nonce']);

function stableImageRef(url, headers) {
  const raw = String(url == null ? '' : url).trim();
  if (!raw) return '';
  if (/^data:/i.test(raw)) return raw; // data URI 本身穩定
  if (!/^https?:\/\//i.test(raw)) return raw; // 相對路徑由 host 解析，不改動
  // 逐段移除追蹤參數，其餘位元組原樣保留：CDN 簽章比對的是原始查詢字串，
  // 用 URL 物件重新序列化會把 "=" 等字元編碼成 %3D，簽章就失效了（403）。
  const queryAt = raw.indexOf('?');
  if (queryAt < 0) return raw.split('#')[0];
  const cut = raw.indexOf('#', queryAt);
  const head = raw.slice(0, queryAt);
  const query = raw.slice(queryAt + 1, cut < 0 ? raw.length : cut);
  const kept = query.split('&').filter(part => part && !IMAGE_REF_NOISE.has(part.split('=')[0]));
  return head + (kept.length ? '?' + kept.join('&') : '');
}

export const meta = {
  category: 'drama',
  updateUrl: 'https://raw.githubusercontent.com/davncl-star/hghub-hongguo-plugins/main/dist/niuguo.js',
  id: 'zhenguojian.niuguo',
  name: '牛果',
  version: '0.6.22',
  protocol: 1,
  kind: 'source',
  description: '牛果短劇：/list、/detail 加密回傳與 jx 解析播放',
  homepage: 'https://ccc.chaojichaojichanga.com:35620/',
  defaultHeaders: { Referer: 'https://ccc.chaojichaojichanga.com:35620/' },
  timeouts: { read: 20, detail: 20, playback: 20 }
};

const SITE = 'https://ccc.chaojichaojichanga.com:35620';
// 以下兩個解析服務網域與 TYPE_ID / DEFAULT_ORDER 都是上游公開常數，不是使用者憑據。
const PARSE_BASES = ['http://ccs.jshh.gzbaoxian.com', 'http://101.42.92.211:5560'];
const TYPE_ID = '5';
const DEFAULT_ORDER = '最新';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
// 上游 type_id 語意已實測：1=电影、2=电视剧、3=综艺、4=动漫、5=短剧。
// class 參數是子分類（''=全部），不是主分類，帶主分類 id 會被上游當成空結果。
const CATEGORIES = [
  { id: '1', label: '电影' },
  { id: '2', label: '电视剧' },
  { id: '3', label: '综艺' },
  { id: '4', label: '动漫' },
  { id: '5', label: '短剧' }
];

function object(value) { return value && typeof value === 'object' && !Array.isArray(value) ? value : {}; }
function list(value) { return Array.isArray(value) ? value : []; }
function text(value) { return value == null ? '' : String(value).trim(); }
function firstText(...values) { for (const value of values) { const out = text(value); if (out) return out; } return ''; }
function integer(value) { const n = Number(value); return Number.isSafeInteger(n) ? n : 0; }
function truncate(value, limit) { const chars = [...text(value)]; return chars.length > limit ? chars.slice(0, limit).join('') : chars.join(''); }
function pluginError(hg, code, message, options) { throw new hg.PluginError(code, message, options); }
function cancelled(hg, ctx) { if (ctx && ctx.signal && ctx.signal.aborted) pluginError(hg, 'CANCELLED', '操作已取消'); }
function query(values) { return Object.keys(values).map(key => encodeURIComponent(key) + '=' + encodeURIComponent(String(values[key]))).join('&'); }
function findString(node, keys) { for (const key of keys) { const value = text(node[key]); if (value) return value; } return ''; }
function findInt(node, keys) { for (const key of keys) { const n = integer(node[key]); if (n) return n; } return 0; }
function findList(node, keys) { for (const key of keys) { if (Array.isArray(node[key])) return node[key]; } return null; }
function validSeries(value) { const raw = text(value); return raw.length > 0 && raw.length <= 128 && !/[\s:/\\\x00-\x1f]/.test(raw); }
function absoluteURL(value, base) {
  const raw = text(value);
  if (!raw) return '';
  if (/^https?:\/\//i.test(raw)) return raw;
  if (raw.startsWith('//')) return 'https:' + raw;
  try { const parsed = new URL(raw, base || SITE + '/'); if (/^https?:$/i.test(parsed.protocol)) return parsed.toString(); } catch {}
  return '';
}
function decodeText(hg, data) {
  if (typeof hg.codec.utf8Decode === 'function') return hg.codec.utf8Decode(data);
  if (typeof hg.codec.decodeText === 'function') return hg.codec.decodeText(data);
  return text(data);
}
function parseID(id) {
  const parts = text(id).split(':');
  if (parts[0] !== 'niuguo') return '';
  return parts.length >= 2 && validSeries(parts[1]) ? parts[1] : '';
}
function parseEpisode(id) {
  const parts = text(id).split(':');
  if (parts.length !== 3 || parts[0] !== 'niuguo' || !validSeries(parts[1])) return null;
  const index = integer(parts[2]);
  return index > 0 && /^[0-9]{1,6}$/.test(parts[2]) ? { seriesID: parts[1], index } : null;
}
function episodeNumber(title, fallback) {
  const match = /([0-9]{1,6})/.exec(text(title));
  const value = match ? integer(match[1]) : 0;
  return value > 0 ? value : fallback;
}

// host 未提供 AES 時的備援：AES-128-ECB 解密 + PKCS7 去填充（純 JS，無 import）。
const INV_S = [
  0x52,0x09,0x6a,0xd5,0x30,0x36,0xa5,0x38,0xbf,0x40,0xa3,0x9e,0x81,0xf3,0xd7,0xfb,
  0x7c,0xe3,0x39,0x82,0x9b,0x2f,0xff,0x87,0x34,0x8e,0x43,0x44,0xc4,0xde,0xe9,0xcb,
  0x54,0x7b,0x94,0x32,0xa6,0xc2,0x23,0x3d,0xee,0x4c,0x95,0x0b,0x42,0xfa,0xc3,0x4e,
  0x08,0x2e,0xa1,0x66,0x28,0xd9,0x24,0xb2,0x76,0x5b,0xa2,0x49,0x6d,0x8b,0xd1,0x25,
  0x72,0xf8,0xf6,0x64,0x86,0x68,0x98,0x16,0xd4,0xa4,0x5c,0xcc,0x5d,0x65,0xb6,0x92,
  0x6c,0x70,0x48,0x50,0xfd,0xed,0xb9,0xda,0x5e,0x15,0x46,0x57,0xa7,0x8d,0x9d,0x84,
  0x90,0xd8,0xab,0x00,0x8c,0xbc,0xd3,0x0a,0xf7,0xe4,0x58,0x05,0xb8,0xb3,0x45,0x06,
  0xd0,0x2c,0x1e,0x8f,0xca,0x3f,0x0f,0x02,0xc1,0xaf,0xbd,0x03,0x01,0x13,0x8a,0x6b,
  0x3a,0x91,0x11,0x41,0x4f,0x67,0xdc,0xea,0x97,0xf2,0xcf,0xce,0xf0,0xb4,0xe6,0x73,
  0x96,0xac,0x74,0x22,0xe7,0xad,0x35,0x85,0xe2,0xf9,0x37,0xe8,0x1c,0x75,0xdf,0x6e,
  0x47,0xf1,0x1a,0x71,0x1d,0x29,0xc5,0x89,0x6f,0xb7,0x62,0x0e,0xaa,0x18,0xbe,0x1b,
  0xfc,0x56,0x3e,0x4b,0xc6,0xd2,0x79,0x20,0x9a,0xdb,0xc0,0xfe,0x78,0xcd,0x5a,0xf4,
  0x1f,0xdd,0xa8,0x33,0x88,0x07,0xc7,0x31,0xb1,0x12,0x10,0x59,0x27,0x80,0xec,0x5f,
  0x60,0x51,0x7f,0xa9,0x19,0xb5,0x4a,0x0d,0x2d,0xe5,0x7a,0x9f,0x93,0xc9,0x9c,0xef,
  0xa0,0xe0,0x3b,0x4d,0xae,0x2a,0xf5,0xb0,0xc8,0xeb,0xbb,0x3c,0x83,0x53,0x99,0x61,
  0x17,0x2b,0x04,0x7e,0xba,0x77,0xd6,0x26,0xe1,0x69,0x14,0x63,0x55,0x21,0x0c,0x7d
];
const SBOX = new Uint8Array(256);
for (let i = 0; i < 256; i++) SBOX[INV_S[i]] = i;
function gmul(x, y) {
  let result = 0;
  for (let i = 0; i < 8; i++) {
    if (y & 1) result ^= x;
    const high = x & 0x80;
    x = (x << 1) & 0xff;
    if (high) x ^= 0x1b;
    y >>= 1;
  }
  return result;
}
function expandKey(key) {
  const words = [];
  for (let i = 0; i < 4; i++) words.push([key[4 * i], key[4 * i + 1], key[4 * i + 2], key[4 * i + 3]]);
  let rcon = 1;
  for (let i = 4; i < 44; i++) {
    const temp = words[i - 1].slice();
    if (i % 4 === 0) {
      const first = temp[0];
      temp[0] = SBOX[temp[1]] ^ rcon;
      temp[1] = SBOX[temp[2]];
      temp[2] = SBOX[temp[3]];
      temp[3] = SBOX[first];
      rcon = gmul(rcon, 2);
    }
    words.push(words[i - 4].map((value, index) => value ^ temp[index]));
  }
  const roundKeys = new Uint8Array(176);
  for (let i = 0; i < 44; i++) roundKeys.set(words[i], i * 4);
  return roundKeys;
}
function decryptBlock(block, roundKeys) {
  const state = Uint8Array.from(block);
  const addRound = round => { for (let i = 0; i < 16; i++) state[i] ^= roundKeys[round * 16 + i]; };
  const invShift = () => {
    const copy = new Uint8Array(16);
    for (let row = 0; row < 4; row++) for (let col = 0; col < 4; col++) copy[col * 4 + row] = state[((col - row + 4) % 4) * 4 + row];
    state.set(copy);
  };
  addRound(10);
  for (let round = 9; round >= 1; round--) {
    invShift();
    for (let i = 0; i < 16; i++) state[i] = INV_S[state[i]];
    addRound(round);
    for (let col = 0; col < 4; col++) {
      const at = col * 4, a = state[at], b = state[at + 1], c = state[at + 2], d = state[at + 3];
      state[at] = gmul(a, 14) ^ gmul(b, 11) ^ gmul(c, 13) ^ gmul(d, 9);
      state[at + 1] = gmul(a, 9) ^ gmul(b, 14) ^ gmul(c, 11) ^ gmul(d, 13);
      state[at + 2] = gmul(a, 13) ^ gmul(b, 9) ^ gmul(c, 14) ^ gmul(d, 11);
      state[at + 3] = gmul(a, 11) ^ gmul(b, 13) ^ gmul(c, 9) ^ gmul(d, 14);
    }
  }
  invShift();
  for (let i = 0; i < 16; i++) state[i] = INV_S[state[i]];
  addRound(0);
  return state;
}
function aesEcbDecrypt(data, key) {
  if (!data.length || data.length % 16) throw new Error('invalid AES block');
  const roundKeys = expandKey(key), plain = new Uint8Array(data.length);
  for (let offset = 0; offset < data.length; offset += 16) plain.set(decryptBlock(data.slice(offset, offset + 16), roundKeys), offset);
  const pad = plain[plain.length - 1];
  if (pad < 1 || pad > 16 || pad > plain.length) throw new Error('invalid PKCS7 padding');
  for (let i = plain.length - pad; i < plain.length; i++) if (plain[i] !== pad) throw new Error('invalid PKCS7 padding');
  return plain.slice(0, plain.length - pad);
}
function requestURI(url) {
  try { const parsed = new URL(url); return parsed.pathname + parsed.search; }
  catch { return url; }
}
function keyFromURI(hg, uri) {
  const bytes = hg.codec.utf8Encode(uri);
  const key = new Uint8Array(16);
  key.set(bytes.slice(0, 16));
  return key;
}
function candidateURIs(url) {
  try {
    const parsed = new URL(url), values = parsed.searchParams, out = [];
    if (parsed.pathname === '/list') {
      // 上游Go測試用 class/order/page 順序；actual URI 失敗時再試這個順序。
      const build = category => parsed.pathname + '?class=' + encodeURIComponent(category) +
        '&order=' + encodeURIComponent(values.get('order') || DEFAULT_ORDER) +
        '&page=' + encodeURIComponent(values.get('page') || '1');
      out.push(build(values.get('class') || ''));
      if (values.get('class')) out.push(build(''));
    }
    return out;
  } catch { return []; }
}
function parsePlain(hg, body) {
  try { const decoded = JSON.parse(body); if (object(decoded) === decoded) return decoded; }
  catch {}
  pluginError(hg, 'UPSTREAM_CHANGED', '牛果回傳資料格式無效');
}
function decryptResponse(hg, body, url) {
  const rawText = text(body);
  if (!rawText) pluginError(hg, 'UPSTREAM_CHANGED', '牛果回傳了空資料');
  let raw = null;
  try { raw = hg.codec.base64Decode(rawText); } catch {}
  if (!raw || !raw.length || raw.length % 16 !== 0) return parsePlain(hg, rawText);
  for (const uri of [requestURI(url), ...candidateURIs(url)]) {
    try {
      const key = keyFromURI(hg, uri);
      const plain = typeof hg.crypto.aesDecrypt === 'function'
        ? hg.crypto.aesDecrypt({ mode: 'ecb', key, padding: 'pkcs7' }, raw)
        : aesEcbDecrypt(raw, key);
      const decoded = JSON.parse(decodeText(hg, plain));
      if (object(decoded) === decoded) return decoded;
    } catch {}
  }
  return parsePlain(hg, rawText);
}
function catalogRows(data) {
  const direct = findList(data, ['list', 'data']);
  if (direct) return direct;
  return list(findList(object(data.data), ['list']));
}
function detailNode(data) {
  let node = object(object(data).data || data);
  const listed = findList(node, ['list']);
  if (listed && listed.length) node = object(listed[0]);
  return node;
}
function mapDrama(node, base) {
  const row = object(node);
  const seriesID = findString(row, ['vod_id', 'vodId', 'id']);
  if (!validSeries(seriesID)) return null;
  const title = findString(row, ['vod_name', 'vodName', 'title']);
  if (!title) return null;
  const total = findInt(row, ['vod_total', 'total', 'episodes']);
  const item = {
    id: 'niuguo:' + seriesID, title: truncate(title, 256), type: 'series',
    description: findString(row, ['vod_content', 'vod_blurb', 'vodContent', 'desc'])
  };
  if (total > 0) item.episodeCount = total;
  const category = findString(row, ['type_name', 'typeName']);
  if (category) item.category = category;
  const tags = [];
  const rawTag = row.vod_tag;
  for (const value of Array.isArray(rawTag) ? rawTag : text(rawTag).split(/[,，]/)) {
    const tag = truncate(firstText(value, object(value).name, object(value).title), 48);
    if (tag && !tags.includes(tag) && tags.length < 16) tags.push(tag);
  }
  if (tags.length) item.tags = tags;
  const remark = findString(row, ['vod_remarks', 'vodRemarks']);
  if (remark && !item.description) item.description = remark;
  const cover = absoluteURL(firstText(row.vod_pic, row.vodPic, row.cover), base);
  if (cover) item.cover = { url: cover, headers: { Referer: SITE + '/' } };
  return item;
}
function episodesFrom(node) {
  // 上游一個分集常有多個線路：部分 player 直接給 https m3u8，部分只給 jx 解析 id。
  // jx 端點常整批失效，因此同一 index 要優先保留可直連的位址。
  const byIndex = new Map();
  const lines = [];
  const append = (title, internal) => {
    internal = text(internal);
    if (!internal) return;
    const index = episodeNumber(title, byIndex.size + 1);
    const direct = /^https?:\/\//i.test(internal);
    lines.push({ title: text(title), internal, direct });
    const previous = byIndex.get(index);
    if (!previous) {
      byIndex.set(index, { index, title: truncate(text(title) || ('第' + index + '集'), 256), internal, direct });
      return;
    }
    // https 直連優先於 http，也優先於需要 jx 解析的內部 id
    const better = (direct && !previous.direct) || (/^https:/i.test(internal) && !/^https:/i.test(previous.internal) && previous.direct);
    if (better) { previous.internal = internal; previous.direct = direct; }
  };
  const sourceList = list(node.sources);
  for (const source of sourceList) {
    for (const entry of list(object(source).episodes)) {
      const row = object(entry);
      append(findString(row, ['name', 'title']), findString(row, ['url', 'playUrl']));
    }
  }
  if (!byIndex.size) {
    for (const raw of list(node.vod_play_url)) {
      for (const line of text(raw).split('#')) {
        const at = line.indexOf('$');
        if (at >= 0) append(line.slice(0, at), line.slice(at + 1));
      }
    }
  }
  // 電影類內容每個線路各一段，標題是「搶先／高清中字」這類線路名而非集數，
  // 這時應合併成單一「全集」，否則會出現十幾個假分集。
  const movieLike = sourceList.length > 1
    && sourceList.every(source => list(object(source).episodes).length === 1)
    && lines.length > 1 && !lines.some(line => /[0-9]/.test(line.title));
  if (movieLike) {
    const pick = lines.find(line => /^https:/i.test(line.internal)) || lines[0];
    return [{ index: 1, title: '全集', internal: pick.internal }];
  }
  const episodes = [...byIndex.values()].sort((a, b) => a.index - b.index);
  return episodes.map(({ index, title, internal }) => ({ index, title, internal }));
}

export default function createPlugin(hg) {
  const episodeInternal = new Map();
  const detailCache = new Map();

  async function fetchData(path, values, ctx) {
    cancelled(hg, ctx);
    const url = SITE + path + '?' + query(values);
    const response = await hg.http.fetch({
      url, headers: {
        'User-Agent': UA, Accept: '*/*', 'Accept-Language': 'zh-CN,zh;q=0.9', Referer: SITE + '/'
      }, responseType: 'text', signal: ctx.signal, timeoutMs: 20000, maxBytes: 8 * 1024 * 1024, retry: 1,
      credentials: 'omit', cache: { ttlSec: 300, staleIfErrorSec: 86400 }
    });
    if (!response.ok) pluginError(hg, 'UPSTREAM_ERROR', '牛果暫時不可用', { retryable: response.status >= 500, details: { status: response.status, url } });
    return decryptResponse(hg, text(response.data), url);
  }
  async function catalog(page, category, keyword, ctx) {
    const data = await fetchData('/list', {
      area: '', class: '', order: DEFAULT_ORDER, page: String(page),
      state: '', type_id: category || TYPE_ID, wd: keyword, year: ''
    }, ctx);
    const items = [], seen = new Set();
    for (const entry of catalogRows(data)) {
      const item = mapDrama(entry, SITE + '/');
      if (item && !seen.has(item.id)) { seen.add(item.id); items.push(item); }
    }
    return { items, hasMore: items.length > 0 };
  }
  async function detailData(seriesID, ctx) {
    if (detailCache.has(seriesID)) return detailCache.get(seriesID);
    const data = await fetchData('/detail', { vod_id: seriesID }, ctx);
    const node = detailNode(data);
    const episodes = episodesFrom(node);
    if (!episodes.length) pluginError(hg, 'UPSTREAM_CHANGED', '牛果詳情沒有可播放分集');
    const result = { node, episodes };
    detailCache.set(seriesID, result);
    for (const episode of episodes) episodeInternal.set('niuguo:' + seriesID + ':' + episode.index, episode.internal);
    return result;
  }
  async function resolveStream(internalID, ctx) {
    // 詳情裡的線路若已是絕對位址，直接用，不必再過 jx 解析。
    if (/^https?:\/\//i.test(internalID)) {
      return {
        streams: [{ url: internalID, format: /\.m3u8(?:[?#]|$)/i.test(internalID) ? 'hls' : 'progressive', headers: { Referer: SITE + '/', 'User-Agent': UA } }],
        servers: [{ id: 'main', label: '主線路' }]
      };
    }
    let lastCode = 'UPSTREAM_ERROR';
    for (const base of PARSE_BASES) {
      for (const script of ['qy.php', 'dj.php']) {
        cancelled(hg, ctx);
        const url = base + '/jx/' + script + '?url=' + encodeURIComponent(internalID);
        let response;
        try {
          response = await hg.http.fetch({
            url, headers: { 'User-Agent': UA, Accept: '*/*', Referer: base + '/' },
            responseType: 'text', signal: ctx.signal, timeoutMs: 15000, maxBytes: 2 * 1024 * 1024, retry: 0,
            credentials: 'omit', cache: { ttlSec: 300, staleIfErrorSec: 86400 }
          });
        } catch (error) {
          lastCode = object(error).code === 'CANCELLED' ? 'CANCELLED' : 'UPSTREAM_ERROR';
          if (lastCode === 'CANCELLED') throw error;
          continue;
        }
        if (!response.ok) { lastCode = 'UPSTREAM_ERROR'; continue; }
        let data;
        try { data = JSON.parse(text(response.data)); } catch { lastCode = 'UPSTREAM_CHANGED'; continue; }
        const address = findString(object(data), ['url', 'playUrl', 'videoUrl']);
        if (!/^https?:\/\//i.test(address)) { lastCode = 'UPSTREAM_CHANGED'; continue; }
        return {
          streams: [{ url: address, format: /\.m3u8(?:[?#]|$)/i.test(address) ? 'hls' : 'progressive', headers: { Referer: base + '/', 'User-Agent': UA } }],
          servers: [{ id: 'main', label: '主線路' }]
        };
      }
    }
    // 上游 48 個 jx 解析器已全數失效或回加密內容，djzy（牛牛短劇）型分集只剩內部 id 時無法還原播放位址。
    const message = lastCode === 'UPSTREAM_ERROR'
      ? '牛果的線上解析線路已失效（jx 端點連線失敗），這一集只有該線路，請改選其他片源'
      : '牛果解析線路回傳異常，這一集暫時無法播放，請改選其他片源';
    pluginError(hg, lastCode, message, { retryable: false });
  }

  return {
    home: {
      async getSections(params, ctx) {
        const result = await catalog(1, '', '', ctx);
        if (!result.items.length) pluginError(hg, 'UPSTREAM_CHANGED', '牛果首頁沒有劇集');
        return { items: [{ id: 'recommend', title: '牛果推薦', layout: 'row', imageAspect: 'landscape', items: result.items }], next: null };
      }
    },
    catalog: {
      getCategories() { return CATEGORIES.map(category => ({ ...category })); },
      async list({ categoryId, cursor }, ctx) {
        const category = CATEGORIES.some(item => item.id === categoryId) ? categoryId : '';
        let state = {};
        if (cursor) { try { state = JSON.parse(cursor); } catch { pluginError(hg, 'INVALID_ARGUMENT', '分頁游標無效'); } }
        const page = integer(state.page) || 1;
        const result = await catalog(page, category, '', ctx);
        return { items: result.items, next: result.hasMore ? JSON.stringify({ page: page + 1, categoryId: category }) : null, total: result.items.length };
      }
    },
    search: {
      async search({ query }, ctx) {
        const keyword = truncate(query, 80);
        if (!keyword) return { items: [], next: null, total: 0 };
        const result = await catalog(1, '', keyword, ctx);
        return { items: result.items, next: null, total: result.items.length };
      }
    },
    media: {
      async getDetail({ id }, ctx) {
        const seriesID = parseID(id);
        if (!seriesID) pluginError(hg, 'INVALID_ARGUMENT', '牛果劇集 ID 無效');
        const { node, episodes } = await detailData(seriesID, ctx);
        const item = mapDrama(node, SITE + '/') || { id: 'niuguo:' + seriesID, title: '牛果劇集', type: 'series' };
        item.id = 'niuguo:' + seriesID;
        item.episodeCount = episodes.length;
        return {
          ...item,
          playlists: [{
            id: 'main',
            episodes: episodes.map(episode => ({
              id: 'niuguo:' + seriesID + ':' + episode.index, index: episode.index,
              title: episode.title, label: '第' + episode.index + '集'
            }))
          }]
        };
      },
      async resolvePlayback({ episodeId }, ctx) {
        const parsed = parseEpisode(episodeId);
        if (!parsed) pluginError(hg, 'INVALID_ARGUMENT', '牛果分集 ID 無效');
        if (!episodeInternal.has(episodeId)) await detailData(parsed.seriesID, ctx);
        const internalID = episodeInternal.get(episodeId);
        if (!internalID) pluginError(hg, 'UPSTREAM_CHANGED', '牛果找不到該分集的解析 ID');
        return resolveStream(internalID, ctx);
      },
      matchUrl({ url }) {
        try {
          const parsed = new URL(url);
          if (parsed.hostname !== 'ccc.chaojichaojichanga.com') return null;
          const match = /^\/(?:detail|play)\/([^/]+)/i.exec(parsed.pathname);
          const seriesID = match ? decodeURIComponent(match[1]) : parsed.searchParams.get('vod_id') || '';
          return validSeries(seriesID) ? { mediaId: 'niuguo:' + seriesID } : null;
        } catch { return null; }
      }
    }
  };
}
