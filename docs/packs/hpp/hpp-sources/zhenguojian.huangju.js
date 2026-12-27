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

// 劇果（上游 huangju.net / api.huangju.net）。
// host / API host / UA 均為上游公開常數，不是使用者憑據；guest token 只存於記憶體，不寫入 storage。

export const meta = {
  category: 'drama',
  updateUrl: 'https://raw.githubusercontent.com/davncl-star/hghub-hongguo-plugins/main/dist/huangju.js',
  id: 'zhenguojian.huangju',
  name: '劇果',
  version: '0.6.22',
  protocol: 1,
  kind: 'source',
  description: '劇果短劇（huangju.net），使用上游匿名訪客授權與 CloudFront 簽章媒体憑證',
  homepage: 'https://huangju.net',
  defaultHeaders: { Referer: 'https://huangju.net/', Origin: 'https://huangju.net' },
  timeouts: { read: 15, detail: 15, playback: 15 }
};

const SITE = 'https://huangju.net';                     // 上游公開站點常數
const API = 'https://api.huangju.net';                  // 上游公開 API 常數
const UA = 'Mozilla/5.0 (Linux; Android 11; Pixel 5) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/90.0.4430.91 Mobile Safari/537.36';
const NEWEST = '@new';
const CLOUDFRONT = ['CloudFront-Policy', 'CloudFront-Signature', 'CloudFront-Key-Pair-Id'];

function object(value) { return value && typeof value === 'object' && !Array.isArray(value) ? value : {}; }
function list(value) { return Array.isArray(value) ? value : []; }
function text(value) { return value == null ? '' : String(value).trim(); }
function firstText(...values) { for (const value of values) { const out = text(value); if (out) return out; } return ''; }
function integer(value) { const n = Number(value); return Number.isSafeInteger(n) && n > 0 ? n : 0; }
function nonNegative(value) { const n = Number(value); return Number.isSafeInteger(n) && n >= 0 ? n : -1; }
function truncate(value, limit) { const chars = [...text(value)]; return chars.length > limit ? chars.slice(0, limit).join('') : chars.join(''); }
function pluginError(hg, code, message, options) { throw new hg.PluginError(code, message, options); }
function cancelled(hg, ctx) { if (!ctx || !ctx.signal || ctx.signal.aborted) pluginError(hg, 'CANCELLED', '操作已取消'); }
function query(values) { return Object.keys(values).map(key => encodeURIComponent(key) + '=' + encodeURIComponent(String(values[key]))).join('&'); }
function validID(value) {
  const raw = text(value);
  return !!raw && raw.length <= 450 && raw === String(value) && raw !== '.' && raw !== '..' && !/[\/:?#%|"'<>]/.test(raw) && !/[\u0000-\u001f\u007f]/.test(raw);
}
function absoluteURL(value, base) {
  const raw = text(value);
  if (!raw) return '';
  try { return new URL(raw, base || SITE + '/').href; } catch { return ''; }
}
function parseID(id) {
  const parts = text(id).split(':');
  const raw = parts[0] === 'huangju' ? parts[1] : parts[0];
  return validID(raw) ? raw : '';
}
function parseEpisode(id) {
  const parts = text(id).split(':');
  if (parts.length !== 3 || parts[0] !== 'huangju' || !validID(parts[1]) || !validID(parts[2])) return null;
  return { sourceID: parts[1], episodeID: parts[2] };
}
function payload(value) {
  const row = object(value);
  return row.data != null && row.id == null && row.items == null && row.url == null ? row.data : value;
}
function parseJSON(hg, data) {
  if (data && typeof data === 'object') return data;
  try { return JSON.parse(text(data)); }
  catch { pluginError(hg, 'UPSTREAM_CHANGED', '劇果介面沒有回傳合法 JSON'); }
}
function categoryNames(row) {
  const names = [], seen = new Set();
  const add = value => {
    const name = typeof value === 'string' ? value : text(object(value).name);
    if (name && [...name].length <= 48 && !seen.has(name) && names.length < 24) { seen.add(name); names.push(name); }
  };
  add(row.category);
  for (const entry of list(row.categories)) add(entry);
  return names;
}
function mapDrama(hg, row, site, requestedID) {
  const data = object(row);
  const id = text(data.id), slug = text(data.slug);
  if (!validID(id) || !text(data.title)) pluginError(hg, 'UPSTREAM_CHANGED', '劇果返回的劇集資訊不完整');
  const sourceID = requestedID || (validID(slug) ? slug + '-' + id : '');
  if (!validID(sourceID) || (sourceID !== id && !sourceID.endsWith('-' + id))) pluginError(hg, 'UPSTREAM_CHANGED', '劇果詳情與請求劇集不符');
  const categories = categoryNames(data);
  const tags = categories.slice();
  const region = text(data.region);
  if (region) tags.push(truncate(region, 48));
  const year = nonNegative(data.year);
  if (year >= 1000 && year <= 9999) tags.push(year + '年');
  const score = text(data.score);
  const scoreNumber = Number(score);
  if (Number.isFinite(scoreNumber) && scoreNumber > 0 && scoreNumber <= 10) tags.push('評分 ' + score);
  const item = {
    id: 'huangju:' + sourceID,
    title: truncate(data.title, 256),
    type: 'series',
    description: truncate(text(data.description), 12000),
    category: categories[0] || '短劇'
  };
  if (tags.length) item.tags = tags;
  const episodes = nonNegative(data.totalEpisodes);
  if (episodes > 0 && episodes <= 100000) item.episodeCount = episodes;
  const cover = absoluteURL(firstText(data.coverUrl, data.cover, data.coverURL), site + '/');
  if (cover) item.cover = { url: cover, headers: { Referer: site + '/', 'User-Agent': UA } };
  return item;
}
function headerValues(headers, name) {
  const values = [];
  if (!headers || typeof headers !== 'object') return values;
  const target = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== target) continue;
    const value = headers[key];
    if (Array.isArray(value)) for (const item of value) values.push(String(item));
    else if (value != null) values.push(String(value));
  }
  if (!values.length && typeof headers.get === 'function') {
    const value = headers.get(name);
    if (Array.isArray(value)) for (const item of value) values.push(String(item));
    else if (value != null) values.push(String(value));
  }
  return values;
}
function cloudfrontCookie(hg, headers, setCookies, address, site, expiresAt) {
  const cookies = {};
  // 宿主把重複的 Set-Cookie 收斂成單一 header，完整清單在 response.setCookies。
  const lines = headerValues(headers, 'set-cookie').concat(list(setCookies).map(value => String(value)));
  for (const line of lines) {
    const first = String(line).split(';')[0], split = first.indexOf('=');
    if (split < 1) continue;
    const name = first.slice(0, split).trim();
    if (CLOUDFRONT.includes(name)) cookies[name] = first.slice(split + 1).trim();
  }
  const joined = lines.join('; ');
  const pattern = /(?:^|[,;\s])CloudFront-(Policy|Signature|Key-Pair-Id)\s*=\s*([^;,\s"']+)/g;
  let match;
  while ((match = pattern.exec(joined))) cookies['CloudFront-' + match[1]] = match[2];
  const values = [];
  for (const name of CLOUDFRONT) {
    const value = cookies[name];
    if (!value || value.length > 8192 || /[,;"\\]/.test(value) || /[\u0000-\u0020\u007f-\uffff]/.test(value)) pluginError(hg, 'UPSTREAM_CHANGED', '劇果未返回完整的媒體憑證，請重試');
    values.push(name + '=' + value);
  }
  let expiry = 0;
  const stamp = Number(expiresAt);
  if (Number.isFinite(stamp) && stamp > 0) expiry = stamp > 100000000000 ? stamp : stamp * 1000;
  else if (expiresAt) { const parsed = Date.parse(text(expiresAt)); if (Number.isFinite(parsed)) expiry = parsed; }
  if (expiry && Date.now() >= expiry) pluginError(hg, 'UPSTREAM_ERROR', '劇果媒體憑證已過期，請重試', { retryable: true });
  try {
    const parsed = new URL(address);
    if (!/^https?:$/i.test(parsed.protocol) || parsed.username || parsed.password) pluginError(hg, 'UPSTREAM_CHANGED', '劇果播放位址無效');
  } catch { pluginError(hg, 'UPSTREAM_CHANGED', '劇果播放位址無效'); }
  return values.join('; ');
}

export default function createPlugin(hg) {
  let token = null;
  let deviceID = null;
  let categories = [{ id: NEWEST, label: '最新' }];

  async function guestToken(ctx) {
    if (token) return token;
    cancelled(hg, ctx);
    if (!deviceID) deviceID = hg.crypto.randomUUID();
    const response = await hg.http.fetch({
      url: API + '/auth/guest', method: 'POST',
      headers: { 'User-Agent': UA, Accept: 'application/json, text/plain, */*', 'Accept-Language': 'zh-CN,zh;q=0.9', Referer: SITE + '/', Origin: SITE, 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: deviceID }), responseType: 'json', signal: ctx.signal, timeoutMs: 15000, maxBytes: 64 * 1024, retry: 0
    });
    if (!response.ok) pluginError(hg, 'UPSTREAM_ERROR', '劇果訪客授權暫時不可用', { retryable: response.status >= 500, details: { status: response.status } });
    const row = object(payload(parseJSON(hg, response.data)));
    const next = firstText(row.token);
    if (!next || next.length > 8192 || /[\u0000-\u0020\u007f-\uffff]/.test(next)) pluginError(hg, 'UPSTREAM_CHANGED', '劇果未返回有效的訪客授權');
    token = next;
    return token;
  }
  async function request(route, values, ctx) {
    let last;
    for (let attempt = 0; attempt < 2; attempt++) {
      cancelled(hg, ctx);
      const current = await guestToken(ctx);
      const suffix = values && Object.keys(values).length ? '?' + query(values) : '';
      const response = await hg.http.fetch({
        url: API + route + suffix,
        headers: { 'User-Agent': UA, Accept: 'application/json, text/plain, */*', 'Accept-Language': 'zh-CN,zh;q=0.9', Referer: SITE + '/', Origin: SITE, Authorization: 'Bearer ' + current },
        responseType: 'json', signal: ctx.signal, timeoutMs: 15000, maxBytes: 8 * 1024 * 1024, retry: 0
      });
      if ((response.status === 401 || response.status === 403) && attempt === 0) { token = null; last = response; continue; }
      if (!response.ok) pluginError(hg, 'UPSTREAM_ERROR', '劇果介面暫時不可用', { retryable: response.status >= 500, details: { status: response.status } });
      return { data: payload(parseJSON(hg, response.data)), headers: response.headers, setCookies: list(response.setCookies) };
    }
    pluginError(hg, 'UPSTREAM_ERROR', '劇果訪客授權已失效，請重試', { retryable: true, details: { status: last && last.status } });
  }
  async function loadCategories(ctx) {
    const { data } = await request('/categories', null, ctx);
    const rows = list(data);
    // 上游分類會持續成長（2026-12 已 438 筆），上限只防失控回應，不是 UI 容量。
    if (!rows.length || rows.length > 5000) pluginError(hg, 'UPSTREAM_CHANGED', '劇果分類資料格式無效');
    const result = [{ id: NEWEST, label: '最新' }], seen = new Set([NEWEST]);
    for (const entry of rows) {
      const row = object(entry), id = text(row.slug), label = text(row.name);
      if (id === 'hot') continue;
      if (!validID(id) || !label || [...label].length > 48 || seen.has(id)) pluginError(hg, 'UPSTREAM_CHANGED', '劇果分類資料包含無效或重複條目');
      seen.add(id); result.push({ id, label });
    }
    categories = result;
    return result;
  }
  async function catalog(page, category, keyword, ctx) {
    if (page < 1 || page > 1000000 || text(keyword).length > 1024) pluginError(hg, 'INVALID_ARGUMENT', '劇果目錄查詢參數無效');
    const values = { page: String(page) };
    if (keyword) values.q = keyword;
    else if (category === NEWEST) values.sort = 'new';
    else if (!category) values.sort = 'hot';
    else values.category = category;
    const { data } = await request('/dramas', values, ctx);
    const row = object(data), rows = list(row.items);
    if (!rows.length || rows.length > 500) pluginError(hg, 'UPSTREAM_CHANGED', '劇果目錄資料格式無效');
    const pageSize = row.pageSize == null ? 20 : nonNegative(row.pageSize);
    if (pageSize < 1 || pageSize > 500 || rows.length > pageSize) pluginError(hg, 'UPSTREAM_CHANGED', '劇果分頁資料格式無效');
    if (row.page != null && nonNegative(row.page) !== page) pluginError(hg, 'UPSTREAM_CHANGED', '劇果返回的頁碼與請求不符');
    const total = row.total == null ? 0 : nonNegative(row.total);
    if (total && total < rows.length) pluginError(hg, 'UPSTREAM_CHANGED', '劇果分頁總數無效');
    const hasMore = total ? page * pageSize < total : rows.length >= pageSize;
    const items = [], seen = new Set();
    for (const entry of rows) {
      const item = mapDrama(hg, entry, SITE, '');
      if (seen.has(item.id)) pluginError(hg, 'UPSTREAM_CHANGED', '劇果目錄包含重複劇集');
      seen.add(item.id); items.push(item);
    }
    return { items, hasMore, total };
  }
  async function detail(sourceID, ctx) {
    const { data } = await request('/dramas/' + encodeURIComponent(sourceID), null, ctx);
    const row = object(data);
    const item = mapDrama(hg, row, SITE, sourceID);
    const rows = list(row.episodes);
    if (!rows.length || rows.length > 10000) pluginError(hg, 'UPSTREAM_CHANGED', '劇果分集目錄格式無效');
    const episodes = [], seenID = new Set(), seenNumber = new Set();
    for (let index = 0; index < rows.length; index++) {
      const ep = object(rows[index]);
      if (ep.playable === false) continue;
      const id = text(ep.id);
      if (!validID(id) || seenID.has(id)) pluginError(hg, 'UPSTREAM_CHANGED', '劇果分集目錄包含無效或重複分集');
      let number = index + 1;
      if (ep.epNo != null) { const parsed = nonNegative(ep.epNo); if (parsed < 0 || parsed > 100000) pluginError(hg, 'UPSTREAM_CHANGED', '劇果分集編號無效'); if (parsed > 0) number = parsed; }
      if (seenNumber.has(number)) pluginError(hg, 'UPSTREAM_CHANGED', '劇果分集編號重複');
      seenID.add(id); seenNumber.add(number);
      episodes.push({ id: 'huangju:' + sourceID + ':' + id, index: number, title: '第 ' + number + ' 集', label: '第' + number + '集' });
    }
    episodes.sort((a, b) => a.index - b.index);
    if (!episodes.length) pluginError(hg, 'UPSTREAM_CHANGED', '劇果詳情沒有分集');
    item.episodeCount = episodes.length;
    return { ...item, playlists: [{ id: 'main', episodes }] };
  }
  async function playback(episodeID, ctx) {
    const { data, headers, setCookies } = await request('/play/' + encodeURIComponent(episodeID), null, ctx);
    const address = text(object(data).url);
    if (!address) pluginError(hg, 'UPSTREAM_CHANGED', '劇果未返回播放位址');
    const cookie = cloudfrontCookie(hg, headers, setCookies, address, SITE, object(data).expiresAt);
    return {
      streams: [{ url: address, format: /\.m3u8(?:[?#]|$)/i.test(address) ? 'hls' : 'progressive', headers: { Referer: SITE + '/', Origin: SITE, 'User-Agent': UA, Cookie: cookie } }],
      servers: [{ id: 'main', label: '主線路' }]
    };
  }

  return {
    matchUrl(params) { return this.media.matchUrl(params); },
    home: {
      async getSections(params, ctx) {
        const list = await loadCategories(ctx), items = [];
        for (const category of list.slice(0, 3)) items.push({ id: category.id, title: category.label, layout: 'row', imageAspect: 'portrait', items: (await catalog(1, category.id, '', ctx)).items });
        return { items, next: null };
      }
    },
    catalog: {
      getCategories() { return categories.map(category => ({ ...category })); },
      async list({ categoryId, cursor }, ctx) {
        let state = {};
        if (cursor) { try { state = JSON.parse(cursor); } catch { pluginError(hg, 'INVALID_ARGUMENT', '分頁游標無效'); } }
        const page = integer(state.page) || 1, category = text(categoryId) || NEWEST;
        if (!validID(category)) pluginError(hg, 'INVALID_ARGUMENT', '未知劇果分類');
        const result = await catalog(page, category, '', ctx);
        return { items: result.items, next: result.hasMore ? JSON.stringify({ page: page + 1, categoryId: category }) : null, total: result.total };
      }
    },
    search: {
      async search({ query }, ctx) {
        const keyword = truncate(query, 256);
        if (!keyword) return { items: [], next: null, total: 0 };
        const result = await catalog(1, '', keyword, ctx);
        return { items: result.items, next: null, total: result.total };
      }
    },
    media: {
      async getDetail({ id }, ctx) {
        const sourceID = parseID(id);
        if (!sourceID) pluginError(hg, 'INVALID_ARGUMENT', '劇果劇集 ID 無效');
        return detail(sourceID, ctx);
      },
      async resolvePlayback({ episodeId }, ctx) {
        const parsed = parseEpisode(episodeId);
        if (!parsed) pluginError(hg, 'INVALID_ARGUMENT', '劇果分集 ID 無效');
        return playback(parsed.episodeID, ctx);
      },
      matchUrl({ url }) {
        try {
          const parsed = new URL(url);
          if (!['huangju.net', 'www.huangju.net', 'api.huangju.net'].includes(parsed.hostname)) return null;
          const match = /^\/(?:drama|dramas|detail)\/([^/?#]+)/.exec(parsed.pathname);
          const id = match ? decodeURIComponent(match[1]) : firstText(parsed.searchParams.get('id'), parsed.searchParams.get('dramaId'));
          return validID(id) ? { mediaId: 'huangju:' + id } : null;
        } catch { return null; }
      }
    }
  };
}