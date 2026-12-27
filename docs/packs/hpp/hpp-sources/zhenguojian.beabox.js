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
  category: 'adult-av',
  mature: true,
  updateUrl: 'https://raw.githubusercontent.com/davncl-star/hghub-hongguo-plugins/main/dist/beabox.js',
  id: 'zhenguojian.beabox',
  name: '笔盒',
  version: '0.6.22',
  protocol: 1,
  kind: 'source',
  description: '笔盒影视（beabox）站源移植',
  homepage: 'https://bh4066.top/',
  defaultHeaders: { Referer: 'https://bh4066.top/', 'User-Agent': 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36' },
  // 首頁三個分區與詳情共用 read 預算；留足單分區慢回應與排隊時間。
  timeouts: { read: 25, playback: 25, transform: 10 },
  settings: [
    { key: 'diag', type: 'switch', label: '诊断日志（排查故障用）', description: '记录最近 150 次请求与错误，反馈问题时可在插件日志或 storage.json 中查看', default: true }
  ]
};

const BASE = 'https://bh4066.top';
const UA = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36';
const KEY_HEX = 'f6322fa1c064370ea40c8cdc20649f8e';
const SITE_KEY = 'guoapp.beabox.site';
const COVER_TRANSFORM = 'beabox-cover';
const COVER_XOR_KEY = 18;
const COVER_DECRYPT_BYTES = 4096;
const PAGE_SIZE = 20;
const REQUEST_TIMEOUT_MS = 12000;
const CATEGORY_TTL_MS = 30 * 60 * 1000;
const DIAG_KEY = 'guoapp.beabox.diag';
const DIAG_MAX = 150;
const DIAG_TTL_SEC = 7 * 24 * 3600;

function object(value) { return value && typeof value === 'object' && !Array.isArray(value) ? value : {}; }
function unwrap(value) {
  let current = value;
  for (let depth = 0; depth < 4; depth++) {
    const row = object(current);
    if ('value' in row && typeof row.value === 'object') { current = row.value; continue; }
    if ('v' in row && firstText(row.t)) { current = row.v; continue; }
    break;
  }
  return current;
}
function text(value) { return value == null ? '' : String(value).trim(); }
function tagList(...values) {
    const parts = [];
    for (const value of values) {
      const items = Array.isArray(value) ? value : String(value == null ? '' : value).split(/[,，、]/);
      for (const item of items) {
        const tag = boxText(item);
        if (tag && !parts.includes(tag)) parts.push(tag);
      }
    }
    return parts;
  }
function htmlUnescape(value) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };
  return text(value).replace(/&(#[xX][0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (entity, body) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
    }
    return Object.prototype.hasOwnProperty.call(named, body) ? named[body] : entity;
  });
}
function boxText(value) {
  return htmlUnescape(htmlUnescape(value)).replace(/<script\b[\s\S]*?<\/script>/gi, ' ').replace(/<style\b[\s\S]*?<\/style>/gi, ' ').replace(/<\/?em\b[^>]*>/gi, '').replace(/<[^>]+>/g, ' ').replace(/[\t\n\f\r ]+/g, ' ').trim();
}
function firstText(...values) { for (const value of values) { const out = text(value); if (out) return out; } return ''; }
function integer(value) { const n = Number(value); return Number.isSafeInteger(n) && n > 0 ? n : 0; }
function truncate(value, limit) { const chars = [...text(value)]; return chars.length > limit ? chars.slice(0, limit).join('') : chars.join(''); }
function pluginError(hg, code, message, options) { throw new hg.PluginError(code, message, options); }
function cancelled(hg, ctx) { if (ctx && ctx.signal && ctx.signal.aborted) pluginError(hg, 'CANCELLED', '操作已取消'); }
function safeJSON(body) { return String(body).replace(/(^|[:,\s])(\d{16,})(?=\s*[,}\]])/g, '$1"$2"'); }

function readDiagSetting(hg) {
  try {
    const value = hg.settings && hg.settings.get ? hg.settings.get('diag') : undefined;
    if (value === undefined || value === null) return true;
    return value !== false && value !== 'false' && value !== 0 && value !== '0';
  } catch { return true; }
}

// v0.6.8：持久化診斷。宿主日誌只在記憶體、且熔斷後看不到呼叫細節，
// 因此把最近 DIAG_MAX 筆事件寫進 hg.storage（每個插件 storage.json，可 adb 拉出）。
function createDiag(hg, enabled) {
  let entries = [];
  let stored = [];
  let loaded = false;
  let chain = Promise.resolve();
  async function load() {
    if (loaded) return;
    loaded = true;
    try {
      const saved = await hg.storage.get(DIAG_KEY);
      if (Array.isArray(saved)) stored = saved.filter(item => item && typeof item === 'object').slice(-DIAG_MAX);
    } catch {}
  }
  function list() { return [...stored, ...entries].slice(-DIAG_MAX); }
  function flush() {
    if (!enabled) return chain;
    chain = chain.then(async () => {
      await load();
      await hg.storage.set(DIAG_KEY, list(), { ttlSec: DIAG_TTL_SEC });
    }).catch(() => {});
    return chain;
  }
  function record(event, data) {
    try {
      const entry = { t: Date.now(), e: String(event).slice(0, 40) };
      if (data) {
        for (const key of Object.keys(data)) {
          const value = data[key];
          if (value === undefined || value === null || value === '') continue;
          if (typeof value === 'number' || typeof value === 'boolean') entry[key] = value;
          else entry[key] = String(value).slice(0, 300);
        }
      }
      entries.push(entry);
      if (entries.length > DIAG_MAX) entries = entries.slice(-DIAG_MAX);
      void flush();
    } catch {}
  }
  function where(url) {
    try { const parsed = new URL(String(url)); return parsed.host + parsed.pathname; }
    catch { return String(url || '').slice(0, 120); }
  }
  return { record, flush, where, list, enabled };
}

function validId(id) { return /^[A-Za-z0-9]{1,64}$/.test(text(id)); }
function validSite(value) {
  try {
    const url = new URL(text(value));
    return url.protocol === 'https:' && !url.username && !url.password && !url.port && (url.pathname === '' || url.pathname === '/') && !url.search && !url.hash;
  } catch { return false; }
}
function categoryName(value) { const name = text(value); return name.startsWith('tag:') ? name.slice(4).trim() : name; }
function escapeQuery(textValue) { return encodeURIComponent(String(textValue)).replace(/%20/g, '+'); }
function queryString(values) { return Object.keys(values).sort().map(key => escapeQuery(key) + '=' + escapeQuery(values[key])).join('&'); }
function absoluteURL(value, site) {
  const raw = text(value);
  if (!raw) return '';
  if (/^https?:\/\//i.test(raw)) return raw;
  if (raw.startsWith('//')) return 'https:' + raw;
  return site.replace(/\/+$/, '') + '/' + raw.replace(/^\//, '');
}

function decodePayload(hg, data) {
  if (typeof data !== 'string') return object(data);
  if (!/^[0-9a-f]+$/i.test(data) || data.length < 64 || data.length % 2 !== 0) {
    try { return JSON.parse(safeJSON(data)); } catch { pluginError(hg, 'UPSTREAM_CHANGED', '笔盒回传格式无效'); }
  }
  const raw = hg.codec.hexDecode(data);
  const plain = hg.crypto.aesDecrypt({ mode: 'cbc', key: hg.codec.hexDecode(KEY_HEX), iv: raw.slice(0, 16), padding: 'pkcs7' }, raw.slice(16));
  try { return JSON.parse(safeJSON(hg.codec.utf8Decode(plain))); }
  catch { pluginError(hg, 'UPSTREAM_CHANGED', '笔盒加密资料无法解析'); }
}

function rowsOf(value) {
  const row = object(value);
  if (Array.isArray(value)) return value;
  for (const key of ['list', 'rows', 'records', 'data', 'vods']) if (Array.isArray(row[key])) return row[key];
  return [];
}

function mapItem(hg, row, site) {
  const data = object(row);
  const id = firstText(data.vodId, data.id);
  if (!validId(id)) return null;
  const tags = tagList(data.vodClass, data.class, data.tags).slice(0, 20);
  const cover = absoluteURL(firstText(data.vodPic, data.cover, data.pic), site);
  const year = /^(\d{4})/.exec(firstText(data.vodTime, data.year))?.[1];
  const item = {
    id: 'beabox:' + id, title: truncate(boxText(firstText(data.vodName, data.name, data.title)), 200), type: 'video',
    description: truncate(boxText(firstText(data.vodContent, data.description, data.intro)), 5000),
    category: tags[0] || '', tags, year: year ? integer(year) : 0
  };
  if (cover) item.cover = { url: cover, headers: { Referer: site + '/' }, transform: { type: 'plugin', name: COVER_TRANSFORM } };
  if (data.heatValue != null) item.heat = String(data.heatValue);
  return item;
}

function playGroups(row) {
  const raw = row.vodPlaySource != null ? row.vodPlaySource : row.vodPlay;
  const groups = [];
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const key of Object.keys(raw).sort()) groups.push({ name: key, entries: Array.isArray(raw[key]) ? raw[key] : [raw[key]] });
  } else if (Array.isArray(raw)) groups.push({ name: '', entries: raw });
  else if (text(raw)) groups.push({ name: '', entries: [{ url: raw }] });
  return groups;
}

function entriesOf(row) {
  let best = [], bestScore = -1;
  for (const group of playGroups(object(row))) {
    const entries = group.entries.map(entry => {
      const data = object(entry);
      return { url: firstText(data.url, data.playUrl), from: firstText(data.from, data.playerFrom, group.name), flag: firstText(data.flag, data.title), needParse: data.playNeedParse === true || data.needParse === true };
    }).filter(entry => entry.url);
    const score = entries.length;
    if (score > bestScore || (score === bestScore && group.name === 'beabox-app')) { best = entries; bestScore = score; }
  }
  return best;
}

export default function createPlugin(hg) {
  const siteCache = createCache(hg, SITE_KEY, { ttlSec: 86400 * 365, maxAgeMs: 86400000 * 365, swrMs: 0 });
  const categoryCacheStore = createCache(hg, 'guoapp.beabox.categories', { ttlSec: 1800, maxAgeMs: CATEGORY_TTL_MS, swrMs: 0 });
  let activeSite = '';
  let savedSitePromise = null;
  const diag = createDiag(hg, readDiagSetting(hg));
  // 詳情與播放共用同一份資料，避免進入影片後再次請求同一份慢介面。
  const detailRows = new Map();
  const DETAIL_TTL_MS = 60 * 1000;
  diag.record('boot', { v: meta.version, app: hg.env && hg.env.app && hg.env.app.version, os: hg.env && hg.env.platform, proto: hg.env && hg.env.protocol, media: hg.env && hg.env.media && (hg.env.media.codecs || []).join('+') });

  function savedSite() {
    if (!savedSitePromise) savedSitePromise = siteCache.get('site', async () => '', { maxAgeMs: 86400000 * 365, swrMs: 0 }).then(hit => text(unwrap(hit.value))).catch(() => '');
    return savedSitePromise;
  }

  function rememberSite(site) {
    if (!validSite(site) || activeSite === site) return;
    activeSite = site;
    void siteCache.set('site', site, 86400 * 365).catch(() => {});
  }

  async function fetchRaw(url, ctx, method, body) {
    cancelled(hg, ctx);
    const verb = method || 'GET';
    const started = Date.now();
    const headers = { 'User-Agent': UA, Accept: 'application/json, text/plain, */*', 'Accept-Language': 'zh-CN,zh;q=0.9', Referer: (new URL(url)).origin + '/home' };
    const request = {
      url, method: verb, headers,
      responseType: 'text', signal: ctx && ctx.signal, timeoutMs: REQUEST_TIMEOUT_MS, maxBytes: 20 * 1024 * 1024, retry: 0
    };
    // v0.6.8：host cache 只接受匿名只讀 GET；beabox /api/* 全為 POST，
    // 明確只對 GET 帶 cache/credentials，POST 一律帶 body，避免 host 判定混亂造成連續故障。
    if (verb === 'GET' && !body) {
      request.credentials = 'omit';
      request.cache = { ttlSec: 300, staleIfErrorSec: 86400 };
    } else {
      request.body = { json: body || {} };
    }
    diag.record('fetch', { h: diag.where(url), m: verb, b: body ? String(JSON.stringify(body)).length : 0 });
    try {
      const response = await hg.http.fetch(request);
      const payload = text(response.data);
      if (!response.ok) throw new Error('HTTP ' + response.status);
      // host 代理會自動要求 gzip 並解壓；讓它處理，JS 這層只收純文字 JSON。
      diag.record('fetch.ok', { h: diag.where(url), st: response.status, ms: Date.now() - started, n: payload.length, cache: response.fromCache === true });
      return payload;
    } catch (error) {
      diag.record('fetch.err', { h: diag.where(url), m: verb, ms: Date.now() - started, code: error && error.code, err: error && error.message });
      await diag.flush();
      throw error;
    }
  }

  async function discover(ctx) {
    for (const page of ['https://beabox.cc/', 'https://beabox.live/']) {
      try {
        const html = await fetchRaw(page, ctx);
        const enc = /__ENC_DOMAINS\s*=\s*['"]([^'"]+)['"]/i.exec(html)?.[1];
        const key = /__KEY\s*=\s*['"]([^'"]+)['"]/i.exec(html)?.[1];
        if (!enc || !key) continue;
        const bytes = hg.codec.base64Decode(enc), keyBytes = hg.codec.utf8Encode(key);
        const plain = hg.codec.utf8Decode(Uint8Array.from(bytes, (byte, index) => byte ^ keyBytes[index % keyBytes.length]));
        const domains = JSON.parse(safeJSON(plain));
        const found = Array.isArray(domains) ? domains.map(text).find(host => /bh4066\.top/i.test(host)) : '';
        if (found) { const site = 'https://' + found.replace(/^https?:\/\//i, '').replace(/\/+$/, ''); if (validSite(site)) { diag.record('site.discover', { h: diag.where(site) }); return site; } }
      } catch {}
    }
    return '';
  }

  async function api(route, ctx, params, body) {
    cancelled(hg, ctx);
    const saved = await savedSite();
    const sites = [...new Set([activeSite, saved, BASE].filter(validSite))];
    let last = null;
    for (const site of [...sites]) {
      const started = Date.now();
      try {
        const url = site + '/api' + route + (params && Object.keys(params).length ? '?' + queryString(params) : '');
        const data = await fetchRaw(url, ctx, body ? 'POST' : 'GET', body);
        const envelope = object(JSON.parse(safeJSON(data)));
        const code = text(envelope.code);
        if (code && code !== '200') throw new Error('code=' + code + ' ' + text(envelope.msg));
        const decoded = decodePayload(hg, envelope.data);
        diag.record('api.ok', { r: route, h: diag.where(site).split('/')[0], ms: Date.now() - started, keys: Object.keys(object(decoded)).slice(0, 12).join(',') });
        rememberSite(site);
        return decoded;
      } catch (error) {
        diag.record('api.fail', { r: route, h: diag.where(site).split('/')[0], ms: Date.now() - started, code: error && error.code, err: error && error.message });
        last = error;
      }
    }
    const found = await discover(ctx);
    if (found && !sites.includes(found)) {
      try {
        const data = await fetchRaw(found + '/api' + route + (params && Object.keys(params).length ? '?' + queryString(params) : ''), ctx, body ? 'POST' : 'GET', body);
        const envelope = object(JSON.parse(safeJSON(data)));
        if (text(envelope.code) && text(envelope.code) !== '200') throw new Error('code=' + text(envelope.code));
        rememberSite(found);
        return decodePayload(hg, envelope.data);
      } catch (error) { last = error; }
    }
    pluginError(hg, 'UPSTREAM_ERROR', '笔盒介面暫時不可用', { details: { reason: String(last && last.message || last || ''), message: String(last && last.message || last || '') } });
  }

  async function catalog(page, category, keyword, ctx) {
    const tag = categoryName(category);
    const term = truncate(keyword || tag, 80);
    const values = { page: String(page), limit: String(PAGE_SIZE) };
    if (term) { values.keyword = term; values.sort = 'latest'; }
    // 官方小果在分類頁直接拿標籤搜尋，不拿全域最新頁再於前端過濾。
    const data = await api(term ? '/vod/search' : '/vod/latest', ctx, values);
    const rows = rowsOf(data);
    const items = [];
    const seen = new Set();
    for (const row of rows) {
      const item = mapItem(hg, row, activeSite || BASE);
      if (!item || seen.has(item.id)) continue;
      seen.add(item.id);
      items.push(item);
    }
    const body = object(data);
    const totalPages = integer(firstText(body.totalPages, body.pageCount, body.total_page));
    const total = integer(firstText(body.total, body.totalCount, body.total_count));
    diag.record('catalog', { p: page, k: term ? 'search' : 'latest', q: keyword ? boxText(keyword).slice(0, 20) : '', rows: rows.length, items: items.length, total: total || items.length });
    return { items, hasMore: totalPages ? page < totalPages : rows.length >= PAGE_SIZE, total: total || items.length };
  }

  async function detailData(id, ctx) {
    if (!validId(id)) pluginError(hg, 'INVALID_ARGUMENT', '笔盒剧集 ID 无效');
    const cached = detailRows.get(id);
    if (cached && Date.now() - cached.at < DETAIL_TTL_MS) return cached.row;
    const data = await api('/vod/detail/' + encodeURIComponent(id), ctx);
    const row = object(data.vod || data.drama || data);
    if (firstText(row.vodId, row.id) !== id) pluginError(hg, 'UPSTREAM_CHANGED', '笔盒详情与请求剧集不符');
    detailRows.set(id, { at: Date.now(), row });
    if (detailRows.size > 128) detailRows.delete(detailRows.keys().next().value);
    return row;
  }

  async function detail(id, ctx) {
    const row = await detailData(id, ctx);
    const item = mapItem(hg, row, activeSite || BASE);
    if (!item) pluginError(hg, 'UPSTREAM_CHANGED', '笔盒详情资料无效');
    const episodes = entriesOf(row).map((entry, index) => {
      const n = index + 1;
      return { id: 'beabox:' + id + ':' + n, index: n, title: truncate(entry.flag || ('第 ' + n + ' 集'), 128), label: '第' + n + '集' };
    });
    if (!episodes.length) pluginError(hg, 'UPSTREAM_CHANGED', '笔盒详情没有播放分集');
    return { ...item, playlists: [{ id: 'main', episodes }] };
  }

  async function playback(id, n, ctx) {
    const row = await detailData(id, ctx);
    const entry = entriesOf(row)[n - 1];
    if (!entry) pluginError(hg, 'INVALID_ARGUMENT', '笔盒分集序号无效');
    let url = entry.url;
    if (entry.needParse) {
      const parsed = await api('/vod/parse-url', ctx, null, { playUrl: entry.url, playerFrom: entry.from });
      url = firstText(object(parsed).url, object(parsed).playUrl);
    }
    const site = activeSite || BASE;
    if (!/^https?:\/\//i.test(url)) pluginError(hg, 'UPSTREAM_CHANGED', '笔盒未返回播放地址');
    return {
      streams: [{ url, format: /\.m3u8(?:[?#]|$)/i.test(url) ? 'hls' : 'progressive', headers: { Referer: site + '/', 'User-Agent': UA } }],
      servers: [{ id: entry.from || 'main', label: entry.from || '主線路' }]
    };
  }

  function parseId(value) {
    let raw = text(value);
    if (raw.startsWith('beabox:')) raw = raw.slice(7);
    const parts = raw.split(':');
    if (!validId(parts[0])) return null;
    const n = parts.length > 1 ? integer(parts[1]) : 1;
    return n > 0 ? { id: parts[0], n } : null;
  }

  const plugin = {
    transformResource({ name, data, contentType }) {
      if (name !== COVER_TRANSFORM) return { data, contentType };
      const source = data instanceof Uint8Array ? data : new Uint8Array(data || []);
      // 只解 XOR 前綴；避免把整份大封面解碼成 UTF-8 後再複製比對。
      const limit = Math.min(COVER_DECRYPT_BYTES, source.length);
      const prefix = source.slice(0, limit);
      for (let index = 0; index < prefix.length; index++) prefix[index] ^= COVER_XOR_KEY;
      const matched = /^data:([^;,]+);base64,/.exec(hg.codec.utf8Decode(prefix));
      if (!matched) return { data: source, contentType };
      const body = new Uint8Array(source.length - matched[0].length);
      body.set(prefix.subarray(matched[0].length));
      body.set(source.subarray(limit), limit - matched[0].length);
      const chunks = [];
      for (let offset = 0; offset < body.length; offset += 8192) {
        let chunk = '';
        const end = Math.min(offset + 8192, body.length);
        for (let index = offset; index < end; index++) chunk += String.fromCharCode(body[index]);
        chunks.push(chunk);
      }
      return { data: hg.codec.base64Decode(chunks.join('').replace(/\s+/g, '')), contentType: matched[1] };
    },
    home: {
      async getSections(params, ctx) {
        // 首頁與分類頁共用同一份分類清單；三個標籤並行請求，避免逐一等待。
        const categories = await plugin.catalog.getCategories(ctx);
        const tags = categories.map(category => text(category && category.id)).filter(id => id && id !== 'all').slice(0, 3);
        if (!tags.length) {
          const latest = await catalog(1, '', '', ctx);
          return { items: [{ id: 'latest', title: '最新', layout: 'row', imageAspect: 'landscape', items: latest.items }], next: null };
        }
        const settled = await Promise.allSettled(tags.map(async tag => ({ id: tag, title: tag, layout: 'row', imageAspect: 'landscape', items: (await catalog(1, tag, '', ctx)).items })));
        const sections = settled.filter(result => result.status === 'fulfilled').map(result => result.value);
        // 單一標籤慢或失效時保留已成功分區；全失敗才把錯誤交給宿主。
        if (!sections.length) throw settled.find(result => result.status === 'rejected').reason;
        for (const result of settled) if (result.status === 'rejected') diag.record('home.partial', { err: String(result.reason && result.reason.message || result.reason || '').slice(0, 200) });
        return { items: sections, next: null };
      }
    },
    catalog: {
      async getCategories(ctx) {
        let configError = '';
        let lastCategoryError = '';
        const load = async () => {
          try {
            const config = object(await api('/configs', ctx, { platformType: 'h5' }));
            const tags = boxText(firstText(config.home_tags, config.homeTags, config.tags)).split(/[,，、]/).map(tag => tag.trim()).filter(Boolean).slice(0, 64);
            diag.record('cats.config', { keys: Object.keys(config).slice(0, 10).join(','), tags: tags.length });
            if (tags.length) return [{ id: 'all', label: '全部' }, ...tags.map(tag => ({ id: tag, label: tag }))];
            configError = '/configs 沒有回 tags';
          } catch (error) {
            configError = String(error && error.details?.reason || error && error.message || error || '');
          }
          // /configs 失效時，從最新列表的 vodClass 推導標籤，避免分類頁只剩「全部」。
          try {
            const data = await api('/vod/latest', ctx, { page: '1', limit: '20' });
            const tags = [];
            for (const row of rowsOf(data)) {
              for (const tag of tagList(row.vodClass, row.class, row.tags)) {
                if (!tags.includes(tag)) tags.push(tag);
              }
              if (tags.length >= 64) break;
            }
            diag.record('cats.fallback', { rows: rowsOf(data).length, tags: tags.length });
            if (tags.length) return [{ id: 'all', label: '全部' }, ...tags.map(tag => ({ id: tag, label: tag }))];
          } catch (error) { lastCategoryError = String(error && error.details?.reason || error && error.message || error || ''); }
          // 失敗不是「沒有分類」；拋錯讓本次呼叫結束，且不要把 null 寫進 30 分鐘快取。
          pluginError(hg, 'UPSTREAM_ERROR', '笔盒標籤分類讀取失敗', { details: { reason: configError, latest: lastCategoryError } });
        };
        const validCategories = value => Array.isArray(value) && value.length > 1;
        let hit = await categoryCacheStore.get('tags', load, { maxAgeMs: CATEGORY_TTL_MS, swrMs: 0, ttlSec: 1800 });
        if (validCategories(hit.value)) return hit.value.map(category => ({ ...category }));
        // 相容舊版已寫入的 null／空陣列：清掉後立即重試，避免裝置必須等 TTL 或手動清緩存。
        await categoryCacheStore.invalidate('tags');
        hit = await categoryCacheStore.get('tags', load, { maxAgeMs: CATEGORY_TTL_MS, swrMs: 0, ttlSec: 1800 });
        if (validCategories(hit.value)) return hit.value.map(category => ({ ...category }));
        pluginError(hg, 'UPSTREAM_ERROR', '笔盒標籤分類讀取失敗', { details: { reason: configError, latest: lastCategoryError } });
      },
      async list({ categoryId, cursor }, ctx) {
        let state = {};
        if (cursor) { try { state = JSON.parse(cursor); } catch { pluginError(hg, 'INVALID_ARGUMENT', '分頁游標無效'); } }
        const page = integer(state.page) || 1;
        const tag = categoryName(categoryId) === 'all' ? '' : categoryName(categoryId);
        const result = await catalog(page, tag, '', ctx);
        return { items: result.items, next: result.hasMore ? JSON.stringify({ page: page + 1, categoryId: text(categoryId) }) : null, total: result.total };
      }
    },
    search: {
      async search({ query, cursor }, ctx) {
        const keyword = boxText(truncate(query, 80));
        if (!keyword) return { items: [], next: null, total: 0 };
        let state = {};
        if (cursor) { try { state = JSON.parse(cursor); } catch { pluginError(hg, 'INVALID_ARGUMENT', '分頁游標無效'); } }
        if (state.query && state.query !== keyword) pluginError(hg, 'INVALID_ARGUMENT', '分頁游標與搜尋詞不符');
        const page = integer(state.page) || 1;
        const result = await catalog(page, '', keyword, ctx);
        return { items: result.items, next: result.hasMore ? JSON.stringify({ page: page + 1, query: keyword }) : null, total: result.total };
      }
    },
    media: {
      async getDetail({ id }, ctx) {
        const parsed = parseId(id);
        if (!parsed) pluginError(hg, 'INVALID_ARGUMENT', '笔盒 ID 无效');
        return detail(parsed.id, ctx);
      },
      async resolvePlayback({ episodeId }, ctx) {
        const parsed = parseId(episodeId);
        if (!parsed) pluginError(hg, 'INVALID_ARGUMENT', '笔盒分集 ID 无效');
        return playback(parsed.id, parsed.n, ctx);
      },
      matchUrl({ url }) {
        try {
          const parsed = new URL(url);
          if (!/^(bh4066\.top|beabox\.cc|beabox\.live)$/.test(parsed.hostname.replace(/^www\./, ''))) return null;
          const match = /^\/(?:vods?|detail)\/([A-Za-z0-9]{1,64})/.exec(parsed.pathname) || /^\/vods?\/([A-Za-z0-9]{1,64})/.exec(parsed.pathname);
          const id = match?.[1] || text(parsed.searchParams.get('id'));
          return validId(id) ? { mediaId: 'beabox:' + id } : null;
        } catch { return null; }
      }
    }
  };
  // v0.6.8：入口記錄。熔斷是宿主 runtime 層，JS 無法攔；但每次呼叫與失敗明細都會落到 storage，
  // 並在失敗時鏡像最近 5 筆到宿主日誌（App 內「插件日誌」可直接看，不必 adb）。
  const guarded = {};
  for (const group of Object.keys(plugin)) {
    const value = plugin[group];
    if (typeof value === 'function') { guarded[group] = value; continue; }
    if (!value || typeof value !== 'object') { guarded[group] = value; continue; }
    const copy = {};
    for (const name of Object.keys(value)) {
      const fn = value[name];
      if (typeof fn !== 'function' || (group === 'media' && name === 'matchUrl')) { copy[name] = fn; continue; }
      copy[name] = async function guardedCall(...args) {
        const label = group + '.' + name;
        diag.record('call', { m: label });
        try {
          const result = await fn.apply(value, args);
          diag.record('done', { m: label });
          return result;
        } catch (error) {
          diag.record('fail', { m: label, code: error && error.code, err: error && error.message, d: error && error.details ? JSON.stringify(error.details).slice(0, 240) : '' });
          try { hg.log.warn('beabox ' + label + ' 失败：' + String((error && error.message) || error) + ' 最近：' + JSON.stringify(diag.list().slice(-5))); } catch {}
          await diag.flush();
          throw error;
        }
      };
    }
    guarded[group] = copy;
  }
  return guarded;
}
