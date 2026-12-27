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
  updateUrl: 'https://raw.githubusercontent.com/davncl-star/hghub-hongguo-plugins/main/dist/heguo.js',
  id: 'zhenguojian.heguo',
  name: '河果',
  version: '0.6.22',
  protocol: 1,
  kind: 'source',
  description: '河果短劇：Next.js 頁面資料目錄、詳情與分集',
  homepage: 'https://www.kuaikaw.cn/',
  defaultHeaders: { Referer: 'https://www.kuaikaw.cn/' },
  timeouts: { read: 20, detail: 20, playback: 20 }
};

const SITE = 'https://www.kuaikaw.cn';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const CATEGORIES = [
  { id: '462', label: '甜宠' },
  { id: '1102', label: '古装仙侠' },
  { id: '1145', label: '现代言情' },
  { id: '1170', label: '青春' },
  { id: '585', label: '豪门恩怨' },
  { id: '417-464', label: '逆袭' },
  { id: '439-465', label: '重生' },
  { id: '1159', label: '系统' },
  { id: '1147', label: '总裁' },
  { id: '943', label: '职场商战' }
];
// 以下三項是上游公開站點內建的搜尋常數（ path / pname / sourceType ），不是使用者憑據。
const SEARCH_PATH = '/seo/video/6007';
const SEARCH_PNAME = 'www.kuaikaw.cn';
const SEARCH_SOURCE_TYPE = 1;

function object(value) { return value && typeof value === 'object' && !Array.isArray(value) ? value : {}; }
function list(value) { return Array.isArray(value) ? value : []; }
function text(value) { return value == null ? '' : String(value).trim(); }
function firstText(...values) { for (const value of values) { const out = text(value); if (out) return out; } return ''; }
function integer(value) { const n = Number(value); return Number.isSafeInteger(n) ? n : 0; }
function truncate(value, limit) { const chars = [...text(value)]; return chars.length > limit ? chars.slice(0, limit).join('') : chars.join(''); }
function pluginError(hg, code, message, options) { throw new hg.PluginError(code, message, options); }
function cancelled(hg, ctx) { if (ctx && ctx.signal && ctx.signal.aborted) pluginError(hg, 'CANCELLED', '操作已取消'); }
function findString(node, keys) { for (const key of keys) { const value = text(node[key]); if (value) return value; } return ''; }
function findInt(node, keys) { for (const key of keys) { const n = integer(node[key]); if (n) return n; } return 0; }
function findMap(node, keys) { for (const key of keys) { const value = node[key]; if (object(value) === value) return value; } return null; }
function findList(node, keys) { for (const key of keys) { if (Array.isArray(node[key])) return node[key]; } return null; }
function validSeries(value) { const raw = text(value); return raw.length > 0 && raw.length <= 128 && !/[\s:/\\\x00-\x1f]/.test(raw); }
function absoluteURL(value, base) {
  const raw = text(value);
  if (!raw) return '';
  if (/^https?:\/\//i.test(raw)) return raw;
  if (raw.startsWith('//')) return 'https:' + raw;
  try {
    const parsed = new URL(raw, base || SITE + '/');
    if (/^https?:$/i.test(parsed.protocol)) return parsed.toString();
  } catch {}
  return '';
}
function coverURL(node, keys, base) {
  for (const key of keys) {
    const value = node[key];
    if (typeof value === 'string') { const url = absoluteURL(value, base); if (url) return url; }
    else if (Array.isArray(value)) { for (const entry of value) { const url = coverURL(object(entry), ['url', 'contentUrl', 'thumbnailUrl'], base); if (url) return url; } }
    else if (object(value) === value) { const url = coverURL(value, ['url', 'contentUrl', 'thumbnailUrl'], base); if (url) return url; }
  }
  return '';
}
function mapBook(book, base) {
  const row = object(book);
  const seriesID = findString(row, ['bookId', 'book_id', 'id']);
  if (!validSeries(seriesID)) return null;
  const title = findString(row, ['bookName', 'title', 'name']);
  if (!title) return null;
  const total = findInt(row, ['totalChapterNum', 'totalChapter', 'total']);
  const status = findString(row, ['statusDesc']);
  const remark = [status, total > 0 ? total + '集' : ''].filter(Boolean).join(' ');
  const item = {
    id: 'heguo:' + seriesID, title: truncate(title, 256), type: 'series',
    description: findString(row, ['introduction', 'intro', 'description']) || remark
  };
  if (total > 0) item.episodeCount = total;
  if (status) item.tags = [truncate(status, 48)];
  const cover = coverURL(row, ['coverWap', 'cover', 'coverUrl'], base);
  if (cover) item.cover = { url: cover, headers: { Referer: SITE + '/' } };
  return item;
}
function nextPageProps(html) {
  const match = /<script[^>]*\bid=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i.exec(text(html));
  if (!match) return null;
  try {
    const doc = JSON.parse(match[1]);
    return object(object(doc).props.pageProps);
  } catch { return null; }
}
function booksFromProps(props, base) {
  const items = [], seen = new Set();
  const append = rows => {
    for (const entry of list(rows)) {
      const item = mapBook(entry, base);
      if (item && !seen.has(item.id)) { seen.add(item.id); items.push(item); }
    }
  };
  for (const key of ['bannerList', 'bookList', 'recommendList']) append(findList(props, [key]));
  for (const entry of list(findList(props, ['seoColumnVos']))) append(findList(object(entry), ['bookInfos']));
  return items;
}
function chaptersFromProps(props, seriesID) {
  const chapters = [], seen = new Set();
  const rows = list(findList(props, ['chapterList']));
  for (let i = 0; i < rows.length; i++) {
    const chapter = object(rows[i]);
    const chapterID = findString(chapter, ['chapterId', 'chapter_id', 'id']);
    if (!chapterID) continue;
    const index = findInt(chapter, ['chapterNum', 'sort', 'index']) || i + 1;
    if (seen.has(index)) continue;
    seen.add(index);
    const title = findString(chapter, ['chapterName', 'title']) || ('第' + index + '集');
    const pageURL = SITE + '/episode/' + encodeURIComponent(seriesID) + '/' + encodeURIComponent(chapterID);
    chapters.push({ index, title: truncate(title, 256), pageURL });
  }
  chapters.sort((a, b) => a.index - b.index);
  return chapters;
}
function parseID(id) {
  const parts = text(id).split(':');
  if (parts[0] !== 'heguo') return '';
  return parts.length >= 2 && validSeries(parts[1]) ? parts[1] : '';
}
function parseEpisode(id) {
  const parts = text(id).split(':');
  if (parts.length !== 3 || parts[0] !== 'heguo' || !validSeries(parts[1])) return null;
  const index = integer(parts[2]);
  return index > 0 && /^[0-9]{1,6}$/.test(parts[2]) ? { seriesID: parts[1], index } : null;
}

export default function createPlugin(hg) {
  const episodePages = new Map();
  const detailCache = new Map();

  async function fetchText(url, ctx, options) {
    cancelled(hg, ctx);
    const opts = options || {};
    const response = await hg.http.fetch({
      url, method: opts.method || 'GET',
      headers: {
        'User-Agent': UA, Accept: opts.accept || 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9', Referer: SITE + '/', ...(opts.headers || {})
      },
      body: opts.body, responseType: 'text', signal: ctx.signal,
      timeoutMs: opts.timeoutMs || 20000, maxBytes: opts.maxBytes || 8 * 1024 * 1024, retry: 1,
      ...(opts.method ? {} : { credentials: 'omit', cache: { ttlSec: 300, staleIfErrorSec: 86400 } })
    });
    if (!response.ok) pluginError(hg, 'UPSTREAM_ERROR', '河果暫時不可用', { retryable: response.status >= 500, details: { status: response.status, url } });
    return text(response.data);
  }
  async function fetchJSON(url, ctx, options) {
    const body = await fetchText(url, ctx, options);
    try { return JSON.parse(body); }
    catch { pluginError(hg, 'UPSTREAM_CHANGED', '河果介面沒有回傳合法 JSON'); }
  }
  async function pageProps(url, ctx) {
    const props = nextPageProps(await fetchText(url, ctx));
    if (!props) pluginError(hg, 'UPSTREAM_CHANGED', '河果頁面結構無效');
    return props;
  }
  async function detailData(seriesID, ctx) {
    if (detailCache.has(seriesID)) return detailCache.get(seriesID);
    const props = await pageProps(SITE + '/drama/' + encodeURIComponent(seriesID), ctx);
    const book = findMap(props, ['bookInfoVo']);
    if (!book) pluginError(hg, 'UPSTREAM_CHANGED', '河果詳情沒有劇集資料');
    const chapters = chaptersFromProps(props, seriesID);
    if (!chapters.length) pluginError(hg, 'UPSTREAM_CHANGED', '河果詳情沒有分集');
    const data = { book, chapters };
    detailCache.set(seriesID, data);
    for (const chapter of chapters) episodePages.set('heguo:' + seriesID + ':' + chapter.index, chapter.pageURL);
    return data;
  }
  async function resolveStream(pageURL, ctx) {
    const html = await fetchText(pageURL, ctx, { headers: { Referer: SITE + '/' } });
    const props = nextPageProps(html);
    let address = '';
    if (props) {
      const chapter = findMap(props, ['chapterInfo']);
      const video = findMap(object(chapter), ['chapterVideoVo']);
      address = findString(object(video), ['mp4', 'mp4720p', 'vodMp4Url']);
    }
    if (!address) {
      const fallback = /https?:\/\/[^"'\s<>\\]+\.(?:mp4|m3u8)[^"'\s<>\\]*/i.exec(text(html));
      if (fallback) address = fallback[0].replace(/\\\//g, '/');
    }
    if (!/^https?:\/\//i.test(address)) pluginError(hg, 'UPSTREAM_CHANGED', '河果分集沒有播放位址');
    return { url: address, format: /\.m3u8(?:[?#]|$)/i.test(address) ? 'hls' : 'progressive', headers: { Referer: pageURL, 'User-Agent': UA } };
  }

  return {
    home: {
      async getSections(params, ctx) {
        const props = await pageProps(SITE + '/', ctx);
        const items = booksFromProps(props, SITE + '/');
        if (!items.length) pluginError(hg, 'UPSTREAM_CHANGED', '河果首頁沒有劇集');
        return { items: [{ id: 'recommend', title: '河果推薦', layout: 'row', imageAspect: 'landscape', items }], next: null };
      }
    },
    catalog: {
      getCategories() { return CATEGORIES.map(category => ({ ...category })); },
      async list({ categoryId, cursor }, ctx) {
        const category = CATEGORIES.some(item => item.id === categoryId) ? categoryId : '';
        let state = {};
        if (cursor) { try { state = JSON.parse(cursor); } catch { pluginError(hg, 'INVALID_ARGUMENT', '分頁游標無效'); } }
        const page = integer(state.page) || 1;
        const url = category ? SITE + '/browse/' + encodeURIComponent(category) + '/' + page : SITE + '/';
        const props = await pageProps(url, ctx);
        const items = booksFromProps(props, SITE + '/');
        if (!items.length) pluginError(hg, 'UPSTREAM_CHANGED', '河果目錄沒有劇集');
        const totalPages = findInt(props, ['pages', 'totalPage']);
        const current = findInt(props, ['page']) || page;
        const next = totalPages > current ? JSON.stringify({ page: page + 1, categoryId: category }) : null;
        return { items, next, total: items.length };
      }
    },
    search: {
      async search({ query }, ctx) {
        const keyword = truncate(query, 80);
        if (!keyword) return { items: [], next: null, total: 0 };
        const body = JSON.stringify({ sourceType: SEARCH_SOURCE_TYPE, keyword, index: 1 });
        const data = await fetchJSON(SITE + SEARCH_PATH, ctx, {
          method: 'POST', accept: 'application/json, text/plain, */*',
          headers: { 'Content-Type': 'application/json', pname: SEARCH_PNAME }, body
        });
        const rows = findList(findMap(data, ['data']), ['bookList']);
        const items = [];
        for (const entry of list(rows)) {
          const item = mapBook(entry, SITE + '/');
          if (item && !items.some(existing => existing.id === item.id)) items.push(item);
        }
        return { items, next: null, total: items.length };
      }
    },
    media: {
      async getDetail({ id }, ctx) {
        const seriesID = parseID(id);
        if (!seriesID) pluginError(hg, 'INVALID_ARGUMENT', '河果劇集 ID 無效');
        const { book, chapters } = await detailData(seriesID, ctx);
        const base = SITE + '/';
        const item = mapBook(book, base) || { id: 'heguo:' + seriesID, title: '河果劇集', type: 'series' };
        item.id = 'heguo:' + seriesID;
        const categoryList = list(book.categoryList).map(entry => truncate(firstText(entry, object(entry).name, object(entry).title), 48)).filter(Boolean);
        if (categoryList.length) { item.category = categoryList.join(', '); item.tags = categoryList; }
        const episodes = chapters.map(chapter => ({
          id: 'heguo:' + seriesID + ':' + chapter.index, index: chapter.index,
          title: chapter.title, label: '第' + chapter.index + '集'
        }));
        item.episodeCount = episodes.length;
        return { ...item, playlists: [{ id: 'main', episodes }] };
      },
      async resolvePlayback({ episodeId }, ctx) {
        const parsed = parseEpisode(episodeId);
        if (!parsed) pluginError(hg, 'INVALID_ARGUMENT', '河果分集 ID 無效');
        if (!episodePages.has(episodeId)) await detailData(parsed.seriesID, ctx);
        const pageURL = episodePages.get(episodeId);
        if (!pageURL) pluginError(hg, 'UPSTREAM_CHANGED', '河果找不到該分集的播放頁');
        return { streams: [await resolveStream(pageURL, ctx)], servers: [{ id: 'main', label: '主線路' }] };
      },
      matchUrl({ url }) {
        try {
          const parsed = new URL(url);
          if (parsed.hostname !== 'www.kuaikaw.cn' && parsed.hostname !== 'kuaikaw.cn') return null;
          const match = /^\/(?:drama|episode)\/([^/]+)/i.exec(parsed.pathname);
          const seriesID = match ? decodeURIComponent(match[1]) : '';
          return validSeries(seriesID) ? { mediaId: 'heguo:' + seriesID } : null;
        } catch { return null; }
      }
    }
  };
}
