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
  updateUrl: 'https://raw.githubusercontent.com/davncl-star/hghub-hongguo-plugins/main/dist/guipian.js',
  id: 'zhenguojian.guipian',
  name: '鬼片網',
  version: '0.6.22',
  protocol: 1,
  kind: 'source',
  description: '鬼片網：恐怖片、国产剧、动漫，多线路分集与播放解析',
  homepage: 'https://guipianwu.com/',
  defaultHeaders: { Referer: 'https://guipianwu.com/' },
  timeouts: { read: 20, playback: 20 }
};

const SITE = 'https://guipianwu.com';
const UA = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36';
const PAGE_SIZE = 24;
const CATEGORIES = [
  { id: '3', label: '恐怖片' },
  { id: '6', label: '大陆鬼片' },
  { id: '7', label: '日韩鬼片' },
  { id: '8', label: '林正英鬼片' },
  { id: '9', label: '港台鬼片' },
  { id: '10', label: '泰国鬼片' },
  { id: '11', label: '欧美鬼片' },
  { id: '31', label: '剧情片' },
  { id: '12', label: '国产剧' },
  { id: '13', label: '美剧' },
  { id: '14', label: '韩剧' },
  { id: '15', label: '日剧' },
  { id: '16', label: '泰剧' },
  { id: '17', label: '港台剧' },
  { id: '18', label: '其他剧' },
  { id: '23', label: '日韩动漫' },
  { id: '24', label: '国产动漫' },
  { id: '25', label: '欧美动漫' },
  { id: '26', label: '港台动漫' }
];
const MOVIE_CATEGORIES = new Set(['3', '6', '7', '8', '9', '10', '11', '31']);

function object(value) { return value && typeof value === 'object' && !Array.isArray(value) ? value : {}; }
function text(value) { return value == null ? '' : String(value).trim(); }
function firstText(...values) { for (const value of values) { const out = text(value); if (out) return out; } return ''; }
function integer(value) { const n = Number(value); return Number.isSafeInteger(n) && n > 0 ? n : 0; }
function pluginError(hg, code, message, options) { throw new hg.PluginError(code, message, options); }
function cancelled(hg, ctx) { if (ctx && ctx.signal && ctx.signal.aborted) pluginError(hg, 'CANCELLED', '操作已取消'); }
function truncate(value, limit) { const chars = [...text(value)]; return chars.length > limit ? chars.slice(0, limit).join('') : chars.join(''); }
function decodeEntities(value) {
  return text(value)
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, code) => { try { return String.fromCodePoint(Number(code)); } catch { return ''; } })
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => { try { return String.fromCodePoint(parseInt(code, 16)); } catch { return ''; } })
    .replace(/&nbsp;/g, ' ').replace(/\u3000/g, ' ');
}
function stripTags(value) { return decodeEntities(text(value).replace(/<[^>]*>/g, ' ')); }
function clean(value) { return stripTags(value).replace(/\s+/g, ' ').trim(); }
function absoluteURL(value) {
  const raw = decodeEntities(value);
  if (!raw) return '';
  if (raw.startsWith('//')) return 'https:' + raw;
  if (/^https?:\/\//i.test(raw)) return raw;
  if (raw.startsWith('/')) return SITE + raw;
  return '';
}
function numericID(value) { const raw = text(value); return /^[0-9]{1,12}$/.test(raw) && integer(raw) > 0; }
function regexExec(pattern, input) { const match = pattern.exec(input); return match ? match.slice(1) : null; }
function coverRef(url) { return { url, headers: { Referer: SITE + '/' } }; }
function typeOf(categoryId) { return MOVIE_CATEGORIES.has(text(categoryId)) ? 'video' : 'series'; }
function mediaIdOf(sid) { return 'guipian:' + sid; }
function parseId(id) { const parts = text(id).split(':'); const raw = parts[0] === 'guipian' ? parts[1] : parts[0]; return numericID(raw) ? raw : ''; }
function parseEpisodeId(id) {
  const parts = text(id).split(':');
  const raw = parts[0] === 'guipian' ? parts.slice(1) : parts;
  if (raw.length < 2 || !numericID(raw[0])) return null;
  const index = integer(raw[1]);
  return index ? { seriesID: raw[0], index } : null;
}
function validCategory(categoryId) { return !categoryId || CATEGORIES.some(item => item.id === categoryId); }
function extractField(html, pattern) { return clean(regexExec(pattern, html)?.[0] || ''); }
function anchorsText(value) {
  const pattern = /<a[^>]*>([^<]+)<\/a>/gi;
  const names = [];
  let match;
  while ((match = pattern.exec(value))) { const name = clean(match[1]); if (name) names.push(name); }
  return names.join(' ');
}
function actorsFrom(html) {
  const block = regexExec(/主演：([\s\S]*?)<\/span>/i, html)?.[0] || '';
  return block ? (anchorsText(block) || clean(block)) : '';
}

// 播放锚点归一：仅接受本站同源 /play/*.html，避免开放重定向到站外。
function playURL(href) {
  let raw = text(href);
  if (!raw) return '';
  if (!/^https?:\/\//i.test(raw)) raw = SITE + '/' + raw.replace(/^\/+/, '');
  try {
    const parsed = new URL(raw);
    if (parsed.username || parsed.password) return '';
    const host = parsed.hostname.toLowerCase();
    if (host !== 'guipianwu.com' && host !== 'www.guipianwu.com') return '';
    if (!/\.html$/i.test(parsed.pathname) || parsed.pathname.indexOf('/play/') < 0) return '';
    return parsed.href;
  } catch { return ''; }
}

function parseCards(html, categoryId) {
  const container = /<ul class="row video-list video-film-list[^"]*">([\s\S]*?)<\/ul>/i.exec(html);
  const segment = container ? container[1] : html;
  const pattern = /<a class="video-link" href="\/nv\/(\d+)\.html"[^>]*title="([^"]*)"([\s\S]*?)<\/a>/gi;
  const items = [];
  const seen = new Set();
  let match;
  while ((match = pattern.exec(segment))) {
    const sid = match[1];
    if (!numericID(sid) || seen.has(sid)) continue;
    const title = clean(match[2]);
    if (!title) continue;
    seen.add(sid);
    const chunk = match[3];
    const cover = absoluteURL(regexExec(/data-(?:original|background)="([^"]+)"/i, chunk)?.[0] || '');
    const remark = clean(regexExec(/<div class="video-duration">([\s\S]*?)<\/div>/i, chunk)?.[0] || '');
    const item = { id: mediaIdOf(sid), title: truncate(title, 512), type: typeOf(categoryId) };
    if (cover) item.cover = coverRef(cover);
    if (remark) item.description = truncate(remark, 64);
    items.push(item);
    if (items.length > 500) break;
  }
  return items;
}

function pageCount(html, category, page, count) {
  const pattern = new RegExp('/list/' + category + '_(\\d+)\\.html', 'gi');
  let maxPage = page;
  let match;
  while ((match = pattern.exec(html))) {
    const value = integer(match[1]);
    if (value > maxPage && value < 100000) maxPage = value;
  }
  if (maxPage > page) return maxPage;
  return count >= PAGE_SIZE ? page + 1 : page;
}

function normalizeChapters(chapters) {
  chapters.sort((a, b) => a.order - b.order);
  const used = new Set();
  for (let i = 0; i < chapters.length; i += 1) {
    let index = chapters[i].order;
    if (!Number.isSafeInteger(index) || index <= 0 || used.has(index)) {
      index = i + 1;
      while (used.has(index)) index += 1;
    }
    used.add(index);
    chapters[i].index = index;
  }
  return chapters;
}

function pickPlaylist(hg, html) {
  const tabs = [];
  const tabPattern = /<li class="swiper-slide ewave-tab[^"]*" data-target="#(ewave-playlist-\d+)">([\s\S]*?)<\/li>/gi;
  let tab;
  while ((tab = tabPattern.exec(html))) tabs.push({ anchor: tab[1], name: clean(tab[2]) });
  if (!tabs.length) pluginError(hg, 'UPSTREAM_CHANGED', '鬼片網未找到可用播放線路');
  let best = [];
  let bestName = '';
  const seenLine = new Set();
  for (const line of tabs) {
    if (!line.anchor || seenLine.has(line.anchor)) continue;
    seenLine.add(line.anchor);
    const marker = 'id="' + line.anchor + '"';
    const start = html.indexOf(marker);
    if (start < 0) continue;
    let segment = html.slice(start + marker.length);
    let end = segment.indexOf('<div class="playlist-slide');
    if (end < 0) end = segment.indexOf('</section>');
    if (end >= 0) segment = segment.slice(0, end);
    const chapters = [];
    const seenPath = new Set();
    const epPattern = /<li><a title='([^']*)' href='([^']+)'/gi;
    let ep;
    let position = 0;
    while ((ep = epPattern.exec(segment))) {
      let title = clean(ep[1]);
      const url = playURL(ep[2]);
      if (!url || seenPath.has(url)) continue;
      seenPath.add(url);
      position += 1;
      let order = position;
      const lead = /(\d+)/.exec(title);
      if (lead) { const parsed = integer(lead[1]); if (parsed > 0 && parsed <= 100000) order = parsed; }
      if (!title) title = '第 ' + order + ' 集';
      chapters.push({ title: truncate(title, 128), order, url });
    }
    if (chapters.length > best.length) { best = chapters; bestName = line.name; }
  }
  if (!best.length) pluginError(hg, 'UPSTREAM_CHANGED', '鬼片網線路暫無可播放分集');
  return { name: bestName, chapters: normalizeChapters(best) };
}

function parseDetail(hg, html, seriesID) {
  let title = extractField(html, /<h1 class="media-title[^"]*"[^>]*>([\s\S]*?)<\/h1>/i);
  if (!title) {
    const raw = extractField(html, /<title>([\s\S]*?)<\/title>/i);
    if (raw.includes('提示信息') || raw.includes('影片不存在')) pluginError(hg, 'UPSTREAM_CHANGED', '鬼片網影片不存在');
    const match = /《([^》]*)》/.exec(raw);
    title = match ? clean(match[1]) : raw;
  }
  if (!title) pluginError(hg, 'UPSTREAM_CHANGED', '鬼片網詳情缺少影片名稱');
  const item = { id: mediaIdOf(seriesID), title: truncate(title, 512), type: 'series', category: '影视' };
  const cover = firstText(
    regexExec(/<div class="detail-img"><img[^>]+src="([^"]+)"/i, html)?.[0] || '',
    regexExec(/<div class="detail-cover[^"]*"[^>]*data-original="([^"]+)"/i, html)?.[0] || ''
  );
  const absolute = absoluteURL(cover);
  if (absolute) item.cover = coverRef(absolute);
  const description = extractField(html, /简介：([\s\S]*?)<\/li>/i);
  if (description) item.description = truncate(description, 12000);
  const tags = [];
  const seen = new Set();
  const addTag = value => { const tag = truncate(value, 48); if (tag && !seen.has(tag) && tags.length < 16) { seen.add(tag); tags.push(tag); } };
  const year = extractField(html, /年份：<span>([\s\S]*?)<\/span>/i);
  const area = extractField(html, /地区：<span><a[^>]*>([\s\S]*?)<\/a>/i);
  const director = extractField(html, /导演：([\s\S]*?)<\/span>/i);
  const actors = actorsFrom(html);
  if (year) addTag(year + '年');
  if (area) addTag(area);
  if (director) addTag('导演 ' + truncate(director, 32));
  if (actors) addTag('主演 ' + truncate(actors, 48));
  if (tags.length) item.tags = tags;
  return item;
}

function rssItems(html, query) {
  const needle = query.toLowerCase();
  const items = [];
  const seen = new Set();
  const itemPattern = /<item>([\s\S]*?)<\/item>/gi;
  let entry;
  while ((entry = itemPattern.exec(html))) {
    const segment = entry[1];
    const titleRaw = regexExec(/<title>\s*(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?\s*<\/title>/i, segment)?.[0] || '';
    const idRaw = regexExec(/\/nv\/(\d+)\.html/i, segment)?.[0] || '';
    const title = clean(titleRaw);
    if (!title || !numericID(idRaw) || seen.has(idRaw)) continue;
    if (title.toLowerCase().indexOf(needle) < 0) continue;
    seen.add(idRaw);
    items.push({ id: mediaIdOf(idRaw), title: truncate(title, 512), type: 'series', category: '影视' });
  }
  return items;
}

export default function createPlugin(hg) {
  async function fetchText(url, ctx, timeoutMs = 20000) {
    cancelled(hg, ctx);
    const response = await hg.http.fetch({
      url,
      headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'Accept-Language': 'zh-CN,zh;q=0.9', Referer: SITE + '/' },
      responseType: 'text', signal: ctx && ctx.signal, timeoutMs, maxBytes: 8 * 1024 * 1024, retry: 1,
      credentials: 'omit', cache: { ttlSec: 300, staleIfErrorSec: 86400 }
    });
    if (!response.ok) pluginError(hg, 'UPSTREAM_ERROR', '鬼片網暫時不可用', { retryable: response.status >= 500, details: { status: response.status } });
    return text(response.data);
  }

  async function catalogPage(page, category, ctx) {
    if (!Number.isSafeInteger(page) || page < 1 || page > 100000) pluginError(hg, 'INVALID_ARGUMENT', '鬼片網頁碼無效');
    const path = page > 1 ? '/list/' + category + '_' + page + '.html' : '/list/' + category + '.html';
    const html = await fetchText(SITE + path, ctx);
    const items = parseCards(html, category);
    if (!items.length) return { items, hasMore: false };
    return { items, hasMore: page < pageCount(html, category, page, items.length) };
  }

  async function detail(seriesID, ctx) {
    const html = await fetchText(SITE + '/nv/' + seriesID + '.html', ctx);
    const item = parseDetail(hg, html, seriesID);
    const chapters = pickPlaylist(hg, html).chapters;
    const episodes = chapters.map(chapter => ({
      id: mediaIdOf(seriesID) + ':' + chapter.index,
      index: chapter.index,
      title: chapter.title,
      label: '第' + chapter.index + '集'
    }));
    item.episodeCount = episodes.length;
    return { ...item, playlists: [{ id: 'main', episodes }] };
  }

  async function playback(seriesID, index, ctx) {
    const html = await fetchText(SITE + '/nv/' + seriesID + '.html', ctx);
    const chapters = pickPlaylist(hg, html).chapters;
    const chapter = chapters.find(item => item.index === index) || chapters[index - 1];
    if (!chapter) pluginError(hg, 'UPSTREAM_CHANGED', '鬼片網未找到對應分集');
    const body = await fetchText(chapter.url, ctx);
    let address = firstText(regexExec(/var\s+now\s*=\s*["']([^"']+)["']/i, body)?.[0] || '');
    if (!address) address = (/https?:\/\/[^"'\s<>\\]+\.(?:m3u8|mp4)(?:\?[^"'\s<>\\]*)?/i.exec(body) || [''])[0];
    address = text(address);
    if (address.startsWith('//')) address = 'https:' + address;
    if (!/^https?:\/\//i.test(address)) pluginError(hg, 'UPSTREAM_CHANGED', '鬼片網該集暫無可用播放位址');
    const format = /\.m3u8(?:$|[?#])/i.test(address) ? 'hls' : 'progressive';
    return { streams: [{ url: address, format, headers: { Referer: SITE + '/', 'User-Agent': UA } }], servers: [{ id: 'main', label: '主線路' }] };
  }

  return {
    home: {
      async getSections(params, ctx) {
        const sections = [];
        for (const category of CATEGORIES.slice(0, 3)) {
          const result = await catalogPage(1, category.id, ctx);
          sections.push({ id: category.id, title: category.label, layout: 'row', imageAspect: 'landscape', items: result.items });
        }
        return { items: sections, next: null };
      }
    },
    catalog: {
      getCategories() { return CATEGORIES.map(category => ({ ...category })); },
      async list(params, ctx) {
        const { categoryId, cursor } = params || {};
        const category = CATEGORIES.find(item => item.id === categoryId) || CATEGORIES[0];
        if (!validCategory(category.id)) pluginError(hg, 'INVALID_ARGUMENT', '未知鬼片網分類');
        let state = {};
        if (cursor) { try { state = JSON.parse(cursor); } catch { pluginError(hg, 'INVALID_ARGUMENT', '分頁游標無效'); } }
        const page = integer(state.page) || 1;
        const result = await catalogPage(page, category.id, ctx);
        return { items: result.items, next: result.hasMore ? JSON.stringify({ page: page + 1, categoryId: category.id }) : null, total: result.items.length };
      }
    },
    search: {
      async search(params, ctx) {
        const keyword = truncate(params && params.query, 256);
        if (!keyword) return { items: [], next: null, total: 0 };
        const html = await fetchText(SITE + '/xml/rss.xml', ctx);
        const all = rssItems(html, keyword);
        const items = all.slice(0, PAGE_SIZE);
        return { items, next: null, total: items.length };
      }
    },
    media: {
      async getDetail(params, ctx) {
        const seriesID = parseId(params && params.id);
        if (!seriesID) pluginError(hg, 'INVALID_ARGUMENT', '鬼片網 ID 無效');
        return detail(seriesID, ctx);
      },
      async resolvePlayback(params, ctx) {
        const parsed = parseEpisodeId(params && params.episodeId);
        if (!parsed) pluginError(hg, 'INVALID_ARGUMENT', '鬼片網分集 ID 無效');
        return playback(parsed.seriesID, parsed.index, ctx);
      },
      matchUrl(params) {
        try {
          const parsed = new URL(text(params && params.url));
          const host = parsed.hostname.toLowerCase();
          if (host !== 'guipianwu.com' && host !== 'www.guipianwu.com') return null;
          const match = /^\/nv\/(\d+)\.html$/i.exec(parsed.pathname);
          return match && numericID(match[1]) ? { mediaId: mediaIdOf(match[1]) } : null;
        } catch { return null; }
      }
    }
  };
}
