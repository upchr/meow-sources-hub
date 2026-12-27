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
  updateUrl: 'https://raw.githubusercontent.com/davncl-star/hghub-hongguo-plugins/main/dist/cg51.js',
  id: 'zhenguojian.cg51',
  name: '51吃瓜',
  version: '0.6.22',
  protocol: 1,
  kind: 'source',
  description: '51吃瓜圖文短片來源（測試站源）',
  homepage: 'https://51cg1.com/',
  defaultHeaders: { Referer: 'https://51cg1.com/' },
  timeouts: { read: 20, detail: 20, playback: 20 }
};

const SITE = 'https://51cg1.com';
const UA = 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36';
const CATEGORIES = [
  { id: 'wpcz', label: '今日吃瓜' },
  { id: 'mrdg', label: '吃瓜榜单' },
  { id: 'rdsj', label: '热门大瓜' },
  { id: 'cgxw', label: '吃瓜新闻' },
  { id: 'whmx', label: '明星爆料' },
  { id: 'sjb', label: '竞技吃瓜' }
];
const PAGE_SIZE = 24;
// 51吃瓜封面字节以固定 AES-128-CBC（PKCS7）加密，宿主原生变换后还原为图片。
const COVER_TRANSFORM = { type: 'aes-cbc', key: 'ZjVkOTY1ZGY3NTMzNjI3MA==', iv: 'OTdiNjAzOTRhYmMyZmJlMQ==', padding: 'pkcs7' };
function coverRef(url) { return { url, headers: { Referer: SITE + '/' }, transform: { ...COVER_TRANSFORM } }; }

function object(value) { return value && typeof value === 'object' && !Array.isArray(value) ? value : {}; }
function text(value) { return value == null ? '' : String(value).trim(); }
function firstText(...values) { for (const value of values) { const out = text(value); if (out) return out; } return ''; }
function integer(value) { const n = Number(value); return Number.isSafeInteger(n) && n > 0 ? n : 0; }
function pluginError(hg, code, message, options) { throw new hg.PluginError(code, message, options); }
function cancelled(hg, ctx) { if (ctx.signal.aborted) pluginError(hg, 'CANCELLED', '操作已取消'); }
function truncate(value, limit) { const chars = [...text(value)]; return chars.length > limit ? chars.slice(0, limit).join('') : chars.join(''); }
function decodeEntities(value) {
  return text(value).replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code))).replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16))).replace(/&nbsp;/g, ' ');
}
function stripTags(value) { return decodeEntities(text(value).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ')); }
function absoluteURL(value) {
  const raw = decodeEntities(value);
  if (!raw) return '';
  if (/^https?:\/\//i.test(raw)) return raw;
  if (raw.startsWith('/')) return SITE + raw;
  return '';
}
function numericID(value) { const raw = text(value); return /^[0-9]{1,32}$/.test(raw) && integer(raw) > 0; }
// rel=next 可能是絕對或相對網址；站方分頁格式會變（/category/x/2/ 舊寫法 /page/2/ 已 410），一律以抓到的為準。
function resolveURL(value, base) {
  const raw = decodeEntities(value);
  if (!raw) return '';
  try { return new URL(raw, base).href; } catch { return ''; }
}
function regexExec(pattern, input) { const match = pattern.exec(input); return match ? match.slice(1) : null; }
function coverURL(block) {
  return absoluteURL(firstText(
    regexExec(/<div class="post-card"[^>]*>[\s\S]*?[xz]-bg-loader-url="([^"]+)"/i, block)?.[0],
    regexExec(/[xz]-bg-loader-url="([^"]+)"/i, block)?.[0]
  ));
}

// 榜單／合集貼文的正文以按鈕連到各篇貼文；這些貼文就是可分集播放的集數。
function innerPostLinks(html, selfID) {
  const out = [], seen = new Set();
  for (const match of html.matchAll(/<a\b([^>]*)href="([^"]*\/archives\/([0-9]+)\/)"([^>]*)>([\s\S]*?)<\/a>/gi)) {
    if (!/class="[^"]*btn-primary/i.test(match[1] + match[4])) continue;
    const postID = match[3];
    if (!numericID(postID) || postID === selfID || seen.has(postID)) continue;
    seen.add(postID);
    const title = stripTags(match[5]).replace(/^[👉\s]+/, "").replace(/[｜|]?\s*点击查看详情[\s\S]*$/, "").trim();
    out.push({ id: postID, title });
  }
  return out;
}

function mapCard(block) {
  if (/<article[^>]*class="[^"]*ad-item/i.test(block) || /id="ad-card-/i.test(block)) return null;
  const url = absoluteURL(firstText(regexExec(/itemprop="url mainEntityOfPage" content="([^"]+)"/i, block)?.[0], regexExec(/<a href="([^"]+)"/i, block)?.[0]));
  const match = /\/archives\/([0-9]+)\//.exec(url);
  if (!match || !numericID(match[1])) return null;
  const title = stripTags(regexExec(/<h2 class="post-card-title"[^>]*>([\s\S]*?)<\/h2>/i, block)?.[0]);
  if (!title) return null;
  const item = {
    id: 'cg51:' + match[1], title: truncate(title, 256), type: 'article',
    description: '', category: '吃瓜资讯'
  };
  const cover = coverURL(block);
  if (cover) item.cover = coverRef(cover);
  const time = regexExec(/itemprop="dateModified" content="([^"]+)"/i, block);
  if (time?.[0]) { const year = /^(\d{4})/.exec(time[0]); if (year) item.year = integer(year[1]); }
  return item;
}

export default function createPlugin(hg) {
  async function fetchText(url, ctx, timeoutMs = 20000) {
    cancelled(hg, ctx);
    const response = await hg.http.fetch({
      url, headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml', 'Accept-Language': 'zh-CN,zh;q=0.9', Referer: SITE + '/' },
      responseType: 'text', signal: ctx.signal, timeoutMs, maxBytes: 8 * 1024 * 1024, retry: 1,
      credentials: 'omit', cache: { ttlSec: 300, staleIfErrorSec: 86400 }
    });
    if (!response.ok) pluginError(hg, 'UPSTREAM_ERROR', '51吃瓜暫時不可用', { retryable: response.status >= 500, details: { status: response.status } });
    return text(response.data);
  }

  function cardsFrom(html) {
    const items = [], seen = new Set();
    const pattern = /<article itemscope itemtype="http:\/\/schema\.org\/BlogPosting"[\s\S]*?<h2 class="post-card-title"[^>]*>[\s\S]*?<\/h2>/gi;
    let match;
    while ((match = pattern.exec(html))) {
      const item = mapCard(match[0]);
      if (item && !seen.has(item.id)) { seen.add(item.id); items.push(item); }
    }
    return items;
  }

  async function listPage(url, ctx) {
    const html = await fetchText(url, ctx);
    const items = cardsFrom(html);
    if (!items.length) pluginError(hg, 'UPSTREAM_CHANGED', '51吃瓜列表格式無效');
    const relNext = regexExec(/<link\s+rel="next"\s+href="([^"]+)"/i, html)?.[0]
      || regexExec(/<link\s+href="([^"]+)"\s+rel="next"/i, html)?.[0]
      || regexExec(/<a\b[^>]*rel="next"[^>]*href="([^"]+)"/i, html)?.[0]
      || regexExec(/<a\b[^>]*href="([^"]+)"[^>]*rel="next"/i, html)?.[0] || '';
    return { items, hasMore: !!relNext, nextUrl: resolveURL(relNext, url) };
  }

  async function resolveStream(id, ctx) {
    const html = await fetchText(SITE + '/archives/' + id + '/', ctx);
    const configMatch = /data-config=(['"])([\s\S]*?)\1/i.exec(html);
    let url = '';
    if (configMatch) {
      try {
        const config = JSON.parse(configMatch[2]);
        url = absoluteURL(firstText(object(config.video).url, object(config.video_h264).url, object(config.video_h265).url));
      } catch {}
    }
    if (!/^https?:\/\//i.test(url)) {
      const fallback = /"video"\s*:\s*\{[\s\S]*?"url"\s*:\s*"([^"]+)"/i.exec(html);
      url = absoluteURL(fallback?.[1]);
    }
    if (!/^https?:\/\//i.test(url)) pluginError(hg, 'UPSTREAM_CHANGED', '51吃瓜詳情沒有影片播放源');
    return { url, format: /\.m3u8(?:[?#]|$)/i.test(url) ? 'hls' : 'progressive', headers: { Referer: SITE + '/', 'User-Agent': UA } };
  }

  async function detail(id, ctx) {
    const html = await fetchText(SITE + '/archives/' + id + '/', ctx);
    const title = stripTags(regexExec(/<h1 class="post-title[^"]*"[^>]*>([\s\S]*?)<\/h1>/i, html)?.[0]);
    if (!title) pluginError(hg, 'UPSTREAM_CHANGED', '51吃瓜詳情沒有標題');
    let ownStream = null;
    try { ownStream = await resolveStream(id, ctx); }
    catch (error) { if (error && error.code === 'CANCELLED') throw error; }
    const episodes = [];
    if (ownStream) {
      episodes.push({ id: 'cg51:' + id + ':1', index: 1, title: title, label: '第1集' });
    } else {
      for (const post of innerPostLinks(html, id)) {
        const index = episodes.length + 1;
        episodes.push({ id: 'cg51:' + id + ':' + index + ':' + post.id, index, title: truncate(post.title || ('第' + index + '集'), 256), label: '第' + index + '集' });
      }
    }
    if (!episodes.length) pluginError(hg, 'UPSTREAM_CHANGED', '51吃瓜詳情沒有影片播放源');
    const description = stripTags(regexExec(/<div class="post-content"[^>]*itemprop="articleBody">([\s\S]*?)<\/div>/i, html)?.[0]).slice(0, 4000);
    const item = {
      id: 'cg51:' + id, title: truncate(title, 256), type: 'article',
      description, category: '吃瓜资讯', year: 0
    };
    const year = /^(\d{4})/.exec(regexExec(/itemprop="datePublished" content="([^"]+)"/i, html)?.[0] || '');
    if (year) item.year = integer(year[1]);
    const image = regexExec(/<meta[^>]*itemprop="image"[^>]*content="([^"]+)"/i, html) || regexExec(/<meta[^>]*content="([^"]+)"[^>]*itemprop="image"/i, html) || regexExec(/<div class="blog-background"[^>]*[xz]-bg-loader-url="([^"]+)"/i, html);
    if (image?.[0]) { const cover = absoluteURL(image[0]); if (cover) item.cover = coverRef(cover); }
    return { ...item, playlists: [{ id: 'main', episodes }] };
  }

  function parseId(id) {
    const parts = text(id).split(':');
    const raw = parts[0] === 'cg51' ? parts[1] : parts[0];
    return numericID(raw) ? raw : '';
  }

  return {
    home: {
      async getSections(params, ctx) {
        const sections = [];
        for (const category of CATEGORIES.slice(0, 3)) {
          const result = await listPage(SITE + '/category/' + category.id + '/', ctx);
          sections.push({ id: category.id, title: category.label, layout: 'row', imageAspect: 'landscape', items: result.items });
        }
        return { items: sections, next: null };
      }
    },
    catalog: {
      getCategories() { return CATEGORIES.map(category => ({ ...category })); },
      async list({ categoryId, cursor }, ctx) {
        const category = CATEGORIES.find(item => item.id === categoryId) || CATEGORIES[0];
        let state = {};
        if (cursor) { try { state = JSON.parse(cursor); } catch { pluginError(hg, 'INVALID_ARGUMENT', '分頁游標無效'); } }
        // 游標直接存上一頁 rel=next 的真實網址；站方把分頁從 /page/2/ 改成 /2/ 後，舊式游標一律回到首頁重來。
        const stored = text(state.next);
        const url = text(state.categoryId) === category.id && /^https?:\/\//.test(stored)
          ? stored
          : SITE + '/category/' + category.id + '/';
        const result = await listPage(url, ctx);
        const next = result.hasMore && result.nextUrl ? JSON.stringify({ categoryId: category.id, next: result.nextUrl }) : null;
        return { items: result.items, next, total: result.items.length };
      }
    },
    search: {
      async search({ query }, ctx) {
        const keyword = truncate(query, 80);
        if (!keyword) return { items: [], next: null };
        const html = await fetchText(SITE + '/?s=' + encodeURIComponent(keyword), ctx);
        const items = cardsFrom(html);
        return { items, next: null, total: items.length };
      }
    },
    media: {
      async getDetail({ id }, ctx) {
        const seriesID = parseId(id);
        if (!seriesID) pluginError(hg, 'INVALID_ARGUMENT', '51吃瓜 ID 無效');
        return detail(seriesID, ctx);
      },
      async resolvePlayback({ episodeId }, ctx) {
        const parts = text(episodeId).split(':');
        const seriesID = parseId(episodeId);
        if (!seriesID) pluginError(hg, 'INVALID_ARGUMENT', '51吃瓜 ID 無效');
        const postID = parts.length > 3 && numericID(parts[3]) ? parts[3] : seriesID;
        const stream = await resolveStream(postID, ctx);
        return { streams: [stream], servers: [{ id: 'main', label: '主線路' }] };
      },
      matchUrl({ url }) {
        try {
          const parsed = new URL(url);
          if (parsed.hostname !== '51cg1.com' && parsed.hostname !== 'www.51cg1.com') return null;
          const match = /^\/archives\/([0-9]+)\//.exec(parsed.pathname);
          return match && numericID(match[1]) ? { mediaId: 'cg51:' + match[1] } : null;
        } catch { return null; }
      }
    }
  };
}