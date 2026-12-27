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
  updateUrl: 'https://raw.githubusercontent.com/davncl-star/hghub-hongguo-plugins/main/dist/ikanbot.js',
  id: 'zhenguojian.ikanbot',
  name: 'ikanbot',
  version: '0.6.22',
  protocol: 1,
  kind: 'source',
  description: 'ikanbot 站源移植',
  homepage: 'https://www.ikanbot.com/',
  defaultHeaders: { Referer: 'https://www.ikanbot.com/' },
  timeouts: { read: 20, detail: 20, playback: 20 }
};

const SITE = 'https://www.ikanbot.com';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const SAFE_REFERER = 'https://www.google.com/';
const PAGE_SIZE = 36;
const MAX_LINES = 40;
const LINE_TTL_MS = 10 * 60 * 1000;
const CATEGORIES = [
  { id: 'movie-热门', label: '电影·热门' }, { id: 'tv-热门', label: '剧集·热门' }, { id: 'tv-国产剧', label: '国产剧' },
  { id: 'tv-日剧', label: '日剧' }, { id: 'tv-韩剧', label: '韩剧' }, { id: 'tv-美剧', label: '美剧' },
  { id: 'tv-英剧', label: '英剧' }, { id: 'tv-港剧', label: '港剧' }, { id: 'tv-日本动画', label: '日本动画' },
  { id: 'tv-综艺', label: '综艺' }, { id: 'tv-纪录片', label: '纪录片' }
];

function object(value) { return value && typeof value === 'object' && !Array.isArray(value) ? value : {}; }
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
function stripTags(value) { return unescapeHTML(text(value).replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim(); }
function absoluteURL(value) {
  const raw = unescapeHTML(value);
  if (!raw) return '';
  if (/^https?:\/\//i.test(raw)) return raw;
  if (raw.startsWith('//')) return 'https:' + raw;
  return SITE + '/' + raw.replace(/^\.\//, '').replace(/^\//, '');
}
function cover(candidate) { const url = stableImageRef(absoluteURL(candidate)); return url ? { url, headers: { Referer: SAFE_REFERER } } : undefined; }
function mediaID(id) { return 'ikanbot:' + text(id); }
function parseMediaID(id) { const parts = text(id).split(':'); return parts[0] === 'ikanbot' && /^[1-9][0-9]{0,11}$/.test(parts[1]) ? { id: parts[1] } : null; }
function episodeID(id, index) { return mediaID(id) + ':' + index; }
function validMediaURL(value) {
  const url = text(value);
  if (!/^https?:\/\//i.test(url)) return '';
  try { const parsed = new URL(url); if (parsed.username || parsed.password) return ''; } catch { return ''; }
  return /\.(?:m3u8|mp4|ts)(?:[?#]|$)/i.test(url) ? url : '';
}

function parseCards(html) {
  const out = [], seen = new Set();
  const re = /<div[^>]*class=["'][^"']*\bitem\b[^"']*["'][^>]*>([\s\S]{0,1800}?)(?=<div[^>]*class=["'][^"']*\bitem\b|\s*$)/gi;
  let match;
  while ((match = re.exec(html))) {
    const block = match[1];
    const href = /<a[^>]+href=["']([^"']*\/play\/\d+[^"']*)["']/i.exec(block)?.[1] || '';
    const id = /\/play\/(\d+)/.exec(href)?.[1];
    if (!id || seen.has(id)) continue;
    const title = firstText(stripTags(/<h\d[^>]*>([\s\S]{1,300}?)<\/h\d>/i.exec(block)?.[1]), stripTags(block).split('\n')[0]);
    if (!title) continue;
    const image = /<img[^>]*>/i.exec(block)?.[0] || '';
    const imageURL = firstText(/\bdata-src=["']([^"']+)["']/i.exec(image)?.[1], /\bsrc=["']([^"']+)["']/i.exec(image)?.[1]);
    seen.add(id);
    const item = { id: mediaID(id), title: truncate(title, 256), type: 'video', category: '视频', description: '', cover: cover(imageURL) };
    const year = /\b(19|20)\d{2}\b/.exec(block)?.[0];
    if (year) item.year = Number(year);
    out.push(item);
  }
  return out;
}

function parseSearchCards(html) {
  const out = [], seen = new Set();
  for (const match of html.matchAll(/<div[^>]*class=["'][^"']*\bmedia\b[^"']*["'][^>]*>([\s\S]{0,1800}?)(?=<div[^>]*class=["'][^"']*\bmedia\b|\s*$)/gi)) {
    const block = match[1];
    const href = /<a[^>]+href=["']([^"']*\/play\/\d+[^"']*)["']/i.exec(block)?.[1] || '';
    const id = /\/play\/(\d+)/.exec(href)?.[1];
    if (!id || seen.has(id)) continue;
    const title = stripTags(/class=["'][^"']*title-text[^"']*["'][^>]*>([\s\S]{1,300}?)<\/a>/i.exec(block)?.[1] || '');
    if (!title) continue;
    seen.add(id);
    const image = /<img[^>]*>/i.exec(block)?.[0] || '';
    out.push({ id: mediaID(id), title: truncate(title, 256), type: 'video', category: '视频', description: '', cover: cover(firstText(/\bdata-src=["']([^"']+)["']/i.exec(image)?.[1], /\bsrc=["']([^"']+)["']/i.exec(image)?.[1])) });
  }
  return out;
}

function signToken(hg, currentId, token) {
  const tail = text(currentId).slice(-4);
  const values = [];
  let rest = text(token);
  for (const ch of tail) {
    const digit = Number(ch);
    if (!Number.isFinite(digit)) pluginError(hg, 'UPSTREAM_CHANGED', 'ikanbot 签名输入异常');
    const start = digit % 3 + 1;
    values.push(rest.slice(start, start + 8));
    rest = rest.slice(start + 8);
  }
  return values.join('');
}

function parsePlayPage(html) {
  const field = name => unescapeHTML(new RegExp('id=["\']' + name + '["\'][^>]*value=["\']([^"\']*)["\']', 'i').exec(html)?.[1] || '');
  const title = stripTags(/<h1[^>]*id=["']video_title["'][^>]*>([\s\S]{1,300}?)<\/h1>/i.exec(html)?.[1] || '');
  const image = /<img[^>]*class=["'][^"']*cover[^"']*["'][^>]*>/i.exec(html)?.[0] || '';
  const metas = [...html.matchAll(/<h3[^>]*class=["'][^"']*meta[^"']*["'][^>]*>([\s\S]{1,200}?)<\/h3>/gi)].map(match => stripTags(match[1])).filter(Boolean);
  return {
    title,
    currentId: field('current_id'),
    token: field('e_token'),
    mtype: field('mtype'),
    cover: firstText(/\bdata-src=["']([^"']+)["']/i.exec(image)?.[1], /\bsrc=["']([^"']+)["']/i.exec(image)?.[1]),
    metas
  };
}

function decodeResData(hg, raw) {
  const wrapper = JSON.parse(safeJSON(text(raw)));
  const list = Array.isArray(wrapper?.data?.list) ? wrapper.data.list : (Array.isArray(wrapper?.list) ? wrapper.list : []);
  const lines = [];
  for (const row of list) {
    let payload;
    try { payload = JSON.parse(safeJSON(text(row.resData))); } catch { payload = null; }
    const sources = Array.isArray(payload) ? payload : [];
    const entries = [];
    for (const item of sources) {
      const rawUrl = text(item && item.url);
      if (!rawUrl) continue;
      for (const pair of rawUrl.split('#')) {
        const [name, link] = pair.split('$');
        const url = validMediaURL(link);
        if (!url) continue;
        const label = firstText(name, item && item.flag, '正片');
        entries.push({ order: entries.length + 1, url, name: truncate(unescapeHTML(label), 120), quality: /(2160|1440|1080|720|480)/.exec(label)?.[1] || '' });
      }
    }
    if (entries.length) lines.push({ title: truncate(firstText(row.name, row.line, '线路'), 120), entries });
  }
  lines.sort((a, b) => b.entries.length - a.entries.length);
  return lines.slice(0, MAX_LINES);
}

export default function createPlugin(hg) {
  async function fetchText(url, ctx, referer) {
    cancelled(hg, ctx);
    const response = await hg.http.fetch({
      url, headers: { 'User-Agent': UA, Accept: 'text/html,application/json,*/*', Referer: referer || SAFE_REFERER },
      responseType: 'text', signal: ctx && ctx.signal, timeoutMs: 20000, maxBytes: 8 * 1024 * 1024, retry: 1,
      credentials: 'omit', cache: { ttlSec: 300, staleIfErrorSec: 86400 }
    });
    if (!response.ok) pluginError(hg, 'UPSTREAM_ERROR', 'ikanbot 请求失败', { details: { status: response.status } });
    return text(response.data);
  }

  async function catalogList(page, categoryId, ctx) {
    const path = page === 1
      ? '/hot/index-' + categoryId + '.html'
      : '/hot/index-' + categoryId + '-p-' + page + '.html';
    const body = await fetchText(SITE + path, ctx, SAFE_REFERER);
    const items = parseCards(body);
    return { items, hasMore: items.length >= PAGE_SIZE };
  }

  async function playPage(videoId, ctx) {
    if (!/^[1-9][0-9]{0,11}$/.test(videoId)) pluginError(hg, 'INVALID_ARGUMENT', 'ikanbot ID 无效');
    const pageURL = SITE + '/play/' + videoId;
    const body = await fetchText(pageURL, ctx, SAFE_REFERER);
    const parsed = parsePlayPage(body);
    if (!parsed.title) pluginError(hg, 'UPSTREAM_CHANGED', 'ikanbot 详情缺少标题');
    return { body, pageURL, parsed };
  }

  const linesCache = createCache(hg, 'guoapp.ikanbot.lines', { ttlSec: 600, maxAgeMs: LINE_TTL_MS, swrMs: 0 });

  async function loadLines(videoId, parsed, ctx) {
    const cacheKey = videoId + '.' + parsed.currentId + '.' + parsed.mtype;
    const hit = await linesCache.get(cacheKey, async () => null, { maxAgeMs: LINE_TTL_MS, swrMs: 0 });
    const cached = hit.value;
    if (cached && Array.isArray(cached.lines)) return cached.lines;
    if (!parsed.currentId || !parsed.token) return [];
    const signed = signToken(hg, parsed.currentId, parsed.token);
    const query = 'videoId=' + encodeURIComponent(parsed.currentId) + '&mtype=' + encodeURIComponent(parsed.mtype) + '&token=' + encodeURIComponent(signed);
    const body = await fetchText(SITE + '/api/getResN?' + query, ctx, SITE + '/play/' + videoId + '.html');
    let response;
    try { response = object(JSON.parse(safeJSON(body))); } catch { pluginError(hg, 'UPSTREAM_CHANGED', 'ikanbot 线路接口格式异常'); }
    if (Number(response.state) !== 1) return [];
    const lines = decodeResData(hg, JSON.stringify(response.payload || response.data || {}));
    if (lines.length) await linesCache.set(cacheKey, { lines });
    return lines;
  }

  async function detail(videoId, ctx) {
    const { parsed } = await playPage(videoId, ctx);
    const lines = await loadLines(videoId, parsed, ctx);
    const count = lines[0]?.entries.length || 0;
    const item = {
      id: mediaID(videoId), title: truncate(parsed.title, 256), type: 'video', category: '视频',
      description: truncate(parsed.metas.join(' · '), 12000), cover: cover(parsed.cover)
    };
    return {
      ...item,
      playlists: [{ id: 'main', episodes: Array.from({ length: count }, (_, index) => ({
        id: episodeID(videoId, index + 1), index: index + 1,
        title: (lines[0] && lines[0].entries[index] && lines[0].entries[index].name) || ('第' + (index + 1) + '集')
      })) }]
    };
  }

  async function playback(videoId, index, ctx) {
    const { parsed } = await playPage(videoId, ctx);
    const lines = await loadLines(videoId, parsed, ctx);
    const streams = [], servers = [];
    lines.forEach((line, lineIndex) => {
      const entry = line.entries[index - 1];
      if (!entry) return;
      servers.push({ id: 'line-' + (lineIndex + 1), label: truncate(line.title || '线路 ' + (lineIndex + 1), 80) });
      streams.push({ url: entry.url, format: /\.m3u8(?:[?#]|$)/i.test(entry.url) ? 'hls' : 'progressive', headers: { Referer: SAFE_REFERER, 'User-Agent': UA }, serverId: 'line-' + (lineIndex + 1) });
    });
    if (!streams.length) pluginError(hg, 'UPSTREAM_CHANGED', 'ikanbot 分集暂无可用地址');
    return { streams, servers };
  }

  return {
    home: {
      async getSections(params, ctx) {
        const sections = [];
        for (const category of CATEGORIES.slice(0, 3)) {
          const result = await catalogList(1, category.id, ctx);
          if (result.items.length) sections.push({ id: category.id, title: category.label, layout: 'row', imageAspect: 'landscape', items: result.items });
        }
        return { items: sections, next: null };
      }
    },
    catalog: {
      getCategories() { return CATEGORIES.map(item => ({ ...item })); },
      async list({ categoryId, cursor }, ctx) {
        let state = {};
        if (cursor) { try { state = JSON.parse(cursor); } catch { pluginError(hg, 'INVALID_ARGUMENT', '分頁游標無效'); } }
        const page = Number.isInteger(state.page) && state.page > 0 ? state.page : 1;
        const category = CATEGORIES.some(item => item.id === categoryId) ? categoryId : CATEGORIES[0].id;
        const result = await catalogList(page, category, ctx);
        return { items: result.items, next: result.hasMore ? JSON.stringify({ page: page + 1, categoryId: category }) : null, total: result.items.length };
      }
    },
    search: {
      async search({ query }, ctx) {
        const keyword = truncate(query, 80);
        if (!keyword) return { items: [], next: null, total: 0 };
        const body = await fetchText(SITE + '/search?q=' + encodeURIComponent(keyword), ctx, SAFE_REFERER);
        const items = parseSearchCards(body);
        return { items, next: null, total: items.length };
      }
    },
    media: {
      async getDetail({ id }, ctx) {
        const parsed = parseMediaID(id);
        if (!parsed) pluginError(hg, 'INVALID_ARGUMENT', 'ikanbot ID 无效');
        return detail(parsed.id, ctx);
      },
      async resolvePlayback({ episodeId }, ctx) {
        const parts = text(episodeId).split(':');
        const parsed = parseMediaID(parts.slice(0, 2).join(':'));
        const index = Number(parts[2]);
        if (!parsed || !Number.isInteger(index) || index < 1) pluginError(hg, 'INVALID_ARGUMENT', 'ikanbot 分集 ID 无效');
        return playback(parsed.id, index, ctx);
      },
      matchUrl({ url }) {
        try {
          const parsed = new URL(url);
          if (parsed.hostname.replace(/^www\./, '') !== 'ikanbot.com') return null;
          const match = /^\/play\/(\d+)\.html\/?$/i.exec(parsed.pathname);
          return match ? { mediaId: mediaID(match[1]) } : null;
        } catch { return null; }
      }
    }
  };
}
