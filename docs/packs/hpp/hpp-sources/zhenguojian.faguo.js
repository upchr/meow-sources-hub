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

// HPP source plugin: 发果 (maccms-type duanju source).
// Base URL / category tokens / path styles are upstream public site constants,
// not user credentials. No user credential, signed URL or API key is stored.
export const meta = {
  category: 'drama',
  updateUrl: 'https://raw.githubusercontent.com/davncl-star/hghub-hongguo-plugins/main/dist/faguo.js',
  id: 'zhenguojian.faguo',
  title: '发果',
  name: '发果',
  version: '0.6.22',
  protocol: 1,
  kind: 'source',
  description: '发果：短劇 maccms 網頁站源',
  homepage: 'https://www.xzyx168.com/',
  defaultHeaders: { Referer: 'https://www.xzyx168.com/' },
  timeouts: { read: 20, detail: 20, playback: 20 }
};

const PROFILE = {
  source: 'faguo',
  name: '发果',
  base: 'https://www.xzyx168.com',
  hosts: ["www.xzyx168.com","xzyx168.com"],
  categories: [{"id":"default","label":"推荐"}],
  defaultCategory: 'default',
  catalogURL(category, page) {
      if (!category || category.indexOf('zmn') < 0) return SITE + '/xzyxvt/' + page + 'zmn.html';
      return SITE + category.split('zmn')[0] + page + 'zmn.html';
    },
  searchURL(keyword) { return SITE + '/xzyxvc/' + encodeURIComponent(keyword) + '-wdyswzqun1num.html'; },
  detailPaths: ["/fastplay/{id}m1.html","/xzyxvd/{id}.html","/detail/{id}.html","/voddetail/{id}.html"]
};
const SITE = PROFILE.base;
// 上游公開頁面使用的通用瀏覽器 UA，不是使用者憑證。
// 2026-12 起該站對桌面 UA 一律回 403（nginx，body 0 byte），只有行動版 UA 會拿到頁面。
const UA = 'Mozilla/5.0 (Linux; Android 13; 22081212C) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
const CARD_CLASSES = ['col-lg-2', 'col-xl-2', 'module-item', 'module-poster-item', 'public-list-box', 'videoBox', 'detail-list-item', 'col-md-6', 'col-6', 'listItem', 'FeaturedList_featuredItem', 'BrowseList_listItem', 'SecondList_secondListItem', 'vodlist__item', 'v_list', 'entry-wrapper', 'TagBookList_tagItem', 'brocade-karst-anemometer'];
const PLAYLIST_CLASSES = ['content__playlist', 'playlink', 'pcDrama_catalogItem', 'catalogItem', 'playlist', 'tab-pane', 'playList'];
const REMARK_CLASSES = ['meta-post-type2', 'imagelabel', 'module-item-note', 'pic-text', 'lastChapter', 'SecondList_totalChapterNum', 'SecondList_bookType'];
const DETAIL_LINK = /(?:voddetail|zywdetail|zywview|xzyxvd|xzyxvt|fastplay|detail|vod|show|drama|movie|tv|p\/66\/d)\//i;
const PLAY_LINK = /(?:^|\/)(?:vod\/)?play\/|\/vodplay\/|\/drama-play|episode_id=/i;

function object(value) { return value && typeof value === 'object' && !Array.isArray(value) ? value : {}; }
function list(value) { return Array.isArray(value) ? value : []; }
function text(value) { return value == null ? '' : String(value).trim(); }
function firstText(...values) { for (const value of values) { const out = text(value); if (out) return out; } return ''; }
function integer(value) { const n = Number(value); return Number.isSafeInteger(n) && n > 0 ? n : 0; }
function pluginError(hg, code, message, options) { throw new hg.PluginError(code, message, options); }
function cancelled(hg, ctx) { if (ctx && ctx.signal && ctx.signal.aborted) pluginError(hg, 'CANCELLED', '操作已取消'); }
function truncate(value, limit) { const chars = [...text(value)]; return chars.length > limit ? chars.slice(0, limit).join('') : chars.join(''); }
function regexExec(pattern, input) { const match = pattern.exec(input); return match ? match.slice(1) : null; }
function numericID(value) { const raw = text(value); return /^[0-9]{1,64}$/.test(raw) && integer(raw) > 0; }

function decodeEntities(value) {
  return text(value)
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)));
}
function stripTags(value) { return decodeEntities(text(value).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ')); }
function attr(tag, name) {
  const match = new RegExp('\\b' + name + '\\s*=\\s*([\\"\'])([\\s\\S]*?)\\1', 'i').exec(tag);
  return match ? decodeEntities(match[2]) : '';
}
function tagText(tag) { return stripTags(tag.replace(/^<[^>]*>/, '').replace(/<\/[^>]*>$/, '')); }
function absoluteURL(value, base) {
  const raw = decodeEntities(value);
  if (!raw || /^(?:javascript|data|#)/i.test(raw)) return '';
  try { return new URL(raw, base || SITE + '/').href; } catch { return ''; }
}
function cleanTitle(raw) {
  let out = stripTags(raw);
  const cut = /^([\s\S]*?)\s+(?:-\s|_ )/.exec(out);
  if (cut) out = cut[1].trim();
  for (const suffix of ['终结版免费播放', '免费播放', '在线观看', '免费观看', '高清完整版', '完整版', '全集', '在线播放', '高清', '免费']) {
    while (out.length > suffix.length && out.endsWith(suffix)) out = out.slice(0, -suffix.length).trim();
  }
  out = out.replace(/^[-_|·—\s]+|[-_|·—\s]+$/g, '');
  return out || stripTags(raw);
}
function episodeNumber(raw, fallback) {
  const match = /(?:第\s*0*(\d+)\s*[集话期])|(?:更新至|共|全)\s*0*(\d+)\s*[集话期]|(?:episode|ep)\s*#?\s*0*(\d+)/i.exec(text(raw));
  if (match) for (const group of match.slice(1)) if (group && integer(group) > 0) return integer(group);
  return integer(raw) || fallback || 1;
}
function sourceIDFromURL(link) {
  const raw = decodeEntities(link);
  let path = raw, queryID = '';
  try {
    const parsed = new URL(raw, SITE + '/');
    path = parsed.pathname;
    queryID = parsed.searchParams.get('id') || '';
  } catch {}
  if (numericID(queryID)) return queryID;
  // 新版詳情/播放連結是 /fastplay/60350823m1.html，數字 id 後面黏著 m1。
  const fastplay = /\/fastplay\/(\d+)(?:m\d+)?\.html/i.exec(path);
  if (fastplay) return fastplay[1];
  const parts = path.replace(/\.html$/i, '').split('/').filter(Boolean);
  for (let index = parts.length - 1; index >= 0; index--) {
    if (numericID(parts[index])) return parts[index];
    const tail = parts[index].split('-').pop();
    if (numericID(tail)) return tail;
  }
  return '';
}
function anchors(html) {
  const out = [];
  const pattern = /<a\b[^>]*href\s*=\s*(["'])([\s\S]*?)\1[^>]*>[\s\S]*?<\/a>/gi;
  let match;
  while ((match = pattern.exec(html))) out.push({ tag: match[0], href: decodeEntities(match[2]), index: match.index });
  return out;
}
function blockAround(html, index) {
  const back = Math.max(0, index - 4000), prefix = html.slice(back, index);
  const opens = [...prefix.matchAll(/<(li|div)\b[^>]*>/gi)];
  const start = opens.length ? back + opens[opens.length - 1].index : Math.max(0, index - 500);
  const after = html.slice(index, index + 4000);
  const close = /<\/(li|div)>/i.exec(after);
  const end = close ? index + close.index + close[0].length : Math.min(html.length, index + 1500);
  return html.slice(start, end);
}
function containerBlocks(html, classes) {
  const escaped = classes.map(name => name.replace(/[.*+?^$()|[\]\\]/g, '\\$&')).join('|');
  const pattern = new RegExp('<(li|div|article)\\b[^>]*class="[^"]*(?:' + escaped + ')[^"]*"[^>]*>[\\s\\S]*?<\\/\\1>', 'gi');
  const out = [];
  let match;
  while ((match = pattern.exec(html))) out.push(match[0]);
  return out;
}
function classText(block, classes) {
  const escaped = classes.map(name => name.replace(/[.*+?^$()|[\]\\]/g, '\\$&')).join('|');
  const pattern = new RegExp('class="[^"]*(?:' + escaped + ')[^"]*"[^>]*>([\\s\\S]*?)<\\/', 'i');
  return stripTags(regexExec(pattern, block)?.[0]);
}
function mapCard(block) {
  const links = anchors(block);
  const target = links.find(row => DETAIL_LINK.test(row.href) && numericID(sourceIDFromURL(row.href)));
  if (!target) return null;
  const seriesID = sourceIDFromURL(target.href);
  const title = cleanTitle(firstText(attr(target.tag, 'title'), attr(target.tag, 'alt'), tagText(target.tag), classText(block, ['vodlist__title', 'module-item-title', 'post-title', 'title'])));
  if (!title) return null;
  const detailURL = absoluteURL(target.href, SITE + '/');
  let cover = '';
  for (const image of block.matchAll(/<img\b[^>]*>/gi)) {
    cover = absoluteURL(firstText(attr(image[0], 'data-original'), attr(image[0], 'data-src'), attr(image[0], 'src')), detailURL);
    if (cover) break;
  }
  if (!cover) cover = absoluteURL(firstText(attr(target.tag, 'data-original'), attr(target.tag, 'data-src')), detailURL);
  const remark = classText(block, REMARK_CLASSES);
  const count = episodeNumber(remark, 0);
  const item = {
    id: PROFILE.source + ':' + seriesID,
    title: truncate(title, 256),
    type: 'series',
    description: '',
    category: '短剧'
  };
  if (count > 0) item.episodeCount = count;
  if (remark) item.tags = [truncate(remark, 48)];
  if (cover) item.cover = { url: cover, headers: { Referer: SITE + '/' } };
  return item;
}
function cardsFrom(html) {
  const blocks = containerBlocks(html, CARD_CLASSES);
  const source = !blocks.length ? anchors(html).filter(row => DETAIL_LINK.test(row.href)).map(row => blockAround(html, row.index)) : blocks;
  const items = [], seen = new Set();
  for (const block of source) {
    const item = mapCard(block);
    if (item && !seen.has(item.id)) { seen.add(item.id); items.push(item); }
  }
  return items;
}
function episodeLinks(html, pageURL) {
  const blocks = containerBlocks(html, PLAYLIST_CLASSES);
  const source = blocks.length ? blocks.flatMap(block => anchors(block)) : anchors(html).filter(row => PLAY_LINK.test(row.href));
  const episodes = [], seen = new Set();
  for (const row of source) {
    if (!PLAY_LINK.test(row.href)) continue;
    const title = cleanTitle(tagText(row.tag));
    if (!title || /APP|下载/i.test(title)) continue;
    const href = absoluteURL(row.href, pageURL);
    if (!href || seen.has(href)) continue;
    seen.add(href);
    episodes.push({ index: episodes.length + 1, number: episodeNumber(title, episodes.length + 1), title: truncate(title, 256), url: href });
  }
  return episodes;
}
function decodeUnicode(value) {
  return text(value).replace(/\\?u([0-9a-fA-F]{4})/g, (_, hex) => {
    const code = parseInt(hex, 16);
    return Number.isFinite(code) ? String.fromCodePoint(code) : hex;
  });
}
function playerURL(body, hg) {
  // 新版播放頁把 m3u8 以 base64 放在 data-umbra-source（不是 player_aaaa）。
  const umbra = /data-umbra-source\s*=\s*(["'])([^"']+)\1/i.exec(body);
  if (umbra) {
    try {
      const decoded = hg && hg.codec ? hg.codec.utf8Decode(hg.codec.base64Decode(umbra[2])) : '';
      if (/^https?:\/\//i.test(decoded)) return decoded;
    } catch {}
  }
  const data = /player_aaaa\s*=\s*(\{[\s\S]*?\})\s*<\/script>/i.exec(body);
  const fields = [
    data && /"url"\s*:\s*"([^"]+)"/i.exec(data[1]),
    /\$\.url\s*=\s*"([^"]+)"/i.exec(body),
    /"url"\s*:\s*"([^"]+\.(?:m3u8|mp4)[^"]*)"/i.exec(body),
    /(https?:\/\/[^\s"'<>]+\.(?:m3u8|mp4)[^\s"'<>]*)/i.exec(body)
  ];
  for (const match of fields) {
    if (match && match[1]) return match[1].replace(/\\\//g, '/');
  }
  return '';
}
function normalizePlaybackURL(raw) {
  let out = text(raw).replace(/\\\//g, '/').replace(/^[,，;；]+|[,，;；]+$/g, '').trim();
  if (!out) return '';
  if (out.includes('p.') || out.includes('c1.')) {
    const parts = out.split('/');
    if (parts.length >= 3) {
      const folder = parts[parts.length - 2], decoded = decodeUnicode(folder);
      if (decoded !== folder) return parts.slice(0, parts.length - 2).join('/') + '/' + encodeURIComponent(decoded) + '/index.m3u8';
    }
  }
  return out;
}

export default function createPlugin(hg) {
  async function fetchText(url, ctx, timeoutMs = 20000) {
    cancelled(hg, ctx);
    const response = await hg.http.fetch({
      url,
      headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml,*/*', 'Accept-Language': 'zh-CN,zh;q=0.9', Referer: SITE + '/' },
      responseType: 'text', signal: ctx ? ctx.signal : undefined, timeoutMs,
      maxBytes: 8 * 1024 * 1024, retry: 1,
      credentials: 'omit', cache: { ttlSec: 300, staleIfErrorSec: 86400 }
    });
    if (!response.ok) pluginError(hg, 'UPSTREAM_ERROR', PROFILE.name + '暫時不可用', { retryable: response.status >= 500, details: { status: response.status } });
    return text(response.data);
  }

  async function catalog(page, category, ctx) {
    const html = await fetchText(PROFILE.catalogURL(category, page), ctx);
    const items = cardsFrom(html);
    if (!items.length) pluginError(hg, 'UPSTREAM_CHANGED', PROFILE.name + '目錄格式無效或為空');
    return items;
  }

  async function loadDetail(seriesID, ctx) {
    let lastError = null;
    for (const path of PROFILE.detailPaths) {
      const url = SITE + path.replace('{id}', seriesID);
      let html;
      try { html = await fetchText(url, ctx); }
      catch (error) {
        if (error && error.code === 'CANCELLED') throw error;
        lastError = error;
        continue;
      }
      const episodes = episodeLinks(html, url);
      // 新版詳情頁是單檔播放器：沒有分集清單，只有一個 data-umbra-source（base64 的 m3u8）。
      const singleVideo = !episodes.length && /data-umbra-source\s*=/i.test(html);
      if (!episodes.length && !singleVideo) { lastError = new Error('未解析到分集列表'); continue; }
      const episodeList = episodes.length ? episodes : [{ index: 1, number: 1, title: '全集', url }];
      const metaTag = regexExec(/<meta\b[^>]*name\s*=\s*["']description["'][^>]*>/i, html)?.[0];
      const title = cleanTitle(firstText(
        regexExec(/<h1\b[^>]*id\s*=\s*["']umbra-video-title["'][^>]*>([\s\S]*?)<\/h1>/i, html)?.[0],
        classText(html, ['module-info-heading', 'detail-title', 'video-info-title', 'page-title']),
        regexExec(/<title\b[^>]*>([\s\S]*?)<\/title>/i, html)?.[0]
      ));
      if (!title) { lastError = new Error('未解析到標題'); continue; }
      const description = truncate(firstText(
        classText(html, ['module-info-introduction-content', 'detail-content', 'video-info-content', 'introduction_introEllipsis']),
        metaTag ? attr(metaTag, 'content') : ''
      ), 2000);
      let cover = '';
      const pic = containerBlocks(html, ['module-item-pic', 'detail-pic', 'video-info-pic', 'pic']);
      for (const block of pic.length ? pic : [html]) {
        for (const image of block.matchAll(/<img\b[^>]*>/gi)) {
          cover = absoluteURL(firstText(attr(image[0], 'data-original'), attr(image[0], 'data-src'), attr(image[0], 'src')), url);
          if (cover) break;
        }
        if (cover) break;
      }
      const category = truncate(classText(html, ['module-info-tag-link', 'detail-tag', 'video-info-actor']), 256);
      const item = { id: PROFILE.source + ':' + seriesID, title: truncate(title, 256), type: 'series', description, category: category || '短剧' };
      if (cover) item.cover = { url: cover, headers: { Referer: SITE + '/' } };
      return { item, episodes: episodeList };
    }
    pluginError(hg, 'UPSTREAM_CHANGED', PROFILE.name + '詳情無法解析' + (lastError ? '：' + text(lastError.message).slice(0, 120) : ''));
  }

  function parseSeries(id) {
    const parts = text(id).split(':');
    const raw = parts[0] === PROFILE.source ? parts[1] : parts[0];
    return numericID(raw) ? raw : '';
  }
  function parseEpisode(id) {
    const parts = text(id).split(':');
    const raw = parts[0] === PROFILE.source ? parts[1] : parts[0];
    if (parts.length < 3 || !numericID(raw) || !integer(parts[2])) return null;
    return { seriesID: raw, number: integer(parts[2]) };
  }
  function normalizeCategory(categoryId) {
    const value = text(categoryId);
    return value === 'default' ? '' : value;
  }

  const plugin = {
    home: {
      async getSections(params, ctx) {
        const sections = [];
        for (const category of PROFILE.categories.slice(0, 3)) {
          const items = await catalog(1, normalizeCategory(category.id), ctx);
          sections.push({ id: category.id, title: category.label, layout: 'row', imageAspect: 'landscape', items });
        }
        return { items: sections, next: null };
      }
    },
    catalog: {
      getCategories() { return PROFILE.categories.map(category => ({ ...category })); },
      async list({ categoryId, cursor }, ctx) {
        const category = normalizeCategory(categoryId);
        let state = {};
        if (cursor) { try { state = JSON.parse(cursor); } catch { pluginError(hg, 'INVALID_ARGUMENT', '分頁游標無效'); } }
        if (!state || typeof state !== 'object' || Array.isArray(state)) pluginError(hg, 'INVALID_ARGUMENT', '分頁游標無效');
        const page = integer(state.page) || 1;
        const items = await catalog(page, category, ctx);
        return { items, next: JSON.stringify({ page: page + 1, categoryId: text(categoryId) }), total: items.length };
      }
    },
    search: {
      async search({ query }, ctx) {
        const keyword = truncate(query, 80);
        if (!keyword) return { items: [], next: null, total: 0 };
        const html = await fetchText(PROFILE.searchURL(keyword), ctx);
        const items = cardsFrom(html);
        return { items, next: null, total: items.length };
      }
    },
    media: {
      async getDetail({ id }, ctx) {
        const seriesID = parseSeries(id);
        if (!seriesID) pluginError(hg, 'INVALID_ARGUMENT', PROFILE.name + ' ID 無效');
        const { item, episodes } = await loadDetail(seriesID, ctx);
        return {
          ...item,
          playlists: [{ id: 'main', episodes: episodes.map(episode => ({
            id: PROFILE.source + ':' + seriesID + ':' + episode.number,
            index: episode.index,
            title: episode.title,
            label: '第' + episode.number + '集'
          })) }]
        };
      },
      async resolvePlayback({ episodeId }, ctx) {
        const parsed = parseEpisode(episodeId);
        if (!parsed) pluginError(hg, 'INVALID_ARGUMENT', PROFILE.name + ' 分集 ID 無效');
        const { episodes } = await loadDetail(parsed.seriesID, ctx);
        const episode = episodes.find(row => row.number === parsed.number);
        if (!episode) pluginError(hg, 'UPSTREAM_CHANGED', PROFILE.name + ' 找不到指定分集');
        const body = await fetchText(episode.url, ctx);
        const address = normalizePlaybackURL(playerURL(body, hg));
        if (!/^https?:\/\//i.test(address)) pluginError(hg, 'UPSTREAM_CHANGED', PROFILE.name + ' 未返回播放位址');
        return {
          streams: [{ url: address, format: /\.m3u8(?:[?#]|$)/i.test(address) ? 'hls' : 'progressive', headers: { Referer: episode.url, 'User-Agent': UA } }],
          servers: [{ id: 'main', label: '主線路' }]
        };
      },
      matchUrl({ url }) {
        try {
          const parsed = new URL(url);
          if (!PROFILE.hosts.includes(parsed.hostname)) return null;
          const seriesID = sourceIDFromURL(parsed.pathname);
          return numericID(seriesID) ? { mediaId: PROFILE.source + ':' + seriesID } : null;
        } catch { return null; }
      }
    }
  };
  plugin.matchUrl = plugin.media.matchUrl;
  return plugin;
}