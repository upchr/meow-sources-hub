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
  updateUrl: 'https://raw.githubusercontent.com/davncl-star/hghub-hongguo-plugins/main/dist/camwhoresbay_recording.js',
  id: 'zhenguojian.camwhoresbayrecording',
  name: 'CamwhoresBay 亞洲錄播',
  version: '0.6.22',
  protocol: 1,
  description: 'CamwhoresBay 亞洲（韓國／日本／中國）主播錄播，提供分類列表、搜尋與 MP4 播放。',
  author: 'CoderL98/hghub-plugins (adapted)',
  kind: 'source',
  linkDomains: ['camwhoresbay.com'],
  timeouts: { read: 20, playback: 30 },
  homepage: 'https://www.camwhoresbay.com/',
};

const BASE = 'https://www.camwhoresbay.com';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Safari/537.36';
const FEEDS = [
  { key: 'korean', label: '韓國' },
  { key: 'japanese', label: '日本' },
  { key: 'chinese', label: '中國' },
];
const ID_PATTERN = /^[1-9]\d{0,8}\/[a-z0-9-]+$/;
const VIDEO_PATH = /^\/videos\/([1-9]\d{0,8})\/([a-z0-9-]+)\/?$/;

function text(value) {
  return typeof value === 'string' ? value : value == null ? '' : String(value);
}

const ENTITIES = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', nbsp: ' ' };

function decodeEntities(value) {
  return text(value).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, function (all, code) {
    const key = code.toLowerCase();
    if (key.charAt(0) === '#') {
      const n = key.charAt(1) === 'x' ? parseInt(key.slice(2), 16) : parseInt(key.slice(1), 10);
      if (Number.isFinite(n) && n > 0 && n <= 0x10ffff) {
        try { return String.fromCodePoint(n); } catch (e) { return all; }
      }
      return all;
    }
    return Object.prototype.hasOwnProperty.call(ENTITIES, key) ? ENTITIES[key] : all;
  });
}

function attrsOf(raw) {
  const out = {};
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>\x60]+))/g;
  let m;
  while ((m = re.exec(text(raw)))) {
    const value = m[2] !== undefined ? m[2] : m[3] !== undefined ? m[3] : m[4];
    out[m[1].toLowerCase()] = decodeEntities(value);
  }
  return out;
}

function stripTags(html) {
  const plain = text(html)
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]*>/g, ' ');
  return decodeEntities(plain).replace(/\s+/g, ' ').trim();
}

function isPublicHost(hostname) {
  const host = text(hostname).toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    const p = host.split('.').map(Number);
    if (p[0] === 0 || p[0] === 10 || p[0] === 127) return false;
    if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return false;
    if (p[0] === 169 && p[1] === 254) return false;
    if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return false;
    if (p[0] === 192 && p[1] === 168) return false;
    return true;
  }
  if (host.indexOf(':') >= 0) {
    const bare = host.replace(/^\[|\]$/g, '');
    if (bare === '::' || bare === '::1') return false;
    if (/^(fc|fd|fe80)/i.test(bare) || /^::ffff:/i.test(bare)) return false;
  }
  return true;
}

function publicUrl(value, base) {
  const raw = text(value).trim();
  if (!raw) return null;
  let u;
  try { u = new URL(raw, base || BASE + '/'); } catch (e) { return null; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  if (u.username || u.password || u.port || u.hash) return null;
  if (!isPublicHost(u.hostname)) return null;
  return u;
}

function coverRef(value) {
  const u = publicUrl(value, BASE + '/');
  if (!u) return undefined;
  return { url: stableImageRef(u.href), headers: { Referer: BASE + '/' } };
}

function metaContent(html, key, value) {
  const re = /<meta\b([^>]*)>/gi;
  const want = text(value).toLowerCase();
  let m;
  while ((m = re.exec(html))) {
    const attrs = attrsOf(m[1]);
    if (text(attrs[key]).toLowerCase() === want) return attrs.content || '';
  }
  return '';
}

function pageTitleOf(html) {
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  return m ? stripTags(m[1]) : '';
}

export default function (hg) {
  function fail(code, message, extra) {
    throw new hg.PluginError(code, message, extra);
  }

  function pageOf(cursor) {
    if (cursor == null || cursor === '') return 1;
    const raw = text(cursor);
    if (!/^\d{1,6}$/.test(raw) || Number(raw) < 1) fail('INVALID_ARGUMENT', '分頁游標無效');
    return Number(raw);
  }

  function findFeed(key) {
    for (let i = 0; i < FEEDS.length; i++) if (FEEDS[i].key === key) return FEEDS[i];
    return null;
  }

  async function fetchHtml(url, ctx, opts) {
    const o = opts || {};
    const headers = {
      'User-Agent': UA,
      Accept: 'text/html,application/xhtml+xml,*/*',
      'Accept-Language': 'en,ko,ja;q=0.7',
      Referer: o.referer || BASE + '/',
    };
    if (o.ajax) headers['X-Requested-With'] = 'XMLHttpRequest';
    const res = await hg.http.fetch({
      url: url,
      method: 'GET',
      headers: headers,
      responseType: 'text',
      timeoutMs: o.timeoutMs || 15000,
      retry: o.retry == null ? 1 : o.retry,
      maxBytes: 4 * 1024 * 1024,
      signal: ctx && ctx.signal,
      credentials: 'omit',
      cache: o.cache || { ttlSec: 300, staleIfErrorSec: 86400 },
    });
    if (!res.ok) {
      if ((res.status === 404 || res.status === 410) && o.notFound) fail('NOT_FOUND', '錄播不存在');
      fail('UPSTREAM_ERROR', '錄播請求失敗（HTTP ' + res.status + '）');
    }
    const html = typeof res.data === 'string' ? res.data : '';
    if (!html) fail('UPSTREAM_CHANGED', '錄播資料無效');
    return html;
  }

  function listPath(keyword, page) {
    const slug = encodeURIComponent(keyword).replace(/%20/g, '+');
    let url = BASE + '/search/' + slug + '/';
    if (page > 1) {
      const qs = new URLSearchParams();
      qs.set('mode', 'async');
      qs.set('function', 'get_block');
      qs.set('block_id', 'list_videos_videos_list_search_result');
      qs.set('q', keyword);
      qs.set('category_ids', '');
      qs.set('sort_by', '');
      const padded = String(page).padStart(2, '0');
      qs.set('from_videos', padded);
      qs.set('from_albums', padded);
      url += '?' + qs.toString();
    }
    return url;
  }

  function detectNext(html) {
    if (/<li\b[^>]*class="[^"]*\bnext\b[^"]*"[^>]*>/i.test(html)) return true;
    const anchorRe = /<a\b([^>]*)>([\s\S]{0,200}?)<\/a>/gi;
    let m;
    while ((m = anchorRe.exec(html))) {
      const label = stripTags(m[2]).toLowerCase();
      if (label === 'next' || label === 'next »' || label === '»') return true;
    }
    return false;
  }

  function parseList(html, page) {
    const items = [];
    const seen = new Set();
    const anchorRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
    let m;
    while ((m = anchorRe.exec(html))) {
      const attrs = attrsOf(m[1]);
      if (!/(^|\s)thumb(\s|$)/.test(attrs.class || '')) continue;
      let u;
      try { u = new URL(attrs.href || '', BASE + '/'); } catch (e) { continue; }
      if (u.hostname !== 'www.camwhoresbay.com' && u.hostname !== 'camwhoresbay.com') continue;
      const pathMatch = VIDEO_PATH.exec(u.pathname);
      if (!pathMatch) continue;
      const id = pathMatch[1] + '/' + pathMatch[2];
      if (!ID_PATTERN.test(id) || seen.has(id)) continue;
      const img = /<img\b([^>]*)>/i.exec(m[2]);
      const ia = img ? attrsOf(img[1]) : {};
      let title = text(attrs.title).trim() || text(ia.alt).trim();
      if (!title) continue;
      const item = { id: id, title: title, type: 'movie', url: BASE + '/videos/' + id + '/' };
      const rawCover = ia['data-original'] || ia['data-src'] || ia.src || '';
      const cover = coverRef(rawCover);
      if (cover) item.cover = cover;
      seen.add(id);
      items.push(item);
    }
    const validPage = /class="[^"]*\b(?:pagination|video-list|porntrex-box)\b/i.test(html)
      || /Search Results for/i.test(pageTitleOf(html))
      || items.length > 0;
    if (!validPage) fail('UPSTREAM_CHANGED', '錄播資料無效');
    return { items: items, hasNext: items.length > 0 && detectNext(html) };
  }

  async function listFeed(keyword, page, ctx) {
    const html = await fetchHtml(listPath(keyword, page), ctx, { ajax: page > 1 });
    const parsed = parseList(html, page);
    return { items: parsed.items, next: parsed.hasNext ? String(page + 1) : null };
  }

  function normalizeId(raw) {
    const id = text(raw).replace(/^\/+|\/+$/g, '');
    if (!ID_PATTERN.test(id)) fail('NOT_FOUND', '錄播不存在');
    return id;
  }

  function parseDetail(html) {
    const h1 = /<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(html);
    const title = h1 ? stripTags(h1[1]) : '';
    if (!title) return null;
    let cover;
    const rawCover = metaContent(html, 'property', 'og:image') || metaContent(html, 'itemprop', 'thumbnailUrl');
    if (rawCover) cover = coverRef(rawCover);
    let description = '';
    const ogDesc = metaContent(html, 'property', 'og:description').trim();
    if (ogDesc && ogDesc !== title) description = ogDesc;
    const tags = [];
    const seen = new Set();
    const tagRe = /<a\b([^>]*href="[^"]*\/tags\/[^"]*"[^>]*)>([\s\S]*?)<\/a>/gi;
    let tm;
    while ((tm = tagRe.exec(html)) && tags.length < 40) {
      const label = stripTags(tm[2]);
      if (label && !seen.has(label)) { seen.add(label); tags.push(label); }
    }
    return { title: title, cover: cover, description: description, tags: tags };
  }

  return {
    endpoints: { list() { return [{ id: 'main', label: '主站', url: BASE + '/' }]; } },

    home: {
      async getSections(params, ctx) {
        const sections = [];
        for (let i = 0; i < FEEDS.length; i++) {
          const feed = FEEDS[i];
          const page = await listFeed(feed.key, 1, ctx);
          if (page.items.length) {
            sections.push({ id: feed.key, title: feed.label, layout: 'grid', imageAspect: 'landscape', items: page.items.slice(0, 12) });
          }
        }
        return { items: sections, next: null };
      },
      async listSection(params, ctx) {
        const feed = findFeed(params && params.sectionId);
        if (!feed) fail('INVALID_ARGUMENT', '未知分區');
        return listFeed(feed.key, pageOf(params && params.cursor), ctx);
      },
    },

    catalog: {
      async getCategories() {
        return FEEDS.map(function (f) { return { id: f.key, label: f.label }; });
      },
      async list(params, ctx) {
        const feed = findFeed(params && params.categoryId) || FEEDS[0];
        return listFeed(feed.key, pageOf(params && params.cursor), ctx);
      },
    },

    search: {
      async search(params, ctx) {
        const keyword = text(params && params.query).trim().slice(0, 80);
        if (!keyword) return { items: [], next: null };
        return listFeed(keyword.replace(/\s+/g, ' '), pageOf(params && params.cursor), ctx);
      },
    },

    media: {
      async getDetail(params, ctx) {
        const id = normalizeId(params && params.id);
        const url = BASE + '/videos/' + id + '/';
        const html = await fetchHtml(url, ctx, { notFound: true });
        const detail = parseDetail(html);
        if (!detail) fail('NOT_FOUND', '錄播不存在');
        const item = {
          id: id,
          title: detail.title,
          type: 'movie',
          playlists: [{ id: 'main', label: '預設', episodes: [{ id: id, index: 1, episodeNumber: 1, label: '播放', title: detail.title }] }],
          url: url,
        };
        if (detail.cover) item.cover = detail.cover;
        if (detail.description) item.description = detail.description;
        if (detail.tags.length) item.tags = detail.tags;
        return item;
      },

      async resolvePlayback(params, ctx) {
        const id = normalizeId(params && (params.episodeId || params.mediaId || params.id));
        const url = BASE + '/videos/' + id + '/';
        const html = await fetchHtml(url, ctx, { notFound: true });
        const hit = /video_url:\s*'([^']+)'/.exec(html);
        if (!hit) fail('UNSUPPORTED', '錄播暫不可用');
        const u = publicUrl(hit[1], BASE + '/');
        if (!u || !/\.mp4\/?$/i.test(u.pathname)) fail('UNSUPPORTED', '錄播暫不可用');
        return {
          streams: [{
            url: u.href,
            kind: 'media',
            format: 'progressive',
            label: '原畫',
            headers: { Referer: BASE + '/', 'User-Agent': UA },
          }],
        };
      },

      matchUrl(params) {
        const raw = params && params.url;
        if (!raw) return null;
        let u;
        try { u = new URL(raw); } catch (e) { return null; }
        if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
        if (!/(^|\.)camwhoresbay\.com$/i.test(u.hostname)) return null;
        const m = VIDEO_PATH.exec(u.pathname);
        if (!m) return null;
        const id = m[1] + '/' + m[2];
        if (!ID_PATTERN.test(id)) return null;
        return { mediaId: id, episodeId: id };
      },
    },
  };
}
