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
  category: 'adult-short',
  mature: true,
  updateUrl: 'https://raw.githubusercontent.com/davncl-star/hghub-hongguo-plugins/main/dist/jinguoduanju.js',
  id: 'zhenguojian.jinguoduanju',
  name: '禁果短剧',
  version: '0.6.22',
  protocol: 1,
  kind: 'source',
  description: '禁果短剧站源移植',
  homepage: 'https://jinguoduanju.app/',
  defaultHeaders: { Referer: 'https://jinguoduanju.app/' },
  timeouts: { read: 20, detail: 20, playback: 20 }
};

const SITE = 'https://jinguoduanju.app';
const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const BASES = [SITE + '/api/v1', 'https://jgdj.app/api/v1', 'https://play.jinguoduanju.app/api/v1'];
const PAGE_SIZE = 24;
const LISTING_TTL_MS = 10 * 60 * 1000;
const HOME_CATEGORY = 'home';
const HEAT_CATEGORY = 'heat';
const CATS = [{ id: HOME_CATEGORY, label: '推荐' }, { id: HEAT_CATEGORY, label: '热度' }];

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
function firstText(...values) { for (const value of values) { const out = text(value); if (out) return out; } return ''; }
function truncate(value, limit) { const chars = [...text(value)]; return chars.length > limit ? chars.slice(0, limit).join('') : chars.join(''); }
function pluginError(hg, code, message, options) { throw new hg.PluginError(code, message, options); }
function cancelled(hg, ctx) { if (ctx && ctx.signal && ctx.signal.aborted) pluginError(hg, 'CANCELLED', '操作已取消'); }
function safeJSON(body) { return String(body).replace(/(^|[:,\s])(\d{16,})(?=\s*[,}\]])/g, '$1"$2"'); }
function unescapeHTML(value) {
  return text(value).replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ').replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code) || 0));
}
function cover(candidate) {
  const url = text(candidate);
  if (!url) return undefined;
  const absolute = /^https?:\/\//i.test(url) ? url : (url.startsWith('//') ? 'https:' + url : SITE + '/' + url.replace(/^\//, ''));
  return { url: stableImageRef(absolute), headers: { Referer: SITE + '/' } };
}
function mediaID(id) { return 'jinguoduanju:' + text(id); }
function parseMediaID(id) { const parts = text(id).split(':'); return parts[0] === 'jinguoduanju' && /^[1-9][0-9]{0,17}$/.test(parts[1]) ? { series: parts[1], episodeId: parts[2] || '' } : null; }
function validCategory(id) { return /^(?:home|heat|nav:[1-9][0-9]{0,17}|tag:[1-9][0-9]{0,17})$/.test(text(id)); }
function isActive(row) { const value = object(row); return value.active !== false && value.valid !== false && value.frontendVisible !== false; }
function encodeValue(value) { return encodeURIComponent(String(value)).replace(/%20/g, '+').replace(/%24/g, '$').replace(/%26/g, '&').replace(/%2B/g, '+').replace(/%2C/g, ',').replace(/%3A/g, ':').replace(/%3B/g, ';').replace(/%3D/g, '=').replace(/%40/g, '@'); }
function encodeQuery(query) {
  return Object.keys(query).sort().map(key => encodeValue(key) + '=' + encodeValue(query[key])).join('&');
}
function goUnquote(value) {
  let raw = text(value);
  if (!raw) return '';
  try {
    const outer = raw.charCodeAt(0) === 34 && raw.charCodeAt(raw.length - 1) === 34;
    if (outer) raw = raw.slice(1, -1);
    raw = raw.replace(/\\([nrtbf\\"])/g, (_, ch) => ({ n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' }[ch] || ch));
  } catch {}
  return raw;
}

function rowsOf(value) {
  if (Array.isArray(value)) return value;
  const root = object(value);
  for (const key of ['dramas', 'list', 'items', 'records']) if (Array.isArray(root[key])) return root[key];
  return [];
}

function mapItem(row) {
  const value = object(row);
  const id = text(value.id);
  const title = text(value.title);
  if (!/^[1-9][0-9]{0,17}$/.test(id) || !title) return null;
  const tags = Array.isArray(value.tags) ? value.tags.map(tag => text(tag)).filter(Boolean).slice(0, 32) : [];
  const item = {
    id: mediaID(id), title: truncate(title, 256), type: 'series', category: tags[0] || '短剧',
    description: truncate(firstText(text(value.description), text(value.subtitle)), 12000),
    cover: cover(firstText(text(value.coverUrl), text(value.cover)))
  };
  const count = Number(value.episodeCount);
  if (Number.isInteger(count) && count > 0) item.episodeCount = count;
  if (tags.length) item.tags = tags;
  return item;
}

function catalogQuery(category, query) {
  const values = { sort: 'latest' };
  if (query) { values.q = query; return values; }
  if (category === HOME_CATEGORY) values.displayArea = 'HOME_FEED';
  else if (category === HEAT_CATEGORY) values.sort = 'heat';
  else if (category.startsWith('nav:')) values.navigationId = category.slice(4);
  else if (category.startsWith('tag:')) values.tags = category.slice(4);
  return values;
}

function newDeviceID(hg) {
  const bytes = hg.crypto.randomBytes(16);
  if (!bytes || bytes.length < 16) pluginError(hg, 'UPSTREAM_ERROR', '无法生成设备标识');
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = hg.codec.hexEncode(bytes);
  return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16) + '-' + hex.slice(16, 20) + '-' + hex.slice(20);
}

export default function createPlugin(hg) {
  const stateCache = createCache(hg, 'guoapp.jinguoduanju', { ttlSec: 600, maxAgeMs: LISTING_TTL_MS, swrMs: 0 });
  const listingCache = createCache(hg, 'guoapp.jinguoduanju.listing.', { ttlSec: 600, maxAgeMs: LISTING_TTL_MS, swrMs: 0 });
  async function baseURL() {
    const hit = await stateCache.get('base', async () => '', { maxAgeMs: 86400000 * 30, swrMs: 0 });
    const saved = text(unwrap(hit.value));
    return BASES.includes(saved) ? saved : BASES[0];
  }
  async function ensureToken(ctx, force) {
    if (!force) {
      const hit = await stateCache.get('token', async () => '', { maxAgeMs: 86400000 * 7, swrMs: 0 });
      const cached = text(unwrap(hit.value));
      if (cached) return cached;
    }
    const deviceHit = await stateCache.get('device', async () => '', { maxAgeMs: 86400000 * 365, swrMs: 0 });
    let deviceId = text(unwrap(deviceHit.value));
    if (!deviceId) { deviceId = newDeviceID(hg); await stateCache.set('device', deviceId, 86400 * 365); }
    const body = JSON.stringify({ attributionToken: '', channelCode: '', deviceId: 'h5:' + deviceId });
    for (const base of BASES) {
      const response = await hg.http.fetch({
        url: base + '/auth/device', method: 'POST', body: { json: { attributionToken: '', channelCode: '', deviceId: 'h5:' + deviceId } },
        headers: { 'User-Agent': UA, Accept: 'application/json', 'Content-Type': 'application/json', Referer: SITE + '/', Origin: SITE },
        responseType: 'text', signal: ctx && ctx.signal, timeoutMs: 20000, maxBytes: 2 * 1024 * 1024, retry: 0
      });
      if (!response.ok) continue;
      let decoded;
      try { decoded = object(JSON.parse(safeJSON(text(response.data)))); } catch { continue; }
      const token = text(decoded.token);
      if (!token) continue;
      await stateCache.set('token', token);
      await stateCache.set('base', base);
      void body;
      return token;
    }
    pluginError(hg, 'UPSTREAM_ERROR', '禁果短剧 授权失败');
  }

  async function api(route, query, ctx, method, body, retry) {
    cancelled(hg, ctx);
    const pinned = await baseURL();
    const bases = [pinned, ...BASES.filter(base => base !== pinned)];
    let token = await ensureToken(ctx, false);
    for (let attempt = 0; attempt < 2; attempt++) {
      for (const base of bases) {
        let url = base + route;
        if (query && Object.keys(query).length) url += '?' + encodeQuery(query);
        const headers = { 'User-Agent': UA, Accept: 'application/json, text/plain, */*', 'Accept-Language': 'zh-CN,zh;q=0.9', Referer: SITE + '/', Origin: SITE };
        if (token) headers.Authorization = 'Bearer ' + token;
        if (method === 'POST') headers['Content-Type'] = 'application/json';
        const response = await hg.http.fetch({
          url, method: method || 'GET', headers, body: method === 'POST' ? { json: body || {} } : undefined,
          responseType: 'text', signal: ctx && ctx.signal, timeoutMs: 20000, maxBytes: 8 * 1024 * 1024, retry: 0,
          ...(method ? {} : { credentials: 'omit', cache: { ttlSec: 300, staleIfErrorSec: 86400 } })
        });
        if (response.status === 401 && attempt === 0) { token = await ensureToken(ctx, true); continue; }
        if (!response.ok) pluginError(hg, 'UPSTREAM_ERROR', '禁果短剧 接口请求失败', { details: { status: response.status } });
        let decoded;
        try { decoded = JSON.parse(safeJSON(text(response.data))); } catch { pluginError(hg, 'UPSTREAM_CHANGED', '禁果短剧 返回数据格式异常'); }
        await stateCache.set('base', base);
        return decoded;
      }
    }
    pluginError(hg, 'UPSTREAM_ERROR', '禁果短剧 线路暂不可用');
  }

  async function listing(category, query, ctx) {
    const key = 'guoapp.jinguoduanju.listing.' + category + '.' + query;
    const hit = await listingCache.get(key, async () => null, { maxAgeMs: LISTING_TTL_MS, swrMs: 0 });
    const cached = unwrap(hit.value);
    if (cached && Array.isArray(cached.items)) return cached.items;
    const decoded = await api('/dramas', catalogQuery(category, query), ctx);
    const items = [];
    const seen = new Set();
    for (const row of rowsOf(decoded)) {
      const item = mapItem(row);
      if (!item || seen.has(item.id)) continue;
      seen.add(item.id);
      items.push(item);
    }
    await listingCache.set(key, { items });
    return items;
  }

  async function categories(ctx) {
    let navigation = [];
    let filters = [];
    try { navigation = await api('/top-navigation', null, ctx); } catch { navigation = []; }
    try { filters = await api('/filter-config', null, ctx); } catch { filters = []; }
    const out = CATS.map(item => ({ ...item }));
    const seen = new Set(out.map(item => item.id));
    const add = (id, label) => {
      if (!validCategory(id) || !label || seen.has(id) || out.length >= 64) return;
      seen.add(id);
      out.push({ id, label: truncate(label, 60) });
    };
    for (const row of Array.isArray(navigation) ? navigation : []) {
      const value = object(row);
      if (!isActive(value) || text(value.targetType).toUpperCase() === 'SYSTEM') continue;
      add('nav:' + text(value.id), firstText(text(value.frontendName), text(value.name)));
    }
    for (const group of Array.isArray(filters) ? filters : []) {
      const value = object(group);
      if (!isActive(value)) continue;
      for (const tag of Array.isArray(value.tags) ? value.tags : []) {
        const row = object(tag);
        if (!isActive(row)) continue;
        add('tag:' + text(row.id), firstText(text(row.frontendName), text(row.name)));
      }
    }
    return out;
  }

  async function detail(series, ctx) {
    if (!/^[1-9][0-9]{0,17}$/.test(series)) pluginError(hg, 'INVALID_ARGUMENT', '禁果短剧 ID 无效');
    const decoded = await api('/dramas/' + encodeURIComponent(series), null, ctx);
    const root = object(decoded);
    const drama = object(root.drama);
    const item = mapItem({ ...drama, id: firstText(text(drama.id), series) });
    if (!item) pluginError(hg, 'UPSTREAM_CHANGED', '禁果短剧 详情资料不完整');
    const episodes = Array.isArray(root.episodes) ? root.episodes : [];
    const playlists = episodes.map((row, index) => {
      const value = object(row);
      const episodeId = text(value.id);
      if (!episodeId) return null;
      return {
        id: mediaID(series) + ':' + episodeId,
        index: Number(value.number) || index + 1,
        title: truncate(firstText(text(value.title), '第' + (Number(value.number) || index + 1) + '集'), 120),
        ...(value.locked === true ? { vip: true } : {})
      };
    }).filter(Boolean).sort((a, b) => a.index - b.index);
    return { ...item, playlists: [{ id: 'main', episodes: playlists }] };
  }

  async function playback(episodeId, ctx) {
    if (!episodeId || !/^[A-Za-z0-9_-]{1,64}$/.test(episodeId)) pluginError(hg, 'INVALID_ARGUMENT', '禁果短剧 分集 ID 无效');
    const decoded = await api('/episodes/' + encodeURIComponent(episodeId) + '/play', null, ctx);
    const root = object(decoded);
    const allow = object(root.allowance);
    let url = goUnquote(firstText(text(root.videoUrl), text(root.url)));
    if (/^\/\//.test(url)) url = 'https:' + url;
    else if (url && !/^https?:\/\//i.test(url)) url = SITE + '/' + url.replace(/^\//, '');
    if (allow.allowed === false) pluginError(hg, 'UPSTREAM_CHANGED', '禁果短剧 该分集暂不可播放');
    if (!url || !/\.(?:m3u8|mp4)(?:[?#]|$)/i.test(url)) pluginError(hg, 'UPSTREAM_CHANGED', '禁果短剧 播放地址无效');
    return { streams: [{ url, format: /\.m3u8(?:[?#]|$)/i.test(url) ? 'hls' : 'progressive', headers: { Referer: SITE + '/' } }], servers: [{ id: 'main', label: '默认线路' }] };
  }

  return {
    home: {
      async getSections(params, ctx) {
        const sections = [];
        const rows = await listing(HOME_CATEGORY, '', ctx);
        if (rows.length) sections.push({ id: HOME_CATEGORY, title: '推荐', layout: 'row', imageAspect: 'portrait', items: rows.slice(0, 24) });
        const hot = await listing(HEAT_CATEGORY, '', ctx);
        if (hot.length) sections.push({ id: HEAT_CATEGORY, title: '热度', layout: 'row', imageAspect: 'portrait', items: hot.slice(0, 24) });
        return { items: sections, next: null };
      }
    },
    catalog: {
      async getCategories(ctx) { return categories(ctx); },
      async list({ categoryId, cursor }, ctx) {
        let state = {};
        if (cursor) { try { state = JSON.parse(cursor); } catch { pluginError(hg, 'INVALID_ARGUMENT', '分頁游標無效'); } }
        const page = Number.isInteger(state.page) && state.page > 0 ? state.page : 1;
        const category = validCategory(categoryId) ? categoryId : HOME_CATEGORY;
        const items = await listing(category, '', ctx);
        const start = (page - 1) * PAGE_SIZE;
        const hasMore = start + PAGE_SIZE < items.length;
        return { items: items.slice(start, start + PAGE_SIZE), next: hasMore ? JSON.stringify({ page: page + 1, categoryId: category }) : null, total: items.length };
      }
    },
    search: {
      async search({ query, cursor }, ctx) {
        const keyword = truncate(query, 80);
        if (!keyword) return { items: [], next: null, total: 0 };
        let state = {};
        if (cursor) { try { state = JSON.parse(cursor); } catch { pluginError(hg, 'INVALID_ARGUMENT', '分頁游標無效'); } }
        const page = Number.isInteger(state.page) && state.page > 0 ? state.page : 1;
        const items = await listing(HOME_CATEGORY, keyword, ctx);
        const start = (page - 1) * PAGE_SIZE;
        return { items: items.slice(start, start + PAGE_SIZE), next: start + PAGE_SIZE < items.length ? JSON.stringify({ page: page + 1, keyword }) : null, total: items.length };
      }
    },
    media: {
      async getDetail({ id }, ctx) {
        const parsed = parseMediaID(id);
        if (!parsed) pluginError(hg, 'INVALID_ARGUMENT', '禁果短剧 ID 无效');
        return detail(parsed.series, ctx);
      },
      async resolvePlayback({ episodeId }, ctx) {
        const parsed = parseMediaID(episodeId);
        if (!parsed || !parsed.episodeId) pluginError(hg, 'INVALID_ARGUMENT', '禁果短剧 分集 ID 无效');
        return playback(parsed.episodeId, ctx);
      },
      matchUrl({ url }) {
        try {
          const parsed = new URL(url);
          if (!['jinguoduanju.app', 'jgdj.app', 'play.jinguoduanju.app'].includes(parsed.hostname)) return null;
          const match = /^\/(?:play|detail)\/(\d+)\/?$/i.exec(parsed.pathname);
          return match ? { mediaId: mediaID(match[1]) } : null;
        } catch { return null; }
      }
    }
  };
}
