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
  updateUrl: 'https://raw.githubusercontent.com/davncl-star/hghub-hongguo-plugins/main/dist/xvideos.js',
  id: 'zhenguojian.xvideos',
  name: 'XVideos',
  version: '0.6.22',
  protocol: 1,
  kind: 'source',
  description: 'XVideos 成人站源：排行、標籤、搜尋與多清晰度播放',
  homepage: 'https://www.xvideos.com',
  defaultHeaders: { Referer: 'https://www.xvideos.com/' },
  timeouts: { read: 20, playback: 30 },
  linkDomains: ['xvideos.com', 'www.xvideos.com'],
  settings: [{ key: 'quality', type: 'select', label: '默認清晰度', default: 'high',
    options: [{ value: 'high', label: '高清' }, { value: 'low', label: '標清' }] }]
};

const BASE = 'https://www.xvideos.com';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Safari/537.36';
const ID = /^video\.[a-z0-9]{5,32}\/[a-zA-Z0-9_%./-]+$/;
const TAG = /^\/tags\/[a-z0-9][a-z0-9_-]*$/i;

function text(value) { return value == null ? '' : String(value).trim(); }
const NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', period: '.', comma: ',', colon: ':', excl: '!', quest: '?', hellip: '…', mdash: '—', ndash: '–' };
function unescapeHTML(value) {
  return text(value).replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (match, code) => {
    const point = /^#x/i.test(code) ? parseInt(code.slice(2), 16) : code[0] === '#' ? Number(code.slice(1)) : NaN;
    if (Number.isInteger(point)) return point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : match;
    const decoded = NAMED_ENTITIES[code.toLowerCase()];
    return decoded === undefined ? match : decoded;
  });
}
function stripTags(value) { return unescapeHTML(text(value).replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim(); }
function truncate(value, limit) { const chars = [...text(value)]; return chars.length > limit ? chars.slice(0, limit).join('') : chars.join(''); }
function attr(tag, name) {
  const match = new RegExp('\\b' + name + '\\s*=\\s*(["\'])([^"\']*)\\1', 'i').exec(tag);
  return match ? match[2] : '';
}
function firstAttr(tag, names) { for (const name of names) { const value = attr(tag, name); if (value) return value; } return ''; }
function pluginError(hg, code, message, options) { throw new hg.PluginError(code, message, options); }
function cancelled(hg, ctx) { if (ctx && ctx.signal && ctx.signal.aborted) pluginError(hg, 'CANCELLED', '操作已取消'); }
function parseCount(value) {
  const raw = text(value).replace(/,/g, '');
  const match = /([\d.]+)\s*([kmb])?/i.exec(raw);
  if (!match) return 0;
  const scale = { k: 1e3, m: 1e6, b: 1e9 }[(match[2] || '').toLowerCase()] || 1;
  const count = Math.round(Number(match[1]) * scale);
  return Number.isFinite(count) && count >= 0 ? count : 0;
}
function cover(value) {
  const url = text(value);
  return /^https?:\/\//i.test(url) ? { url: stableImageRef(url), headers: { Referer: BASE + '/' } } : undefined;
}
function parseMediaID(id) { const value = text(id).replace(/^\/+/, ''); return ID.test(value) ? value : null; }
function pageURL(path, page) {
  const clean = path.replace(/\/+$/, '');
  return BASE + clean + (page > 1 ? '/' + page : '');
}
function lastPage(html) {
  let max = 1;
  const area = /<ul[^>]*class=["'][^"']*\bpagination3?\b[^"']*["'][^>]*>([\s\S]{0,30000}?)<\/ul>/i.exec(html)?.[1] || '';
  for (const match of area.matchAll(/href=["']([^"']+)["']/g)) {
    let page = 0;
    try { const url = new URL(unescapeHTML(match[1]), BASE); page = Number(url.searchParams.get('p')) || Number(/\/(\d+)\/?$/.exec(url.pathname)?.[1] || 0); } catch { page = 0; }
    if (page > max && page < 100000) max = page;
  }
  return max;
}
function cardWindows(html) {
  return html.split(/<div[^>]*class=["'][^"']*\bthumb-block\b(?![\w-])[^"']*["'][^>]*>/i).slice(1).map(part => part.slice(0, 8000));
}
function parseCards(html) {
  const out = [], seen = new Set();
  for (const block of cardWindows(html)) {
    const anchor = /<a[^>]+href=["']([^"']+)["'][^>]*>/i.exec(block);
    if (!anchor) continue;
    let work = '';
    try { const url = new URL(unescapeHTML(anchor[1]), BASE); if (!/(^|\.)xvideos\.com$/i.test(url.hostname)) continue; work = url.pathname.replace(/^\/+/, ''); } catch { continue; }
    if (!ID.test(work) || seen.has(work)) continue;
    seen.add(work);
    const image = firstAttr(/<img[^>]*>/i.exec(block)?.[0] || '', ['data-src', 'src']);
    const titleBlock = /<p[^>]*class=["'][^"']*\btitle\b[^"']*["'][^>]*>([\s\S]{1,800}?)<\/p>/i.exec(block)?.[1] || '';
    const title = stripTags(/<a[^>]*>([\s\S]{1,500}?)<\/a>/i.exec(titleBlock)?.[1] || '') || unescapeHTML(attr(anchor[0], 'title'));
    if (!title) continue;
    const item = { id: work, title: truncate(title, 256), type: 'movie', category: '视频', cover: cover(image) };
    const duration = stripTags(/<span[^>]*class=["'][^"']*\bduration\b[^"']*["'][^>]*>([^<]{1,40})</i.exec(block)?.[1] || '');
    if (duration) item.badge = duration;
    const views = parseCount(/class=["'][^"']*\bviews-count\b[^"']*["'][^>]*>([^<]{1,40})</i.exec(block)?.[1] || '');
    if (views) item.stats = { views };
    out.push(item);
  }
  return out;
}
function metaContent(html, property) {
  const tag = new RegExp("<meta[^>]+property=[\"']" + property + "[\"'][^>]*>", 'i').exec(html)?.[0] || '';
  return attr(tag, 'content');
}

export default function createPlugin(hg) {
  async function fetchText(url, ctx, options) {
    cancelled(hg, ctx);
    const response = await hg.http.fetch({
      url, method: (options && options.method) || 'GET', headers: (options && options.headers) || {}, responseType: 'text',
      signal: ctx && ctx.signal, timeoutMs: (options && options.timeoutMs) || 20000,
      maxBytes: 8 * 1024 * 1024, retry: 1, credentials: 'omit'
    });
    if (!response.ok) pluginError(hg, 'UPSTREAM_ERROR', 'XVideos 请求失败', { details: { status: response.status } });
    return response;
  }
  async function getPage(path, ctx) {
    const response = await fetchText(BASE + path, ctx, { headers: { Referer: BASE + '/', 'User-Agent': UA } });
    if (response.status === 404) pluginError(hg, 'NOT_FOUND', '影片不存在');
    const html = text(response.data);
    if (!html) pluginError(hg, 'PARSE', '影片页面为空');
    if (html.length > 8 * 1024 * 1024) pluginError(hg, 'PARSE', '影片页面过大');
    return html;
  }
  async function listing(path, ctx, page) {
    const current = Math.max(1, Math.floor(Number(page) || 1));
    const html = await getPage(pageURL(path, current).slice(BASE.length), ctx);
    return { items: parseCards(html), page: current, totalPages: lastPage(html) };
  }
  function pageResult(result, cursorState) {
    return { items: result.items, next: result.page < result.totalPages
      ? JSON.stringify({ page: result.page + 1, ...cursorState }) : null, total: result.items.length };
  }
  function readCursor(cursor, fallback) {
    if (!cursor) return fallback;
    try { const state = JSON.parse(cursor); return Number.isInteger(state.page) && state.page > 0 ? state : fallback; }
    catch { pluginError(hg, 'INVALID_ARGUMENT', '分页游标无效'); }
  }
  const ROUTES = { best: '/best' };
  const TITLES = { best: '排行榜' };

  return {
    home: {
      async getSections(params, ctx) {
        const sections = [];
        for (const key of ['best']) {
          try {
            const result = await listing(ROUTES[key], ctx, 1);
            if (result.items.length) sections.push({ id: key, title: TITLES[key], layout: 'row', imageAspect: 'landscape', more: true, items: result.items.slice(0, 12) });
          } catch (error) { if (error && error.code === 'CANCELLED') throw error; }
        }
        return { items: sections, next: null };
      },
      async listSection({ sectionId, cursor }, ctx) {
        if (!ROUTES[sectionId]) pluginError(hg, 'INVALID_ARGUMENT', '未知分区');
        const state = readCursor(cursor, { page: 1 });
        return pageResult(await listing(ROUTES[sectionId], ctx, state.page), { sectionId });
      }
    },
    catalog: {
      async getCategories(params, ctx) {
        const categories = [{ id: '/best', label: '排行榜' }];
        try {
          const html = await getPage('/tags', ctx);
          const seen = new Set();
          for (const match of html.matchAll(/<a[^>]+href=["'](\/tags\/[a-z0-9][a-z0-9_-]*)["'][^>]*>([\s\S]{1,200}?)<\/a>/gi)) {
            if (/^\/tags\/(?:09|[a-z])$/i.test(match[1])) continue;
            const label = stripTags(match[2]);
            if (!label || label.length > 60 || seen.has(match[1])) continue;
            seen.add(match[1]);
            categories.push({ id: match[1], label: truncate(label, 60) });
            if (categories.length >= 61) break;
          }
        } catch (error) { if (error && error.code === 'CANCELLED') throw error; }
        return categories;
      },
      async list({ categoryId, cursor }, ctx) {
        const state = readCursor(cursor, { page: 1 });
        const category = text(categoryId);
        const path = TAG.test(category) ? category : ROUTES.best;
        return pageResult(await listing(path, ctx, state.page), { categoryId: category });
      }
    },
    search: {
      async search({ query, cursor }, ctx) {
        const keyword = truncate(query, 80).trim();
        if (!keyword) return { items: [], next: null, total: 0 };
        const state = readCursor(cursor, { page: 1 });
        const html = await getPage('/?k=' + encodeURIComponent(keyword) + (state.page > 1 ? '&p=' + state.page : ''), ctx);
        return pageResult({ items: parseCards(html), page: state.page, totalPages: lastPage(html) }, { query: keyword });
      }
    },
    media: {
      async getDetail({ id }, ctx) {
        const work = parseMediaID(id);
        if (!work) pluginError(hg, 'INVALID_ARGUMENT', 'XVideos ID 无效');
        const html = await getPage('/' + work, ctx);
        const title = stripTags(metaContent(html, 'og:title'));
        if (!title) pluginError(hg, 'NOT_FOUND', '影片不存在');
        const tags = [], seen = new Set();
        for (const match of html.matchAll(/<a[^>]+href=["'](\/tags\/[a-z0-9][a-z0-9_-]*)["'][^>]*>([\s\S]{0,300}?)<\/a>/gi)) {
          const name = stripTags(match[2]);
          if (!name || seen.has(match[1])) continue;
          seen.add(match[1]);
          tags.push(truncate(name, 60));
          if (tags.length >= 32) break;
        }
        return {
          id: work, title: truncate(title, 256), type: 'movie', category: '视频',
          cover: cover(metaContent(html, 'og:image')), description: '', tags,
          playlists: [{ id: 'main', label: '正片', episodes: [{ id: work, index: 1, title: '正片' }] }],
          episodeCount: 1
        };
      },
      async resolvePlayback({ episodeId }, ctx) {
        const work = parseMediaID(episodeId);
        if (!work) pluginError(hg, 'INVALID_ARGUMENT', 'XVideos 分集 ID 无效');
        const pageUrl = BASE + '/' + work;
        const html = await getPage('/' + work, ctx);
        const streams = [], seen = new Set();
        for (const [method, label] of [['setVideoUrlHigh', '高清'], ['setVideoUrlLow', '标清']]) {
          const match = new RegExp('html5player\\.' + method + '\\([\'"]([^\'"\\s]+)[\'"]\\)').exec(html);
          if (!match) continue;
          let url; try { url = new URL(match[1].replace(/\\\//g, '/').replace(/&amp;/g, '&'), BASE); } catch { continue; }
          if (url.protocol !== 'https:' || url.username || url.password || seen.has(url.href)) continue;
          seen.add(url.href);
          streams.push({ url: url.href, kind: 'media', format: /\.m3u8$/i.test(url.pathname) ? 'hls' : 'progressive', label, headers: { Referer: pageUrl, 'User-Agent': UA } });
        }
        if (!streams.length) pluginError(hg, 'UNSUPPORTED', '此影片没有可用的 MP4 清晰度');
        const prefer = hg.settings && hg.settings.get && hg.settings.get('quality');
        if (prefer === 'low') streams.reverse();
        return { streams, expiresAt: Date.now() + 3600000 };
      },
      matchUrl({ url }) {
        try {
          const parsed = new URL(url);
          if (!/(^|\.)xvideos\.com$/i.test(parsed.hostname)) return null;
          const work = parsed.pathname.replace(/^\/+/, '');
          return ID.test(work) ? { mediaId: work } : null;
        } catch { return null; }
      }
    }
  };
}
