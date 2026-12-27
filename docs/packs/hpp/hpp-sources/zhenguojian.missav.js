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
  updateUrl: 'https://raw.githubusercontent.com/davncl-star/hghub-hongguo-plugins/main/dist/missav.js',
  id: 'zhenguojian.missav',
  name: 'MissAV',
  version: '0.6.22',
  protocol: 1,
  kind: 'source',
  description: 'MissAV 站源移植',
  homepage: 'https://missav.live/',
  defaultHeaders: { Referer: 'https://missav.live/' },
  timeouts: { read: 20, detail: 20, playback: 20 }
};

const SITES = ['https://missav.fans', 'https://missav.media', 'https://missav.live', 'https://missav.ai', 'https://missav.ws'];
const HOSTS = new Set(SITES.map(site => new URL(site).hostname).concat('www.missav.live'));
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Safari/537.36';
const SLUG = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const GENRE_SLUG = /^[A-Za-z0-9%][A-Za-z0-9._~%-]{0,127}$/;

function object(value) { return value && typeof value === 'object' && !Array.isArray(value) ? value : {}; }
function text(value) { return value == null ? '' : String(value).trim(); }
function firstText(...values) { for (const value of values) { const out = text(value); if (out) return out; } return ''; }
function truncate(value, limit) { const chars = [...text(value)]; return chars.length > limit ? chars.slice(0, limit).join('') : chars.join(''); }
function pluginError(hg, code, message, options) { throw new hg.PluginError(code, message, options); }
function cancelled(hg, ctx) { if (ctx && ctx.signal && ctx.signal.aborted) pluginError(hg, 'CANCELLED', '操作已取消'); }
function unescapeHTML(value) {
  return text(value).replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ').replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code) || 0));
}
function stripTags(value) { return unescapeHTML(text(value).replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim(); }
function genrePath(value) {
  const raw = text(value);
  if (!raw) return '';
  let decoded = raw;
  try { decoded = decodeURIComponent(raw); } catch { decoded = raw; }
  return encodeURIComponent(decoded);
}
function absoluteURL(value, site = SITES[0]) {
  const raw = unescapeHTML(value);
  if (!raw) return '';
  if (/^https?:\/\//i.test(raw)) return raw;
  if (raw.startsWith('//')) return 'https:' + raw;
  return site + '/' + raw.replace(/^\.\//, '').replace(/^\//, '');
}
function cover(candidate, site = SITES[0]) { const url = stableImageRef(absoluteURL(candidate, site)); return url ? { url, headers: { Referer: site + '/' } } : undefined; }
function mediaID(slug) { return 'missav:' + text(slug); }
function parseMediaID(id) { const parts = text(id).split(':'); return parts[0] === 'missav' && SLUG.test(parts[1]) ? { slug: parts[1] } : null; }
function episodeID(slug) { return mediaID(slug) + ':1'; }
function metaContent(html, property) {
  const re = new RegExp('<meta[^>]+(?:property|name)=["\']' + property + '["\'][^>]+content=["\']([^"\']*)["\']', 'i');
  return unescapeHTML(re.exec(html)?.[1] || '');
}

function parseCards(html, site = SITES[0]) {
  const out = [], seen = new Set();
  const re = /<div[^>]*class=["'][^"']*\bthumbnail\b[^"']*\bgroup\b[^"']*["'][^>]*>([\s\S]{0,2200}?)(?=<div[^>]*class=["'][^"']*\bthumbnail\b|\s*$)/gi;
  let match;
  while ((match = re.exec(html))) {
    const block = match[1];
    const href = /<a[^>]+href=["']([^"']+)["']/i.exec(block)?.[1] || '';
    const slugMatch = /(?:^|\/)(?:dm\d+\/)?cn\/([a-z0-9][a-z0-9._-]{0,127})(?:\/|["'?#]|$)/i.exec(href);
    const slug = slugMatch?.[1];
    if (!slug || !SLUG.test(slug) || seen.has(slug)) continue;
    const title = stripTags(/class=["'][^"']*my-2[^"']*["'][^>]*>([\s\S]{1,400}?)<\/a>/i.exec(block)?.[1]
      || /<h\d[^>]*>([\s\S]{1,400}?)<\/h\d>/i.exec(block)?.[1] || '');
    if (!title) continue;
    const image = /<img[^>]*>/i.exec(block)?.[0] || '';
    const imageURL = firstText(/\bdata-src=["']([^"']+)["']/i.exec(image)?.[1], /\bsrc=["']([^"']+)["']/i.exec(image)?.[1]);
    const badge = stripTags(/<span[^>]*class=["'][^"']*absolute[^"']*["'][^>]*>([\s\S]{1,120}?)<\/span>/i.exec(block)?.[1]);
    seen.add(slug);
    const item = { id: mediaID(slug), title: truncate(title, 256), type: 'video', category: '视频', description: '', cover: cover(imageURL, site) };
    if (badge) item.label = truncate(badge, 80);
    out.push(item);
  }
  return out;
}

// 使用者要求取消「獨家」分類：slug 是 URL-encoded 的站內分類名。
function excludedGenre(slug, label) {
  if (/^(獨家|独家)$/.test(text(label))) return true;
  let decoded = text(slug);
  try { decoded = decodeURIComponent(decoded); } catch { decoded = text(slug); }
  return /^(獨家|独家)$/.test(decoded);
}
function parseCategories(html) {
  const out = [], seen = new Set();
  for (const match of html.matchAll(/href=["'](?:https?:\/\/[^"'\s]*?\/)?\/?(?:dm\d+\/)?cn\/genres\/([^"'\/?#]+)\/?["'][^>]*>([\s\S]{1,160}?)<\/a>/gi)) {
    const slug = match[1];
    const label = stripTags(match[2]);
    if (!GENRE_SLUG.test(slug) || seen.has(slug) || !label || /^\d+\s*条影片$/.test(label) || excludedGenre(slug, label)) continue;
    seen.add(slug);
    out.push({ id: slug, label: truncate(label, 60) });
  }
  return out;
}

function lastPage(html) {
  let max = 1;
  for (const match of html.matchAll(/[?&]page=(\d+)/g)) {
    const page = Number(match[1]);
    if (page > max && page < 100000) max = page;
  }
  return max;
}

function unpack(js) {
  const match = /(?:eval\()?function\(p,a,c,k,e,d\)\{[\s\S]*?\}\s*\(\s*'([\s\S]*?)'\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*'([^']*)'\.split\('\|'\)\s*(?:,[^)]*)?\)/i.exec(js);
  if (!match) return '';
  const payload = match[1], radix = Number(match[2]) || 36, count = Number(match[3]) || 0;
  const words = match[4].split('|');
  let body = payload;
  for (let index = count - 1; index >= 0; index--) {
    if (!words[index]) continue;
    const symbol = index.toString(radix);
    body = body.replace(new RegExp('\\b' + symbol + '\\b', 'g'), words[index]);
  }
  return body;
}

/* 播放域名會換（surrit.com → mrstcdn.store 等），只認 m3u8 路徑本身。 */
function mediaURLIn(source) {
  const text = source.replace(/\\\//g, '/');
  const found = [];
  for (const match of text.matchAll(/https?:\/\/[^'"\s<>\\)]+?\.m3u8/gi)) found.push(match[0]);
  if (!found.length) return '';
  return found.find(url => /\/playlist\.m3u8$/i.test(url)) || found.find(url => /\/index\.m3u8$/i.test(url)) || found[0];
}
function extractMediaURL(html) {
  const direct = mediaURLIn(html);
  if (direct) return direct;
  // 直接從 packed 函式起點取一段視窗交給 unpack，避免外層正則在函式內的第一個 ')' 就被截斷。
  for (const match of html.matchAll(/(?:eval\()?function\(p,a,c,k,e,d\)\{/gi)) {
    const url = mediaURLIn(unpack(html.slice(match.index, match.index + 20000)));
    if (url) return url;
  }
  return '';
}

async function fetchText(hg, url, ctx, site = SITES[0]) {
  cancelled(hg, ctx);
  const response = await hg.http.fetch({
    url, headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml,*/*', Referer: site + '/' },
    responseType: 'text', signal: ctx && ctx.signal, timeoutMs: 20000, maxBytes: 8 * 1024 * 1024, retry: 1,
    credentials: 'omit', cache: { ttlSec: 300, staleIfErrorSec: 86400 }
    });
  if (!response.ok) pluginError(hg, 'UPSTREAM_ERROR', 'MissAV 请求失败', { details: { status: response.status } });
  return text(response.data);
}

async function detailPage(hg, slug, ctx, fetchPage) {
  if (!SLUG.test(slug)) pluginError(hg, 'INVALID_ARGUMENT', 'MissAV ID 无效');
  const { html, site } = await fetchPage('/cn/' + slug, ctx);
  const pageURL = site + '/cn/' + slug;
  const title = firstText(metaContent(html, 'og:title'), stripTags(/<h1[^>]*>([\s\S]{1,400}?)<\/h1>/i.exec(html)?.[1]));
  if (!title) pluginError(hg, 'UPSTREAM_CHANGED', 'MissAV 详情缺少标题');
  const tags = [...html.matchAll(/href=["'](?:https?:\/\/[^"'\s]*?\/)?\/?(?:dm\d+\/)?cn\/genres\/[^"'\/?#]+\/?["'][^>]*>([\s\S]{1,160}?)<\/a>/gi)].map(match => stripTags(match[1])).filter(label => label && !/^\d+\s*条影片$/.test(label));
  const item = {
    id: mediaID(slug), title: truncate(title, 256), type: 'video', category: tags[0] || '视频',
    description: truncate(metaContent(html, 'og:description'), 12000),
    cover: cover(firstText(metaContent(html, 'og:image'), /<video[^>]*data-poster=["']([^"']+)["']/i.exec(html)?.[1]), site)
  };
  const date = metaContent(html, 'og:video:release_date');
  if (date) item.year = Number(/\d{4}/.exec(date)?.[1]) || undefined;
  if (tags.length) item.tags = tags.slice(0, 32).map(tag => truncate(tag, 60));
  return { item, pageURL, html, site };
}

export default function createPlugin(hg) {
  let activeSite = SITES[0];
  async function fetchPage(path, ctx) {
    const offset = Math.max(0, SITES.indexOf(activeSite));
    let lastError = null;
    for (let index = 0; index < SITES.length; index++) {
      const site = SITES[(offset + index) % SITES.length];
      try {
        const html = await fetchText(hg, site + path, ctx, site);
        activeSite = site;
        return { html, site };
      } catch (error) {
        if (error && (error.code === 'CANCELLED' || error.code === 'INVALID_ARGUMENT')) throw error;
        lastError = error;
      }
    }
    pluginError(hg, 'UPSTREAM_ERROR', 'MissAV 请求失败', { details: { status: lastError && lastError.details && lastError.details.status } });
  }
  async function listing(path, ctx) {
    const { html, site } = await fetchPage(path, ctx);
    return { items: parseCards(html, site), hasMore: lastPage(html) > (Number(/[?&]page=(\d+)/.exec(path)?.[1]) || 1) };
  }

  return {
    home: {
      async getSections(params, ctx) {
        const sections = [];
        const fresh = await listing('/cn/new?page=1', ctx);
        if (fresh.items.length) sections.push({ id: 'new', title: '最新', layout: 'row', imageAspect: 'landscape', items: fresh.items });
        const { html } = await fetchPage('/cn/genres', ctx);
        const categories = parseCategories(html).slice(0, 4);
        for (const category of categories) {
          const result = await listing('/cn/genres/' + genrePath(category.id) + '?page=1', ctx);
          if (result.items.length) sections.push({ id: category.id, title: category.label, layout: 'row', imageAspect: 'landscape', items: result.items });
        }
        return { items: sections, next: null };
      }
    },
    catalog: {
      async getCategories(ctx) {
        const { html } = await fetchPage('/cn/genres', ctx);
        return parseCategories(html);
      },
      async list({ categoryId, cursor }, ctx) {
        let state = {};
        if (cursor) { try { state = JSON.parse(cursor); } catch { pluginError(hg, 'INVALID_ARGUMENT', '分頁游標無效'); } }
        const page = Number.isInteger(state.page) && state.page > 0 ? state.page : 1;
        const category = categoryId && GENRE_SLUG.test(categoryId) ? categoryId : '';
        const path = page === 1
          ? '/cn/' + (category ? 'genres/' + genrePath(category) : 'new') + '?page=1'
          : '/cn/' + (category ? 'genres/' + genrePath(category) : 'new') + '?page=' + page;
        const result = await listing(path, ctx);
        return { items: result.items, next: result.hasMore ? JSON.stringify({ page: page + 1, categoryId: category }) : null, total: result.items.length };
      }
    },
    search: {
      async search({ query, cursor }, ctx) {
        const keyword = truncate(query, 80);
        if (!keyword) return { items: [], next: null, total: 0 };
        let state = {};
        if (cursor) { try { state = JSON.parse(cursor); } catch { pluginError(hg, 'INVALID_ARGUMENT', '分頁游標無效'); } }
        const page = Number.isInteger(state.page) && state.page > 0 ? state.page : 1;
        const result = await listing('/cn/search/' + encodeURIComponent(keyword) + '?page=' + page, ctx);
        return { items: result.items, next: result.hasMore ? JSON.stringify({ page: page + 1, keyword }) : null, total: result.items.length };
      }
    },
    media: {
      async getDetail({ id }, ctx) {
        const parsed = parseMediaID(id);
        if (!parsed) pluginError(hg, 'INVALID_ARGUMENT', 'MissAV ID 无效');
        const { item } = await detailPage(hg, parsed.slug, ctx, fetchPage);
        return { ...item, playlists: [{ id: 'main', episodes: [{ id: episodeID(parsed.slug), index: 1, title: '正片' }] }] };
      },
      async resolvePlayback({ episodeId }, ctx) {
        const parsed = parseMediaID(episodeId);
        if (!parsed) pluginError(hg, 'INVALID_ARGUMENT', 'MissAV 分集 ID 无效');
        const { pageURL, html } = await detailPage(hg, parsed.slug, ctx, fetchPage);
        const url = extractMediaURL(html);
        if (!url) pluginError(hg, 'UPSTREAM_CHANGED', 'MissAV 未找到播放地址');
        return { streams: [{ url, format: 'hls', headers: { Referer: pageURL, 'User-Agent': UA } }], servers: [{ id: 'main', label: '默认线路' }] };
      },
      matchUrl({ url }) {
        try {
          const parsed = new URL(url);
          if (!HOSTS.has(parsed.hostname)) return null;
          const match = /^\/(?:dm\d+\/)?cn\/([a-z0-9][a-z0-9._-]{0,127})\/?$/i.exec(parsed.pathname);
          const slug = match?.[1];
          return slug && SLUG.test(slug) && !/^genres$/.test(slug) && !/^(?:new|search)$/.test(slug) ? { mediaId: mediaID(slug) } : null;
        } catch { return null; }
      }
    }
  };
}
