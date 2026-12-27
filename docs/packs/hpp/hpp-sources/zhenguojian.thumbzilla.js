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
  updateUrl: 'https://raw.githubusercontent.com/davncl-star/hghub-hongguo-plugins/main/dist/thumbzilla.js',
  id: 'zhenguojian.thumbzilla',
  name: 'Thumbzilla',
  version: '0.6.22',
  protocol: 1,
  kind: 'source',
  description: 'Thumbzilla 站源：推薦、分類、搜尋與多清晰度 HLS',
  homepage: 'https://www.thumbzilla.com',
  defaultHeaders: { Referer: 'https://www.thumbzilla.com/' },
  timeouts: { read: 30, playback: 60 },
  linkDomains: ['thumbzilla.com', 'www.thumbzilla.com']
};

const BASE = 'https://www.thumbzilla.com';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Safari/537.36';
const ID = /^\d{1,12}$/;
const WORK = /^\/watch\/(\d+)\/?$/i;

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
function cover(value) {
  const url = unescapeHTML(text(value));
  return /^https?:\/\//i.test(url) ? { url: stableImageRef(url), headers: { Referer: BASE + '/' } } : undefined;
}
function parseMediaID(id) { const value = text(id); return ID.test(value) ? value : null; }
function parseCards(html) {
  const out = [], seen = new Set();
  for (const match of html.matchAll(/<a\b[^>]*href=["']\/watch\/(\d+)\/["'][^>]*>([\s\S]{0,4000}?)<\/a>/gi)) {
    const id = match[1];
    if (seen.has(id)) continue;
    const inner = match[2];
    const img = /<img\b[^>]*>/i.exec(inner)?.[0];
    if (!img) continue;
    const src = firstAttr(img, ['data-poster', 'data-src', 'src']);
    if (!src || src.startsWith('data:')) continue;
    const title = text(attr(img, 'alt'));
    if (!title) continue;
    const rest = html.slice(match.index, match.index + 2200);
    const duration = /<div class="video-duration[^"]*"[^>]*>\s*<span>([\s\S]{0,80}?)<\/span>/i.exec(rest)?.[1];
    seen.add(id);
    const item = { id, title: truncate(title, 256), type: 'movie', category: '视频', cover: cover(src) };
    if (duration && stripTags(duration)) item.badge = stripTags(duration);
    out.push(item);
  }
  return out;
}
function nextUrl(html) {
  const match = /<link\b[^>]*rel=["']next["'][^>]*href=["']([^"']+)["']/i.exec(html) || /<link\b[^>]*href=["']([^"']+)["'][^>]*rel=["']next["']/i.exec(html);
  if (!match) return '';
  try {
    const url = new URL(unescapeHTML(match[1]), BASE);
    return /(^|\.)thumbzilla\.com$/i.test(url.hostname) ? url.href : '';
  } catch { return ''; }
}

export default function createPlugin(hg) {
  async function getPage(path, ctx) {
    cancelled(hg, ctx);
    const url = path.startsWith('http') ? path : BASE + path;
    const response = await hg.http.fetch({
      url, method: 'GET', headers: { Referer: BASE + '/', 'User-Agent': UA }, responseType: 'text',
      signal: ctx && ctx.signal, timeoutMs: 28000, maxBytes: 8 * 1024 * 1024, retry: 1, credentials: 'omit'
    });
    if (!response.ok) pluginError(hg, 'UPSTREAM_ERROR', 'Thumbzilla 请求失败', { details: { status: response.status } });
    const html = text(response.data);
    if (!html) pluginError(hg, 'PARSE', 'Thumbzilla 頁面為空');
    return html;
  }
  function readCursor(cursor, fallback) {
    if (!cursor) return fallback;
    try { const state = JSON.parse(cursor); return Number.isInteger(state.page) && state.page > 0 ? state : fallback; }
    catch { pluginError(hg, 'INVALID_ARGUMENT', '分頁游標無效'); }
  }
  async function listing(path, ctx, page, cursorUrl) {
    const current = Math.max(1, Math.floor(Number(page) || 1));
    const url = current === 1 ? BASE + path : text(cursorUrl);
    if (current > 1 && !url) pluginError(hg, 'INVALID_ARGUMENT', '分頁游標無效');
    const html = await getPage(url, ctx);
    return { items: parseCards(html), page: current, next: nextUrl(html) };
  }
  function pageResult(result, extra) {
    return { items: result.items, next: result.next ? JSON.stringify({ page: result.page + 1, url: result.next, ...extra }) : null, total: result.items.length };
  }

  return {
    home: {
      async getSections(params, ctx) {
        const result = await listing('/', ctx, 1);
        if (!result.items.length) return { items: [], next: null };
        return { items: [{ id: 'recommended', title: '推薦', layout: 'row', imageAspect: 'landscape', more: true, items: result.items.slice(0, 12) }], next: null };
      },
      async listSection({ sectionId, cursor }, ctx) {
        if (sectionId !== 'recommended') pluginError(hg, 'INVALID_ARGUMENT', '未知分區');
        const state = readCursor(cursor, { page: 1 });
        return pageResult(await listing('/', ctx, state.page, state.url), { sectionId });
      }
    },
    catalog: {
      async getCategories(params, ctx) {
        const categories = [{ id: '/', label: '推薦' }], seen = new Set();
        const html = await getPage('/', ctx);
        for (const match of html.matchAll(/<a\b[^>]*href=["'](\/category\/[a-z0-9-]+\/)["'][^>]*>([\s\S]{0,160}?)<\/a>/gi)) {
          const label = stripTags(match[2]);
          if (!label || label.length > 60 || seen.has(match[1])) continue;
          seen.add(match[1]);
          categories.push({ id: match[1], label: truncate(label, 60) });
          if (categories.length >= 61) break;
        }
        return categories;
      },
      async list({ categoryId, cursor }, ctx) {
        const category = text(categoryId);
        const path = /^\/category\/[a-z0-9-]+\/$/.test(category) ? category : '/';
        const state = readCursor(cursor, { page: 1 });
        return pageResult(await listing(path, ctx, state.page, state.url), { categoryId: category });
      }
    },
    search: {
      async search({ query, cursor }, ctx) {
        const keyword = truncate(query, 80).trim();
        if (!keyword) return { items: [], next: null, total: 0 };
        const path = '/search/?query=' + encodeURIComponent(keyword);
        const state = readCursor(cursor, { page: 1 });
        return pageResult(await listing(path, ctx, state.page, state.url), { query: keyword });
      }
    },
    media: {
      async getDetail({ id }, ctx) {
        const work = parseMediaID(id);
        if (!work) pluginError(hg, 'INVALID_ARGUMENT', 'Thumbzilla ID 無效');
        const html = await getPage('/watch/' + work + '/', ctx);
        const title = stripTags(/<h1[^>]*class="[^"]*videoTitle[^"]*"[^>]*>([\s\S]{0,600}?)<\/h1>/i.exec(html)?.[1] || /<meta[^>]+property=["']og:title["'][^>]*content=["']([^"']*)["']/i.exec(html)?.[1] || '');
        if (!title) pluginError(hg, 'NOT_FOUND', '影片不存在');
        const tags = [], seen = new Set();
        for (const match of html.matchAll(/<a\b[^>]*href=["']\/porntags\/([a-z0-9-]+)\/["'][^>]*>([\s\S]{0,120}?)<\/a>/gi)) {
          const name = stripTags(match[2]);
          if (!name || seen.has(match[1])) continue;
          seen.add(match[1]);
          tags.push(truncate(name, 60));
          if (tags.length >= 24) break;
        }
        const ogImage = /<meta[^>]+property=["']og:image["'][^>]*>/i.exec(html)?.[0];
        const duration = Number(/<meta[^>]+property=["']video:duration["'][^>]*content=["'](\d+)["']/i.exec(html)?.[1] || 0);
        const uploader = stripTags(/<a\b[^>]*class="[^"]*author-title-text[^"]*"[^>]*>([\s\S]{0,120}?)<\/a>/i.exec(html)?.[1] || '');
        return {
          id: work, title: truncate(title, 256), type: 'movie', category: '视频',
          cover: cover(attr(ogImage || '', 'content')),
          description: stripTags(/<meta[^>]+name=["']description["'][^>]*content=["']([^"']*)["']/i.exec(html)?.[1] || '').slice(0, 1000),
          duration: duration || undefined,
          tags,
          credits: uploader ? [{ role: 'uploader', name: uploader }] : [],
          playlists: [{ id: 'main', label: '正片', episodes: [{ id: work, index: 1, title: '正片' }] }],
          episodeCount: 1
        };
      },
      async resolvePlayback({ episodeId }, ctx) {
        const work = parseMediaID(episodeId);
        if (!work) pluginError(hg, 'INVALID_ARGUMENT', 'Thumbzilla 分集 ID 無效');
        const pageUrl = BASE + '/watch/' + work + '/';
        const html = await getPage('/watch/' + work + '/', ctx);
        const raw = /mediaDefinition:\s*(\[[\s\S]*?\])\s*,\s*(?:poster|videoUrl)/i.exec(html)?.[1];
        if (!raw) pluginError(hg, 'PARSE', '未找到播放配置');
        let definitions;
        try { definitions = JSON.parse(raw); } catch { pluginError(hg, 'PARSE', '播放配置不是 JSON'); }
        const streams = [], seen = new Set();
        async function expand(url) {
          const response = await hg.http.fetch({ url, method: 'GET', headers: { Referer: pageUrl, 'User-Agent': UA }, responseType: 'text', signal: ctx && ctx.signal, timeoutMs: 20000, maxBytes: 2 * 1024 * 1024, retry: 1, credentials: 'omit' });
          if (!response.ok) return [];
          try { const rows = JSON.parse(text(response.data)); return Array.isArray(rows) ? rows : []; } catch { return []; }
        }
        for (const entry of Array.isArray(definitions) ? definitions : []) {
          if (!entry || entry.format !== 'hls' || !entry.videoUrl) continue;
          for (const variant of await expand(entry.videoUrl)) {
            if (!variant || variant.format !== 'hls' || !variant.videoUrl || seen.has(variant.videoUrl)) continue;
            seen.add(variant.videoUrl);
            const quality = Number(String(variant.quality || variant.height || '').replace(/[^\d]/g, ''));
            streams.push({ url: variant.videoUrl, kind: 'media', format: 'hls', label: quality ? quality + 'P' : 'HLS', height: quality || 0, headers: { Referer: pageUrl, 'User-Agent': UA } });
          }
        }
        streams.sort((a, b) => b.height - a.height);
        const valid = streams.filter(stream => { try { const u = new URL(stream.url); return u.protocol === 'https:' && !u.username && !u.password; } catch { return false; } });
        if (!valid.length) pluginError(hg, 'UNSUPPORTED', '此影片沒有可用的 HLS 清晰度');
        const preferred = valid.find(stream => stream.height <= 720 && stream.height > 0) || valid[0];
        return { streams: [preferred, ...valid.filter(stream => stream !== preferred)].map(({ height, ...stream }) => stream), expiresAt: Date.now() + 3600000 };
      },
      matchUrl({ url }) {
        try {
          const parsed = new URL(url);
          if (!/(^|\.)thumbzilla\.com$/i.test(parsed.hostname)) return null;
          const work = WORK.exec(parsed.pathname);
          return work ? { mediaId: work[1] } : null;
        } catch { return null; }
      }
    }
  };
}
