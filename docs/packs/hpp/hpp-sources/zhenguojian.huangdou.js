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

// 黃豆。以下 host / platformKey / version / UA 均為上游 App 公開常數，
// 不是使用者憑據；插件不讀取、不保存任何使用者帳號、cookie 或簽章金鑰。
// 2026-12-03：tideember.cc DNS 失效、xqjurgek.top 憑證過期；改用官方選線頁 hdaisp.com。
// 下列備援域名取自上游公開選線設定（jsdelivr d.txt / DNS TXT），實測同協定可解密。

export const meta = {
  category: 'adult-short',
  mature: true,
  updateUrl: 'https://raw.githubusercontent.com/davncl-star/hghub-hongguo-plugins/main/dist/huangdou.js',
  id: 'zhenguojian.huangdou',
  name: '黃豆',
  version: '0.6.22',
  protocol: 1,
  kind: 'source',
  description: '黃豆短劇（hdaisp.com 官方選線），需解開上游 App 公開的 AES-CBC / HMAC-SHA256 請求協定',
  homepage: 'https://hdaisp.com',
  defaultHeaders: { Referer: 'https://hdaisp.com/' },
  timeouts: { read: 20, detail: 20, playback: 20 }
};

const SITE = 'https://hdaisp.com';                      // 上游公開選線域名（2026-12-03 實測可用）
const FALLBACK_SITE = 'https://jfcwtmyp.cc';            // 上游公開備援域名（實測同協定可用）
const EXTRA_FALLBACKS = ['https://qwyyalez.cc'];        // 官方選線清單中的另一個可用域名
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36';
const PLATFORM_KEY = '7961beb44246e3012ce228d6b5ced05a'; // 上游 App 內建公開常數（platform key），非使用者憑據
const APP_VERSION = '2.0.0';                            // 上游公開版本常數
const DEVICE_TYPE = 'web';                              // 上游公開裝置類型常數
const PAGE_SIZE = 30;
const RANK_SIZE = 20;
const CATEGORIES = [
  { id: 'latest', label: '最新上架', tab: '' },
  { id: 'all', label: '總榜', tab: 'all' },
  { id: 'mogai', label: '魔改榜', tab: 'mogai' },
  { id: 'search', label: '搜尋榜', tab: 'search' },
  { id: 'favorite', label: '收藏榜', tab: 'favorite' },
  { id: 'finish', label: '完結榜', tab: 'finish' }
];
const ACCESS_ERRORS = new Set(['813004', '813005', '813006', '813103', 'preview']);
// 封面圖床（hzlld56.com 系列）回傳 AES-CBC 密文，金鑰在上游 App 的 AOT 快照裡，插件無法解密。
// 寧可不出 cover（UI 顯示標題佔位圖）也不要把密文當圖片丟給宿主造成破圖。
const ENCRYPTED_IMG_HOSTS = ['hzlld56.com'];
function encryptedImage(url) {
  try {
    const name = new URL(url).hostname.toLowerCase();
    return ENCRYPTED_IMG_HOSTS.some(suffix => name === suffix || name.endsWith('.' + suffix));
  } catch { return false; }
}

function object(value) { return value && typeof value === 'object' && !Array.isArray(value) ? value : {}; }
function list(value) { return Array.isArray(value) ? value : []; }
function text(value) { return value == null ? '' : String(value).trim(); }
function firstText(...values) { for (const value of values) { const out = text(value); if (out) return out; } return ''; }
function integer(value) { const n = Number(value); return Number.isSafeInteger(n) && n > 0 ? n : 0; }
function truncate(value, limit) { const chars = [...text(value)]; return chars.length > limit ? chars.slice(0, limit).join('') : chars.join(''); }
function pluginError(hg, code, message, options) { throw new hg.PluginError(code, message, options); }
function cancelled(hg, ctx) { if (!ctx || !ctx.signal || ctx.signal.aborted) pluginError(hg, 'CANCELLED', '操作已取消'); }
function hex(hg, data) { return hg.codec.hexEncode(data); }
function utf8(hg, value) { return typeof value === 'string' ? hg.codec.utf8Encode(value) : value; }
function validSourceID(value) { return /^[A-Za-z0-9_-]{1,100}$/.test(text(value)); }
function absoluteURL(value, base) {
  const raw = text(value);
  if (!raw) return '';
  try { return new URL(raw, base || SITE + '/').href; } catch { return ''; }
}
function stringList(value) {
  const out = [], seen = new Set();
  const add = item => { const tag = truncate(item, 48); if (tag && !seen.has(tag) && out.length < 24) { seen.add(tag); out.push(tag); } };
  if (typeof value === 'string') for (const part of value.split(/[,，/、]/)) add(part);
  for (const entry of list(value)) {
    const row = object(entry);
    add(text(row.name, row.title, row.label, row.tag) || entry);
  }
  return out;
}
function parseID(id) {
  const parts = text(id).split(':');
  return validSourceID(parts[0] === 'huangdou' ? parts[1] : parts[0]) ? (parts[0] === 'huangdou' ? parts[1] : parts[0]) : '';
}
function parseEpisode(id) {
  const parts = text(id).split(':');
  if (parts.length !== 3 || parts[0] !== 'huangdou' || !validSourceID(parts[1])) return null;
  const seq = integer(parts[2]);
  return seq > 0 && seq <= 10000 ? { sourceID: parts[1], seq } : null;
}

// ---- 上游加密層需要的純 JS gzip/deflate。HTTP 層 gzip 由 host 處理；這裡是 AES 明文内部的 gzip。 ----
function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) { c ^= bytes[i]; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xEDB88320 & -(c & 1)); }
  return (c ^ 0xffffffff) >>> 0;
}
// 以合法 stored block 構成 gzip，Go 的 gzip.NewReader 可直接讀取。
function gzipStored(bytes) {
  const out = [0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 10];
  let offset = 0;
  do {
    const length = Math.min(65535, bytes.length - offset), final = offset + length >= bytes.length ? 1 : 0;
    out.push(final, length & 255, (length >> 8) & 255, (~length) & 255, ((~length) >> 8) & 255);
    for (let i = 0; i < length; i++) out.push(bytes[offset + i]);
    offset += length;
  } while (offset < bytes.length);
  const crc = crc32(bytes), size = bytes.length >>> 0;
  out.push(crc & 255, (crc >>> 8) & 255, (crc >>> 16) & 255, (crc >>> 24) & 255, size & 255, (size >>> 8) & 255, (size >>> 16) & 255, (size >>> 24) & 255);
  return Uint8Array.from(out);
}
function inflateRaw(src) {
  const out = [];
  let pos = 0, buf = 0, cnt = 0;
  function bits(n) {
    while (cnt < n) { if (pos >= src.length) throw new Error('deflate eof'); buf |= src[pos++] << cnt; cnt += 8; }
    const value = buf & ((1 << n) - 1); buf >>>= n; cnt -= n; return value;
  }
  function build(lengths, maxAllowed) {
    let max = 0;
    for (let i = 0; i < lengths.length; i++) { if (lengths[i] > maxAllowed) throw new Error('deflate code length'); if (lengths[i] > max) max = lengths[i]; }
    const count = new Array(max + 1).fill(0);
    for (let i = 0; i < lengths.length; i++) if (lengths[i]) count[lengths[i]]++;
    const base = new Array(max + 1).fill(0); let acc = 0;
    for (let len = 1; len <= max; len++) { base[len] = acc; acc += count[len]; }
    const symbol = new Array(lengths.length), cursor = base.slice();
    for (let s = 0; s < lengths.length; s++) { const len = lengths[s]; if (len) symbol[cursor[len]++] = s; }
    return { count, symbol, max };
  }
  function decode(table) {
    let code = 0, first = 0, index = 0;
    for (let len = 1; len <= table.max; len++) {
      code |= bits(1);
      const count = table.count[len];
      if (count && code - first < count) return table.symbol[index + code - first];
      index += count; first = (first + count) << 1; code <<= 1;
    }
    throw new Error('deflate symbol');
  }
  const fixedLengths = new Array(288);
  for (let i = 0; i <= 143; i++) fixedLengths[i] = 8;
  for (let i = 144; i <= 255; i++) fixedLengths[i] = 9;
  for (let i = 256; i <= 279; i++) fixedLengths[i] = 7;
  for (let i = 280; i <= 287; i++) fixedLengths[i] = 8;
  const fixedLiteral = build(fixedLengths, 15), fixedDistance = build(new Array(30).fill(5), 5);
  const lengthBase = [3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258];
  const lengthExtra = [0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,4,4,4,4,5,5,5,5,0];
  const distanceBase = [1,2,3,4,5,7,9,13,17,25,33,49,65,97,129,193,257,385,513,769,1025,1537,2049,3073,4097,6145,8193,12289,16385,24577];
  const distanceExtra = [0,0,0,0,1,1,2,2,3,3,4,4,5,5,6,6,7,7,8,8,9,9,10,10,11,11,12,12,13,13];
  while (true) {
    const final = bits(1), type = bits(2);
    if (type === 0) {
      buf = 0; cnt = 0;
      if (pos + 4 > src.length) throw new Error('deflate stored eof');
      const length = src[pos] | (src[pos + 1] << 8); pos += 4;
      if (pos + length > src.length) throw new Error('deflate stored length');
      for (let i = 0; i < length; i++) out.push(src[pos++]);
    } else if (type === 1 || type === 2) {
      let literal = fixedLiteral, distance = fixedDistance;
      if (type === 2) {
        const hlit = bits(5) + 257, hdist = bits(5) + 1, hclen = bits(4) + 4;
        const order = [16,17,18,0,8,7,9,6,10,5,11,4,12,3,13,2,14,1,15];
        const codeLengths = new Array(19).fill(0);
        for (let i = 0; i < hclen; i++) codeLengths[order[i]] = bits(3);
        const codeTable = build(codeLengths, 7), lengths = [];
        while (lengths.length < hlit + hdist) {
          const symbol = decode(codeTable);
          if (symbol <= 15) lengths.push(symbol);
          else if (symbol === 16) { const repeat = bits(2) + 3, previous = lengths[lengths.length - 1]; if (previous === undefined) throw new Error('deflate repeat'); for (let i = 0; i < repeat; i++) lengths.push(previous); }
          else if (symbol === 17) { const repeat = bits(3) + 3; for (let i = 0; i < repeat; i++) lengths.push(0); }
          else if (symbol === 18) { const repeat = bits(7) + 11; for (let i = 0; i < repeat; i++) lengths.push(0); }
          else throw new Error('deflate code length symbol');
        }
        if (lengths.length !== hlit + hdist) throw new Error('deflate code length overflow');
        literal = build(lengths.slice(0, hlit), 15); distance = build(lengths.slice(hlit), 15);
      }
      while (true) {
        const symbol = decode(literal);
        if (symbol < 256) out.push(symbol);
        else if (symbol === 256) break;
        else {
          if (!(symbol >= 257 && symbol <= 285)) throw new Error('deflate length symbol');
          const index = symbol - 257, length = lengthBase[index] + bits(lengthExtra[index]);
          const distanceSymbol = decode(distance);
          if (!(distanceSymbol >= 0 && distanceSymbol <= 29)) throw new Error('deflate distance symbol');
          const back = distanceBase[distanceSymbol] + bits(distanceExtra[distanceSymbol]);
          if (back > out.length) throw new Error('deflate distance');
          for (let i = 0; i < length; i++) out.push(out[out.length - back]);
        }
      }
    } else throw new Error('deflate block type');
    if (final) break;
  }
  return Uint8Array.from(out);
}
function gunzip(src) {
  if (src.length < 18 || src[0] !== 0x1f || src[1] !== 0x8b || src[2] !== 8) throw new Error('gzip header');
  const flags = src[3]; let pos = 10;
  if (flags & 4) { const extra = src[pos] | (src[pos + 1] << 8); pos += 2 + extra; }
  if (flags & 8) { while (src[pos++]) {} }
  if (flags & 16) { while (src[pos++]) {} }
  if (flags & 2) pos += 2;
  return inflateRaw(src.subarray(pos, src.length - 8));
}
function toBytes(value) {
  if (value == null) return new Uint8Array(0);
  if (value instanceof Uint8Array) return value;
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (Array.isArray(value)) return Uint8Array.from(value);
  return null;
}
function concatBytes(...parts) {
  const total = parts.reduce((sum, part) => sum + part.length, 0), out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) { out.set(part, offset); offset += part.length; }
  return out;
}

export default function createPlugin(hg) {
  let host = SITE;
  let sessionID = '';
  let deviceID = '';

  function identity() {
    if (!sessionID) {
      sessionID = hex(hg, hg.crypto.randomBytes(16));
      deviceID = sessionID;
    }
    return { sessionID, deviceID };
  }
  function uuidLike() {
    const raw = hex(hg, hg.crypto.randomBytes(16));
    return raw.slice(0, 8) + '-' + raw.slice(8, 12) + '-' + raw.slice(12, 16) + '-' + raw.slice(16, 20) + '-' + raw.slice(20);
  }
  function requestKey(rid) {
    const raw = hg.codec.hexDecode(rid.replace(/-/g, ''));
    return hg.crypto.hmac('sha256', utf8(hg, PLATFORM_KEY), raw);
  }
  function sign(rid, timestamp, route) {
    const raw = 'Dart|' + sessionID + '|' + rid + '|' + timestamp + '|' + route;
    return hex(hg, hg.crypto.digest('sha256', utf8(hg, raw))) + '-' + timestamp;
  }
  function decodeBody(data, key) {
    if (data && typeof data === 'object' && !Array.isArray(data) && !toBytes(data)) return data;
    if (Array.isArray(data)) return data;
    let bytes = toBytes(data);
    if (!bytes && typeof data === 'string') {
      try { return JSON.parse(data); } catch {}
      bytes = utf8(hg, data);
    }
    if (!bytes) pluginError(hg, 'UPSTREAM_CHANGED', '黃豆回應格式無效');
    if (bytes.length > 8 * 1024 * 1024) pluginError(hg, 'UPSTREAM_CHANGED', '黃豆回應過大');
    if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
      try { bytes = gunzip(bytes); } catch { pluginError(hg, 'UPSTREAM_CHANGED', '黃豆回應解壓失敗'); }
    }
    try {
      const trimmed = hg.codec.utf8Decode(bytes).trim();
      if (trimmed[0] === '{' || trimmed[0] === '[') return JSON.parse(trimmed);
    } catch {}
    if (bytes.length < 32 || bytes.length % 16 !== 0) pluginError(hg, 'UPSTREAM_CHANGED', '黃豆加密回應長度無效');
    let plain;
    try { plain = hg.crypto.aesDecrypt({ mode: 'cbc', key, iv: bytes.slice(0, 16), padding: 'pkcs7' }, bytes.slice(16)); }
    catch { pluginError(hg, 'UPSTREAM_CHANGED', '黃豆回應解密失敗'); }
    if (plain[0] === 0x1f && plain[1] === 0x8b) {
      try { plain = gunzip(plain); } catch { pluginError(hg, 'UPSTREAM_CHANGED', '黃豆回應解壓失敗'); }
    }
    try { return JSON.parse(hg.codec.utf8Decode(plain)); }
    catch { pluginError(hg, 'UPSTREAM_CHANGED', '黃豆回應不是合法 JSON'); }
  }
  async function callOnce(base, route, values, ctx) {
    const { sessionID: sid, deviceID: did } = identity();
    const rid = uuidLike();
    const key = requestKey(rid);
    const iv = hg.crypto.randomBytes(16);
    const plain = hg.codec.utf8Encode(JSON.stringify({ token: '', deviceId: did, data: values || {} }));
    const sealed = concatBytes(iv, hg.crypto.aesEncrypt({ mode: 'cbc', key, iv, padding: 'pkcs7' }, gzipStored(plain)));
    const timestamp = String(Math.floor(Date.now() / 1000));
    cancelled(hg, ctx);
    const response = await hg.http.fetch({
      url: base + '/api' + route, method: 'POST',
      headers: {
        'User-Agent': UA, Accept: '*/*', Origin: base, Referer: base + '/home', 'Content-Type': 'application/octet-stream',
        version: APP_VERSION, deviceType: DEVICE_TYPE, requestId: rid, sessionId: sid,
        time: timestamp, sign: sign(rid, timestamp, route)
      },
      body: sealed, responseType: 'bytes', signal: ctx.signal, timeoutMs: 20000, maxBytes: 8 * 1024 * 1024, retry: 0
    });
    if (!response.ok) pluginError(hg, 'UPSTREAM_ERROR', '黃豆介面暫時不可用', { retryable: response.status >= 500, details: { status: response.status } });
    const decoded = decodeBody(response.data, key);
    const envelope = object(decoded);
    if (text(envelope.status) && text(envelope.status) !== 'y') {
      const code = firstText(envelope.errorCode, envelope.error_code, envelope.code);
      pluginError(hg, 'UPSTREAM_ERROR', '黃豆介面拒絕請求：' + (firstText(envelope.msg, envelope.message, envelope.error) || text(envelope.status)), { retryable: !ACCESS_ERRORS.has(code), details: { code }, upstreamAccess: ACCESS_ERRORS.has(code) });
    }
    return decoded;
  }
  async function api(route, values, ctx) {
    let last;
    const bases = [host, FALLBACK_SITE, ...EXTRA_FALLBACKS].filter((base, index, all) => all.indexOf(base) === index);
    for (const base of bases) {
      cancelled(hg, ctx);
      try { const result = await callOnce(base, route, values, ctx); host = base; return result; }
      catch (error) {
        if (error && error.code === 'CANCELLED') throw error;
        if (error && error.upstreamAccess) throw error;
        last = error;
      }
    }
    throw last;
  }
  function dataMap(decoded) {
    const row = object(decoded);
    const data = object(row.data);
    return Object.keys(data).length ? data : row;
  }
  function records(value) {
    const direct = list(value);
    if (direct.length) return direct;
    const row = object(value);
    for (const key of ['list', 'items', 'data']) { const found = list(row[key]); if (found.length) return found; }
    return [];
  }
  function mapDrama(row) {
    const data = object(row);
    const sourceID = text(firstText(data.id, data.drama_id)).replace(/^rp_/, '');
    if (!validSourceID(sourceID)) return null;
    const item = {
      id: 'huangdou:' + sourceID,
      title: truncate(firstText(data.name, data.title, data.t, sourceID), 256),
      type: 'series',
      description: truncate(firstText(data.description, data.summary), 12000),
      category: firstText(data.category, data.category_name, data.categoryName) || '未分類'
    };
    const tags = stringList(data.tags);
    if (/^(true|1|y)$/i.test(text(firstText(data.is_vip, data.isVip))) || text(data.pay_type).toLowerCase() === 'vip') tags.push('VIP');
    if (tags.length) item.tags = tags;
    const episodeCount = integer(firstText(data.episode_count, data.free_episodes)) || records(data.episodes).length;
    if (episodeCount) item.episodeCount = episodeCount;
    const cover = absoluteURL(firstText(data.img_y, data.img_x, data.img, data.cover, data.pic), host + '/home');
    if (cover && !encryptedImage(cover)) item.cover = { url: cover, headers: { Referer: host + '/home' } };
    return item;
  }
  function pageItems(decoded) {
    const data = dataMap(decoded), rows = records(list(data.list).length ? data.list : data);
    const items = [], seen = new Set();
    for (const row of rows) {
      const item = mapDrama(row);
      if (!item) pluginError(hg, 'UPSTREAM_CHANGED', '黃豆列表包含無效劇集');
      if (!seen.has(item.id)) { seen.add(item.id); items.push(item); }
    }
    return items;
  }
  async function listPage(route, values, ctx) {
    const items = pageItems(await api(route, values, ctx));
    if (!items.length) pluginError(hg, 'UPSTREAM_CHANGED', '黃豆列表為空');
    return items;
  }
  async function detail(sourceID, ctx) {
    const data = dataMap(await api('/drama/detail', { id: sourceID }, ctx));
    if (text(firstText(data.id, data.drama_id)).replace(/^rp_/, '') !== sourceID) pluginError(hg, 'UPSTREAM_CHANGED', '黃豆詳情與請求劇集不符');
    const item = mapDrama(data);
    if (!item || item.id !== 'huangdou:' + sourceID) pluginError(hg, 'UPSTREAM_CHANGED', '黃豆詳情無效');
    const episodes = records(data.episodes);
    const count = integer(firstText(data.episode_count, data.free_episodes)) || episodes.length;
    if (count < 1 || count > 10000) pluginError(hg, 'UPSTREAM_CHANGED', '黃豆回傳了無效集數');
    const vipEpisodes = new Set(list(data.vip_episodes).map(value => integer(value)).filter(Boolean));
    const built = [], seen = new Set();
    if (episodes.length) {
      for (let i = 0; i < episodes.length; i++) {
        const ep = object(episodes[i]);
        const seq = integer(firstText(ep.seq, ep.episode, ep.ep)) || i + 1;
        if (seen.has(seq)) continue;
        seen.add(seq);
        built.push({ id: 'huangdou:' + sourceID + ':' + seq, index: seq, title: truncate(firstText(ep.name, ep.title) || '第' + seq + '集', 256), label: '第' + seq + '集' });
      }
    } else {
      for (let seq = 1; seq <= count; seq++) built.push({ id: 'huangdou:' + sourceID + ':' + seq, index: seq, title: '第' + seq + '集', label: '第' + seq + '集' });
    }
    built.sort((a, b) => a.index - b.index);
    if (!built.length) pluginError(hg, 'UPSTREAM_CHANGED', '黃豆詳情沒有分集');
    item.episodeCount = built.length;
    return { ...item, playlists: [{ id: 'main', episodes: built }] };
  }
  function previewOnly(data, media) {
    if (/^(true|1|y)$/i.test(text(firstText(data.is_preview, data.isPreview)))) return true;
    const preview = firstText(data.preview_m3u8, data.preview_url);
    if (preview && (!media || absoluteURL(preview, host + '/') === absoluteURL(media, host + '/'))) return true;
    try { return /(^|\/)preview\.(m3u8|mp4)$/i.test(new URL(media, host + '/').pathname); } catch { return false; }
  }
  async function playback(sourceID, seq, ctx) {
    const data = dataMap(await api('/drama/play', { id: sourceID, seq: String(seq) }, ctx));
    let media = firstText(data.m3u8, data.url, data.play_url, data.playUrl);
    if (previewOnly(data, media)) pluginError(hg, 'UPSTREAM_ERROR', '黃豆僅提供試看，未取得該集正片', { retryable: false, details: { code: 'preview' } });
    if (!media) {
      const fallback = host + '/api/drama/hls/' + encodeURIComponent(sourceID) + '/' + seq + '/play.m3u8?line=free';
      cancelled(hg, ctx);
      const response = await hg.http.fetch({ url: fallback, headers: { 'User-Agent': UA, Referer: host + '/home' }, responseType: 'text', signal: ctx.signal, timeoutMs: 20000, maxBytes: 8 * 1024 * 1024, retry: 1,
      credentials: 'omit', cache: { ttlSec: 300, staleIfErrorSec: 86400 }
    });
      if (!response.ok) pluginError(hg, 'UPSTREAM_ERROR', '黃豆備用播放列表不可用', { retryable: response.status >= 500, details: { status: response.status } });
      if (!/^\s*#EXTM3U/.test(text(response.data))) pluginError(hg, 'UPSTREAM_CHANGED', '黃豆備用播放列表無效');
      media = fallback;
    }
    media = absoluteURL(media, host + '/');
    if (!/^https?:\/\//i.test(media)) pluginError(hg, 'UPSTREAM_CHANGED', '黃豆播放位址無效');
    const stream = { url: media, format: /\.m3u8(?:[?#]|$)/i.test(media) ? 'hls' : 'progressive', headers: { Referer: host + '/home', 'User-Agent': UA } };
    const duration = Number(firstText(data.duration));
    const result = { streams: [stream], servers: [{ id: 'main', label: '主線路' }] };
    if (Number.isFinite(duration) && duration > 0) result.durationSec = duration;
    return result;
  }
  async function section(catalog, title, route, values, ctx) {
    let items;
    try { items = await listPage(route, values, ctx); }
    catch (error) {
      if (error && error.code === 'CANCELLED') throw error;
      items = await listPage('/drama/list', { page: '1', page_size: String(PAGE_SIZE) }, ctx);
    }
    return { id: catalog, title, layout: 'row', imageAspect: 'landscape', items };
  }

  return {
    matchUrl(params) { return this.media.matchUrl(params); },
    home: {
      async getSections(params, ctx) {
        const items = [];
        items.push(await section('latest', '最新上架', '/drama/list', { page: '1', page_size: String(PAGE_SIZE) }, ctx));
        for (const category of CATEGORIES.slice(1, 3)) items.push(await section(category.id, category.label, '/drama/rank', { tab: category.tab, page: '1' }, ctx));
        return { items, next: null };
      }
    },
    catalog: {
      getCategories() { return CATEGORIES.map(category => ({ id: category.id, label: category.label })); },
      async list({ categoryId, cursor }, ctx) {
        const category = CATEGORIES.find(item => item.id === categoryId) || CATEGORIES[0];
        let state = {};
        if (cursor) { try { state = JSON.parse(cursor); } catch { pluginError(hg, 'INVALID_ARGUMENT', '分頁游標無效'); } }
        const page = integer(state.page) || 1;
        const route = category.tab ? '/drama/rank' : '/drama/list';
        const values = category.tab ? { tab: category.tab, page: String(page) } : { page: String(page), page_size: String(PAGE_SIZE) };
        let items;
        try { items = await listPage(route, values, ctx); }
        catch (error) {
          if (error && error.code === 'CANCELLED') throw error;
          items = await listPage('/drama/list', { page: String(page), page_size: String(PAGE_SIZE) }, ctx);
        }
        return { items, next: JSON.stringify({ page: page + 1, categoryId: category.id }), total: items.length };
      }
    },
    search: {
      async search({ query }, ctx) {
        const keyword = truncate(query, 80);
        if (!keyword) return { items: [], next: null, total: 0 };
        const items = await listPage('/drama/list', { keywords: keyword, page: '1', page_size: '50' }, ctx);
        return { items, next: null, total: items.length };
      }
    },
    media: {
      async getDetail({ id }, ctx) {
        const sourceID = parseID(id);
        if (!sourceID) pluginError(hg, 'INVALID_ARGUMENT', '黃豆劇集 ID 無效');
        return detail(sourceID, ctx);
      },
      async resolvePlayback({ episodeId }, ctx) {
        const parsed = parseEpisode(episodeId);
        if (!parsed) pluginError(hg, 'INVALID_ARGUMENT', '黃豆分集 ID 無效');
        return playback(parsed.sourceID, parsed.seq, ctx);
      },
      matchUrl({ url }) {
        try {
          const parsed = new URL(url);
          const allowed = ['tideember.cc', 'www.tideember.cc', 'xqjurgek.top', 'www.xqjurgek.top',
            'hdaisp.com', 'www.hdaisp.com', 'jfcwtmyp.cc', 'qwyyalez.cc'];
          if (!allowed.includes(parsed.hostname)) return null;
          const match = /^\/(?:detail|drama|play)\/([A-Za-z0-9_-]{1,100})/.exec(parsed.pathname);
          const id = match ? match[1] : parsed.searchParams.get('id');
          return validSourceID(id) ? { mediaId: 'huangdou:' + id } : null;
        } catch { return null; }
      }
    }
  };
}