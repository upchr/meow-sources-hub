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
  updateUrl: 'https://raw.githubusercontent.com/davncl-star/hghub-hongguo-plugins/main/dist/fansly.js',
  id: 'zhenguojian.fansly',
  name: 'Fansly',
  version: '0.6.22',
  protocol: 1,
  kind: 'source',
  description: 'Fansly 站源：匿名推薦、標籤搜尋與公開影片 MP4',
  homepage: 'https://fansly.com/explore/foryou',
  defaultHeaders: { Referer: 'https://fansly.com/' },
  timeouts: { read: 30, playback: 60 },
  linkDomains: ['fansly.com', 'www.fansly.com'],
  network: { mode: 'native', origin: 'https://fansly.com', vpnHint: true }
};

const SITE = 'https://fansly.com';
const API = 'https://apiv3.fansly.com/api/v1';
const ID = /^[0-9]{15,21}$/;
const PAGE_SIZE = 10;
const MEDIA_PATH = /^\/media\/([0-9]{15,21})\/?$/;

function text(value) { return value == null ? '' : String(value).trim(); }
function truncate(value, limit) { const chars = [...text(value)]; return chars.length > limit ? chars.slice(0, limit).join('') : chars.join(''); }
function pluginError(hg, code, message, options) { throw new hg.PluginError(code, message, options); }
function cancelled(hg, ctx) { if (ctx && ctx.signal && ctx.signal.aborted) pluginError(hg, 'CANCELLED', '操作已取消'); }
function validId(hg, value) { const id = text(value); if (!ID.test(id)) pluginError(hg, 'NOT_FOUND', '影片編號無效'); return id; }
function cleanUrl(value) {
  try {
    const url = new URL(text(value), 'https://cdn3.fansly.com');
    if (url.protocol !== 'https:' || url.username || url.password) return '';
    return url.href;
  } catch { return ''; }
}
function cover(hg, value) {
  const url = cleanUrl(value);
  return url ? { url: stableImageRef(url), headers: { Referer: SITE + '/' } } : undefined;
}
function readCursor(hg, cursor, fallback) {
  if (!cursor) return fallback;
  try { const state = JSON.parse(cursor); return state && typeof state === 'object' ? state : fallback; }
  catch { pluginError(hg, 'INVALID_ARGUMENT', '分頁游標無效'); }
}

export default function createPlugin(hg) {
  let clockOffset = 0;
  let clockReady = false;
  let clientReady = false;

  function clientCheck(path, clientId) {
    const value = 'necvac-govry3-tybkYz_' + path + '_' + clientId;
    let h1 = 3735928559, h2 = 1103547991;
    for (let i = 0; i < value.length; i += 1) {
      const code = value.charCodeAt(i);
      h1 = Math.imul(h1 ^ code, 2654435761);
      h2 = Math.imul(h2 ^ code, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
    h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
    h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16);
  }

  async function clientId() {
    const stored = text(await hg.storage.get('clientId'));
    if (ID.test(stored)) return stored;
    const response = await request('/device/id', {}, false);
    const id = text(response);
    if (!ID.test(id)) pluginError(hg, 'PARSE', 'Fansly 回傳的資料無效');
    await hg.storage.set('clientId', id);
    return id;
  }

  function clientTimestamp(id) {
    const prefix = String(Date.now() + clockOffset).slice(0, -4);
    let suffix = String(Number(id.slice(-2, -1)) ^ Number(prefix.slice(-1)));
    if (suffix.length < 2) suffix += id.slice(-1);
    let middle = String(Number(id.slice(-1)) ^ Number(prefix.slice(-2, -1)));
    if (middle.length < 2) middle += id.slice(-3, -2);
    return Number(prefix + middle + suffix);
  }

  async function request(path, params, initialize = true, ctx) {
    if (initialize && !clockReady) {
      const version = await request('/versioning', {}, false, ctx);
      const ts = Number(version && version.ts);
      if (!Number.isSafeInteger(ts) || ts <= 0) pluginError(hg, 'PARSE', 'Fansly 回傳的資料無效');
      const offset = ts - Date.now();
      clockOffset = Math.abs(offset) > 30000 ? offset : 0;
      clockReady = true;
    }
    const id = initialize ? await clientId() : '';
    const url = new URL(API + path);
    for (const [key, value] of Object.entries({ ...(params || {}), 'ngsw-bypass': 'true' })) url.searchParams.set(key, String(value));
    const headers = { Accept: 'application/json', Referer: SITE + '/' };
    if (initialize) {
      headers['fansly-client-ts'] = String(clientTimestamp(id));
      headers['fansly-client-check'] = clientCheck(url.pathname, id);
      headers['fansly-client-id'] = id;
    }
    cancelled(hg, ctx);
    const response = await hg.http.fetch({
      url: url.href, method: 'GET', headers, responseType: 'text', signal: ctx && ctx.signal,
      timeoutMs: 28000, maxBytes: 8 * 1024 * 1024, retry: 1, credentials: 'omit'
    });
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) pluginError(hg, 'AUTH_REQUIRED', '請先登入 Fansly 後檢視此內容', { details: { status: response.status } });
      pluginError(hg, response.status === 404 ? 'NOT_FOUND' : 'UPSTREAM_ERROR', 'Fansly 請求失敗', { details: { status: response.status } });
    }
    let body;
    try { body = JSON.parse(text(response.data)); } catch { pluginError(hg, 'PARSE', 'Fansly 回傳的資料無效'); }
    if (body && body.success !== true) {
      const code = Number(body && body.error && body.error.code);
      if (code === 401 || code === 403) pluginError(hg, 'AUTH_REQUIRED', '請先登入 Fansly 後檢視此內容');
      pluginError(hg, 'PARSE', 'Fansly 回傳的資料無效');
    }
    const data = body && body.response;
    if (path === '/device/id') { if (typeof data !== 'string') pluginError(hg, 'PARSE', 'Fansly 回傳的資料無效'); return data; }
    if (!data || typeof data !== 'object') pluginError(hg, 'PARSE', 'Fansly 回傳的資料無效');
    return data;
  }

  function work(suggestion, data) {
    const offer = text(suggestion && suggestion.mediaOfferId);
    if (!ID.test(offer)) return null;
    const media = (Array.isArray(data && data.accountMedia) ? data.accountMedia : []).find(row => String(row && row.id) === offer);
    if (!media || !media.media || Number(media.media.type) !== 2 || !/^video\//i.test(text(media.media.mimetype))) return null;
    const raw = media.media;
    const postId = text(suggestion && suggestion.correlationId);
    const post = (Array.isArray(data && data.posts) ? data.posts : []).find(row => String(row && row.id) === postId);
    const account = (Array.isArray(data && data.accounts) ? data.accounts : []).find(row => String(row && row.id) === String(media.accountId));
    const sensitive = (Number(raw.flags) & 128) !== 0;
    const paid = media.access !== true;
    const location = cleanUrl(Array.isArray(raw.locations) ? raw.locations[0] && raw.locations[0].location : '');
    const access = !paid && media.deleted !== true && !sensitive && !!location && /^video\/(?:mp4|quicktime)$/i.test(text(raw.mimetype));
    const variants = Array.isArray(raw.variants) ? raw.variants : [];
    const preview = variants.find(item => item && item.type === 3) || variants.find(item => item && item.type === 1) || variants.find(item => item && item.type === 4);
    const workCover = cleanUrl(preview && Array.isArray(preview.locations) && preview.locations[0] && preview.locations[0].location);
    const title = truncate(text(post && post.content) || text(account && (account.displayName || account.username)) || 'Fansly 影片', 160);
    const tags = (Array.isArray(suggestion.postTags) ? suggestion.postTags : []).map(row => text(row && row.tag)).filter(tag => tag && tag.length < 80).slice(0, 30);
    const item = {
      id: offer, title, type: 'movie', category: '视频',
      cover: cover(hg, workCover), tags,
      badge: paid ? '需訂閱' : sensitive ? '需登入' : undefined
    };
    const entry = {
      id: offer, accountId: text(media.accountId), access, paid, sensitive, fetchedAt: Date.now(),
      media: { id: text(raw.id), type: Number(raw.type), mimetype: text(raw.mimetype), location },
      preview: item, postId, uploader: text(account && account.username)
    };
    return { entry, item };
  }

  async function feed(tagIds, after, ctx, action) {
    const data = await request('/contentdiscovery/media/suggestionsnew', { before: 0, after: after || '0', tagIds: (tagIds || []).join(','), limit: PAGE_SIZE, offset: 0 }, true, ctx);
    const suggestions = Array.isArray(data.mediaOfferSuggestions) ? data.mediaOfferSuggestions : [];
    if (!suggestions.length) return { items: [], next: null, total: 0 };
    if (!Array.isArray(data.aggregationData && data.aggregationData.accountMedia)) pluginError(hg, 'PARSE', 'Fansly 回傳的資料無效');
    const rows = suggestions.map(row => work(row, data.aggregationData)).filter(Boolean);
    const cursor = text(suggestions[suggestions.length - 1] && suggestions[suggestions.length - 1].id);
    if (!ID.test(cursor)) pluginError(hg, 'PARSE', 'Fansly 回傳的資料無效');
    return { items: rows.map(row => row.item), next: JSON.stringify({ after: cursor, tagIds: (tagIds || []).join(','), action }), total: undefined };
  }

  async function remember(entries) {
    try {
      const saved = JSON.parse(await hg.storage.get('media') || '{}') || {};
      for (const entry of entries) if (entry && ID.test(entry.id)) saved[entry.id] = entry;
      const ids = Object.keys(saved);
      for (const id of ids.slice(0, Math.max(0, ids.length - 300))) delete saved[id];
      await hg.storage.set('media', JSON.stringify(saved));
    } catch { /* 快取失敗只影響重抓 */ }
  }

  async function loadMedia(id, ctx) {
    const mediaId = validId(hg, id);
    let previous = null;
    try {
      const saved = JSON.parse(await hg.storage.get('media') || '{}') || {};
      previous = saved[mediaId] || null;
      if (previous && Date.now() - Number(previous.fetchedAt) < 60000) return previous;
    } catch { /* 忽略壞掉的快取 */ }
    const data = await request('/account/media', { ids: mediaId }, true, ctx);
    const rows = Array.isArray(data) ? data : [];
    const media = rows.find(row => String(row && row.id) === mediaId);
    const result = work({ mediaOfferId: mediaId, correlationId: '' }, { accountMedia: media ? [media] : [] });
    if (!result) pluginError(hg, 'NOT_FOUND', '影片不存在或已被刪除');
    result.entry.preview = { ...result.item, ...(previous && previous.preview ? previous.preview : {}), cover: result.item.cover || (previous && previous.preview && previous.preview.cover) };
    result.entry.uploader = result.entry.uploader || (previous && previous.uploader) || '';
    await remember([result.entry]);
    return result.entry;
  }

  async function searchTags(keyword, ctx) {
    const query = truncate(text(keyword).replace(/^#/, ''), 100);
    if (!query) return [];
    const data = await request('/search/mediaoffersuggestiontags', { query, limit: 10, offset: 0 }, true, ctx);
    const rows = data.searchResults && data.searchResults.mediaOfferSuggestionTags;
    if (!Array.isArray(rows)) pluginError(hg, 'PARSE', 'Fansly 回傳的資料無效');
    const seen = new Set();
    return rows.slice(0, 10).map(row => ({ id: text(row && row.id), tag: text(row && (row.tag || row.label)), label: text(row && (row.label || row.tag)) }))
      .filter(row => ID.test(row.id) && row.tag && !seen.has(row.tag.toLowerCase()) && seen.add(row.tag.toLowerCase()));
  }

  return {
    home: {
      async getSections(params, ctx) {
        const sections = [];
        try {
          const result = await feed([], '0', ctx, 'home');
          if (result.items.length) sections.push({ id: 'recommend', title: '推薦', layout: 'grid', imageAspect: 'portrait', more: true, items: result.items.slice(0, 12) });
        } catch (error) { if (error && error.code === 'CANCELLED') throw error; }
        return { items: sections, next: null };
      },
      async listSection({ sectionId, cursor }, ctx) {
        if (text(sectionId) !== 'recommend') pluginError(hg, 'INVALID_ARGUMENT', '未知分區');
        const state = readCursor(hg, cursor, { after: '0' });
        return feed([], text(state.after) || '0', ctx, 'home');
      }
    },
    catalog: {
      async getCategories() { return [{ id: 'recommend', label: '推薦' }]; },
      async list({ categoryId, cursor }, ctx) {
        if (text(categoryId) !== 'recommend') pluginError(hg, 'INVALID_ARGUMENT', '未知分類');
        const state = readCursor(hg, cursor, { after: '0' });
        return feed([], text(state.after) || '0', ctx, 'catalog');
      }
    },
    search: {
      async search({ query, cursor }, ctx) {
        const keyword = truncate(text(query), 100);
        if (!keyword) return { items: [], next: null, total: 0 };
        const state = readCursor(hg, cursor, {});
        let tagIds = Array.isArray(state.tagIds) ? state.tagIds.map(String) : [];
        if (!tagIds.length) {
          const rows = await searchTags(keyword, ctx);
          const match = rows.find(row => row.tag.toLowerCase() === keyword.toLowerCase()) || rows[0];
          if (!match) return { items: [], next: null, total: 0 };
          tagIds = [match.id];
        }
        return feed(tagIds, text(state.after) || '0', ctx, 'search');
      }
    },
    media: {
      async getDetail({ id }, ctx) {
        const entry = await loadMedia(id, ctx);
        const playlists = [{ id: 'main', label: '正片', episodes: [{ id: entry.id, index: 1, title: '正片' }] }];
        return {
          id: entry.id, title: entry.preview.title, type: 'movie', category: '视频',
          cover: entry.preview.cover, tags: entry.preview.tags || [],
          credits: entry.uploader ? [{ role: 'uploader', name: entry.uploader }] : [],
          playlists, episodeCount: 1
        };
      },
      async resolvePlayback({ episodeId }, ctx) {
        const entry = await loadMedia(episodeId, ctx);
        if (!entry.access) {
          if (entry.paid) pluginError(hg, 'CONTENT_LOCKED', '此影片需在 Fansly 訂閱或購買後才能觀看');
          if (entry.sensitive) pluginError(hg, 'AUTH_REQUIRED', '請先登入 Fansly 後檢視此內容');
          pluginError(hg, 'UNSUPPORTED', '此影片暫無可用播放網址');
        }
        const url = cleanUrl(entry.media.location);
        if (!url) pluginError(hg, 'UNSUPPORTED', '此影片暫無可用播放網址');
        return { streams: [{ url, kind: 'media', format: 'progressive', label: 'MP4', headers: { Referer: SITE + '/' } }], expiresAt: Date.now() + 3600000 };
      },
      matchUrl({ url }) {
        try {
          const parsed = new URL(url);
          if (!/(^|\.)fansly\.com$/i.test(parsed.hostname)) return null;
          const match = MEDIA_PATH.exec(parsed.pathname);
          return match ? { mediaId: match[1] } : null;
        } catch { return null; }
      }
    }
  };
}
