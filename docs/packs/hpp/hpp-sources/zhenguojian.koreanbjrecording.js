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
  updateUrl: 'https://raw.githubusercontent.com/davncl-star/hghub-hongguo-plugins/main/dist/koreanbj_recording.js',
  id: 'zhenguojian.koreanbjrecording',
  name: 'KoreanBJ 錄播',
  version: '0.6.22',
  protocol: 1,
  description: '韓國主播 KoreanBJ 錄播合集，熱門、最新、搜尋與 MP4／HLS 播放。',
  author: 'CoderL98/hghub-plugins (adapted)',
  kind: 'source',
  linkDomains: ['koreanbj.club', 'ww1.koreanbj.club'],
  timeouts: { read: 20, playback: 30 },
  homepage: 'https://koreanbj.club/',
};

const BASE = 'https://koreanbj.club';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Safari/537.36';
const FEEDS = [
  { key: 'popular', label: '熱門', filter: 'most-viewed' },
  { key: 'latest', label: '最新', filter: 'latest' },
];
const SORTS = ['latest', 'most-viewed', 'longest'];
const ID_PATTERN = /^[A-Za-z0-9%._~-]{1,220}$/;
const SITE_HOST = /(^|\.)koreanbj\.club$/i;
const LEGACY_IO_HOST = 'io12379storege.xyz';
const EMBED_SCRIPT = /\.setAttribute\(\s*['"]src['"]\s*,\s*['"](https:\/\/io12379storege\.xyz\/e\/[a-z0-9]+\/)['"]\s*\)/i;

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

function parseUrl(value, base, requireHttps) {
  const raw = text(value).trim();
  if (!raw) return null;
  let u;
  try { u = new URL(raw, base || undefined); } catch (e) { return null; }
  if (u.protocol !== 'https:' && (requireHttps || u.protocol !== 'http:')) return null;
  if (u.username || u.password || u.port || u.hash) return null;
  if (!isPublicHost(u.hostname)) return null;
  return u;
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

function parseCount(value) {
  const m = /([\d.,]+)\s*([kmb]?)/i.exec(text(value).replace(/,/g, ''));
  if (!m) return 0;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) return 0;
  const unit = { k: 1e3, m: 1e6, b: 1e9 }[m[2].toLowerCase()] || 1;
  return Math.round(n * unit);
}

function durationOf(value) {
  const m = /(\d{1,2}(?::\d{2}){1,2})/.exec(text(value));
  if (!m) return 0;
  return m[1].split(':').reduce(function (acc, x) { return acc * 60 + Number(x); }, 0);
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

  function coverRef(u) {
    return u ? { url: stableImageRef(u.href), headers: { Referer: BASE + '/' } } : undefined;
  }

  function siteUrl(value) {
    const u = parseUrl(value, BASE + '/', true);
    if (!u || !SITE_HOST.test(u.hostname)) return null;
    return u;
  }

  async function fetchHtml(url, ctx, opts) {
    const o = opts || {};
    const res = await hg.http.fetch({
      url: url,
      method: 'GET',
      headers: {
        'User-Agent': UA,
        Accept: 'text/html,application/xhtml+xml,*/*',
        'Accept-Language': 'ko,en;q=0.8',
        Referer: o.referer || BASE + '/',
      },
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

  function detectNext(html, page) {
    if (/<link\b[^>]*\brel=["']next["']/i.test(html)) return true;
    const pag = /<div\b[^>]*class="[^"]*\bpagination\b[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(html);
    const block = pag ? pag[1] : html;
    const nextPath = '/page/' + (page + 1) + '/';
    const anchorRe = /<a\b([^>]*)>([\s\S]{0,160}?)<\/a>/gi;
    let m;
    while ((m = anchorRe.exec(block))) {
      const attrs = attrsOf(m[1]);
      const href = text(attrs.href);
      if (href.indexOf(nextPath) >= 0) return true;
      if (/\bnext\b/i.test(attrs.class || '') || /\bnext\b/i.test(attrs.rel || '')) return true;
      const label = stripTags(m[2]).toLowerCase();
      if (label !== 'next') continue;
      if (pag) return true;
      if (/(?:\/page\/|paged=|\?s=)/i.test(href)) return true;
    }
    return false;
  }

  function parseList(html, page) {
    const items = [];
    const seen = new Set();
    const articleRe = /<article\b([^>]*)>([\s\S]*?)<\/article>/gi;
    let m;
    while ((m = articleRe.exec(html))) {
      const articleAttrs = attrsOf(m[1]);
      if (!/(^|\s)loop-video(\s|$)/.test(articleAttrs.class || '')) continue;
      const body = m[2];
      const anchor = /<a\b([^>]*)>([\s\S]*?)<\/a>/i.exec(body);
      if (!anchor) continue;
      const aAttrs = attrsOf(anchor[1]);
      const link = siteUrl(aAttrs.href);
      if (!link) continue;
      const pathMatch = /^\/video\/([^/]+)\/?$/.exec(link.pathname);
      if (!pathMatch) continue;
      const id = pathMatch[1];
      if (!ID_PATTERN.test(id) || seen.has(id)) continue;
      let title = text(aAttrs.title).trim();
      if (!title) {
        const header = /<header\b[^>]*class="[^"]*\bentry-header\b[^"]*"[^>]*>([\s\S]*?)<\/header>/i.exec(body);
        title = header ? stripTags(header[1]) : '';
      }
      if (!title) continue;
      const item = { id: id, title: title, type: 'movie' };
      const thumbBlock = /<div\b[^>]*class="[^"]*\bpost-thumbnail\b[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(body);
      const thumbHtml = thumbBlock ? thumbBlock[1] : body;
      const img = /<img\b([^>]*)>/i.exec(thumbHtml);
      if (img) {
        const ia = attrsOf(img[1]);
        const raw = ia['data-src'] || ia['data-original'] || ia.src || '';
        const u = parseUrl(raw, BASE + '/', true);
        if (u && !/\/placeholder\.png$/i.test(u.pathname)) {
          const cover = coverRef(u);
          if (cover) item.cover = cover;
        }
      }
      const durSpan = /<span\b[^>]*class="[^"]*\bduration\b[^"]*"[^>]*>([\s\S]*?)<\/span>/i.exec(body);
      const dur = durSpan ? durationOf(stripTags(durSpan[1])) : 0;
      if (dur) item.durationSec = dur;
      const viewsSpan = /<span\b[^>]*class="[^"]*\bviews\b[^"]*"[^>]*>([\s\S]*?)<\/span>/i.exec(body);
      const views = viewsSpan ? parseCount(stripTags(viewsSpan[1])) : 0;
      if (views) item.stats = { plays: views };
      seen.add(id);
      items.push(item);
    }
    const pageTitle = stripTags((/<title>([\s\S]*?)<\/title>/i.exec(html) || [])[1] || '');
    const sitePage = /id=["']searchform["']|class="[^"]*\bvideos-list\b[^"]*"|class="[^"]*\bloop-video\b[^"]*"/.test(html) && /korean\s*bj/i.test(pageTitle);
    if (!sitePage || (!items.length && page === 1)) fail('UPSTREAM_CHANGED', '錄播資料無效');
    return { items: items, hasNext: items.length > 0 && detectNext(html, page) };
  }

  function feedPath(feed, page) {
    const head = page <= 1 ? BASE + '/' : BASE + '/page/' + page + '/';
    return head + '?filter=' + encodeURIComponent(feed.filter);
  }

  function searchPath(keyword, sort, page) {
    const params = new URLSearchParams();
    params.set('s', keyword);
    params.set('filter', sort);
    if (page > 1) params.set('paged', String(page));
    return BASE + '/?' + params.toString();
  }

  async function listFeed(feed, page, ctx) {
    const html = await fetchHtml(feedPath(feed, page), ctx);
    const parsed = parseList(html, page);
    return { items: parsed.items, next: parsed.hasNext ? String(page + 1) : null };
  }

  async function searchFeed(keyword, sort, page, ctx) {
    const html = await fetchHtml(searchPath(keyword, sort, page), ctx);
    const parsed = parseList(html, page);
    return { items: parsed.items, next: parsed.hasNext ? String(page + 1) : null };
  }

  function firstText(html, patterns) {
    for (let i = 0; i < patterns.length; i++) {
      const m = patterns[i].exec(html);
      if (m) {
        const value = stripTags(m[1]);
        if (value) return value;
      }
    }
    return '';
  }

  function parseDetail(html) {
    const title = firstText(html, [
      /<h1\b[^>]*>([\s\S]*?)<\/h1>/i,
      /<h2\b[^>]*class="[^"]*\bentry-title\b[^"]*"[^>]*>([\s\S]*?)<\/h2>/i,
    ]) || metaContent(html, 'property', 'og:title').trim();
    if (!title) return null;
    let cover;
    const ogImage = metaContent(html, 'property', 'og:image');
    if (ogImage) {
      const u = parseUrl(ogImage, BASE + '/', true);
      if (u) cover = coverRef(u);
    }
    let description = '';
    const ogDesc = metaContent(html, 'property', 'og:description').trim();
    if (ogDesc && ogDesc !== title) description = ogDesc;
    const tags = [];
    const seen = new Set();
    const tagBlock = /<div\b[^>]*class="[^"]*\btags-list\b[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(html);
    if (tagBlock) {
      const anchorRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
      let m;
      while ((m = anchorRe.exec(tagBlock[1])) && tags.length < 40) {
        const label = stripTags(m[2]);
        if (label && !seen.has(label)) { seen.add(label); tags.push(label); }
      }
    }
    return { title: title, cover: cover, description: description, tags: tags };
  }

  function detailUrl(id) {
    if (!ID_PATTERN.test(id)) fail('INVALID_ARGUMENT', '錄播 ID 無效');
    let u;
    try { u = new URL(BASE + '/video/' + id + '/'); } catch (e) { fail('INVALID_ARGUMENT', '錄播 ID 無效'); }
    if (!/^\/video\/[^/]+\/$/.test(u.pathname)) fail('INVALID_ARGUMENT', '錄播 ID 無效');
    return u.href;
  }

  function allowedEmbed(u) {
    if (!u) return false;
    if (u.hostname === LEGACY_IO_HOST) return /^\/e\/[a-z0-9]+\/$/.test(u.pathname);
    if (u.pathname === '/embed/kbj.php') return u.searchParams.has('url');
    if (u.pathname === '/embed/player-6w.php') return SITE_HOST.test(u.hostname) && u.searchParams.has('token');
    return false;
  }

  function embedCandidates(html) {
    const found = [];
    const seen = new Set();
    function push(value) {
      const u = parseUrl(value, BASE + '/', true);
      if (!u || !allowedEmbed(u) || seen.has(u.href)) return;
      seen.add(u.href);
      found.push(u);
    }
    const iframeRe = /<iframe\b([^>]*)>/gi;
    let m;
    while ((m = iframeRe.exec(html))) push(attrsOf(m[1]).src);
    const metaRe = /<meta\b([^>]*)>/gi;
    while ((m = metaRe.exec(html))) {
      const attrs = attrsOf(m[1]);
      if (text(attrs.itemprop).toLowerCase() === 'contenturl') push(attrs.content);
    }
    const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
    while ((m = scriptRe.exec(html))) {
      if (attrsOf(m[1]).src) continue;
      const hit = EMBED_SCRIPT.exec(m[2]);
      if (hit) push(hit[1]);
    }
    return found;
  }

  function directVideo(html, detailHref) {
    const re = /<video\b([^>]*)>([\s\S]*?)<\/video>/gi;
    let m;
    while ((m = re.exec(html))) {
      const attrs = attrsOf(m[1]);
      if (attrs.id !== 'player') continue;
      const source = /<source\b([^>]*)>/i.exec(m[2]);
      if (!source) continue;
      const u = parseUrl(attrsOf(source[1]).src, detailHref, true);
      if (u && /^\/videos\/[0-9]+\.mp4$/.test(u.pathname)) {
        return { url: u.href, kind: 'media', format: 'progressive', label: '原畫', headers: { Referer: detailHref, 'User-Agent': UA } };
      }
    }
    return null;
  }

  function decodeLegacyConfig(html) {
    const re = /<script\b[^>]*type=["']application\/json["'][^>]*>([\s\S]*?)<\/script>/gi;
    let m;
    while ((m = re.exec(html))) {
      let payload;
      try { payload = JSON.parse(m[1].trim()); } catch (e) { continue; }
      if (!Array.isArray(payload) || payload.length !== 1 || typeof payload[0] !== 'string') continue;
      if (payload[0].length > 128 * 1024) continue;
      let encoded = payload[0].replace(/[a-zA-Z]/g, function (ch) {
        const code = ch.charCodeAt(0);
        const base = code >= 97 ? 97 : 65;
        return String.fromCharCode(((code - base + 13) % 26) + base);
      });
      encoded = encoded.replace(/@\$|\^\^|~@|%\?|\*~|!!|#&/g, '');
      let bytes;
      try { bytes = hg.codec.base64Decode(encoded); } catch (e) { continue; }
      const chars = [];
      for (let i = 0; i < bytes.length; i++) chars.push(String.fromCharCode(bytes[i] - 3));
      chars.reverse();
      let configBytes;
      try { configBytes = hg.codec.base64Decode(chars.join('')); } catch (e) { continue; }
      try { return JSON.parse(hg.codec.utf8Decode(configBytes)); } catch (e) { /* try next script */ }
    }
    return null;
  }

  function legacyScriptFile(html) {
    const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
    let m;
    let merged = '';
    while ((m = scriptRe.exec(html))) {
      if (attrsOf(m[1]).src) continue;
      if (/jwplayer\s*\(\s*["']player["']\s*\)\s*\.\s*setup\s*\(/.test(m[2])) merged += '\n' + m[2];
    }
    if (!merged) return null;
    const hit = /\bfile\s*:\s*["']((?:https?:\\?\/\\?\/)[^"']+)["']/i.exec(merged);
    if (!hit) return null;
    return hit[1].replace(/\\\//g, '/');
  }

  function streamForMediaUrl(u, referer) {
    if (!u) return null;
    const base = { 'User-Agent': UA };
    if (/\.m3u8$/i.test(u.pathname)) {
      return { url: u.href, kind: 'media', format: 'hls', label: '原畫', headers: Object.assign({ Referer: referer }, base) };
    }
    if (/\.mp4$/i.test(u.pathname) || /\.txt$/i.test(u.pathname)) {
      const format = /\.mp4$/i.test(u.pathname) ? 'progressive' : 'hls';
      return { url: u.href, kind: 'media', format: format, label: '原畫', headers: Object.assign({ Referer: referer }, base) };
    }
    return null;
  }

  async function resolveEmbed(embed, detailHref, ctx) {
    const res = await hg.http.fetch({
      url: embed.href,
      method: 'GET',
      headers: { 'User-Agent': UA, Accept: 'text/html,*/*', Referer: detailHref },
      responseType: 'text',
      timeoutMs: 20000,
      retry: 1,
      maxBytes: 2 * 1024 * 1024,
      signal: ctx && ctx.signal,
      credentials: 'omit',
      cache: { ttlSec: 60, staleIfErrorSec: 0 },
    });
    if (!res.ok) return null;
    const html = typeof res.data === 'string' ? res.data : '';
    if (!html) return null;
    let finalUrl = embed;
    if (res.url) {
      try { finalUrl = new URL(res.url); } catch (e) { finalUrl = embed; }
    }
    if (finalUrl.hostname === LEGACY_IO_HOST) {
      const config = decodeLegacyConfig(html);
      if (!config || typeof config.source !== 'string') return null;
      const u = parseUrl(config.source, finalUrl.href, true);
      if (!u || !/\.m3u8$/i.test(u.pathname)) return null;
      return { url: u.href, kind: 'media', format: 'hls', label: '原畫', headers: { Referer: finalUrl.href, 'User-Agent': UA } };
    }
    if (finalUrl.pathname === '/embed/kbj.php') {
      const target = finalUrl.searchParams.get('url');
      if (target) {
        const u = parseUrl(target, finalUrl.href, true);
        if (u) {
          const stream = streamForMediaUrl(u, detailHref);
          if (stream) return stream;
        }
      }
    }
    const file = legacyScriptFile(html);
    if (file) {
      const u = parseUrl(file, finalUrl.href, true);
      if (u) {
        if (/^\/self\/data\/[A-Za-z0-9_-]+\.mp4$/i.test(u.pathname)) {
          return { url: u.href, kind: 'media', format: 'progressive', label: '原畫', headers: { Referer: detailHref, 'User-Agent': UA } };
        }
        const stream = streamForMediaUrl(u, detailHref);
        if (stream) return stream;
      }
    }
    return null;
  }

  return {
    endpoints: { list() { return [{ id: 'main', label: '主站', url: BASE + '/' }]; } },

    home: {
      async getSections(params, ctx) {
        const sections = [];
        for (let i = 0; i < FEEDS.length; i++) {
          const feed = FEEDS[i];
          const page = await listFeed(feed, 1, ctx);
          if (page.items.length) {
            sections.push({ id: feed.key, title: feed.label, layout: 'grid', imageAspect: 'landscape', items: page.items.slice(0, 12) });
          }
        }
        return { items: sections, next: null };
      },
      async listSection(params, ctx) {
        const feed = findFeed(params && params.sectionId);
        if (!feed) fail('INVALID_ARGUMENT', '未知分區');
        return listFeed(feed, pageOf(params && params.cursor), ctx);
      },
    },

    catalog: {
      async getCategories() {
        return FEEDS.map(function (f) { return { id: f.key, label: f.label }; });
      },
      async list(params, ctx) {
        const feed = findFeed(params && params.categoryId) || FEEDS[0];
        return listFeed(feed, pageOf(params && params.cursor), ctx);
      },
    },

    search: {
      getFilters() {
        return [{
          id: 'sort',
          label: '排序',
          options: [
            { id: 'latest', label: '最新' },
            { id: 'most-viewed', label: '熱門' },
            { id: 'longest', label: '最長' },
          ],
        }];
      },
      async search(params, ctx) {
        const keyword = text(params && params.query).trim().slice(0, 80);
        if (!keyword) return { items: [], next: null };
        let sort = 'latest';
        const raw = params && params.filters && params.filters.sort;
        if (Array.isArray(raw) && raw.length) sort = text(raw[0]);
        else if (typeof raw === 'string' && raw) sort = raw;
        if (!SORTS.includes(sort)) fail('INVALID_ARGUMENT', '排序參數無效');
        return searchFeed(keyword, sort, pageOf(params && params.cursor), ctx);
      },
    },

    media: {
      async getDetail(params, ctx) {
        const id = text(params && params.id);
        const url = detailUrl(id);
        const html = await fetchHtml(url, ctx, { notFound: true });
        const detail = parseDetail(html);
        if (!detail) fail('NOT_FOUND', '錄播不存在');
        const item = {
          id: id,
          title: detail.title,
          type: 'movie',
          playlists: [{ id: 'main', label: '預設', episodes: [{ id: id, index: 1, episodeNumber: 1, label: '播放', title: detail.title }] }],
        };
        if (detail.cover) item.cover = detail.cover;
        if (detail.description) item.description = detail.description;
        if (detail.tags.length) item.tags = detail.tags;
        return item;
      },

      async resolvePlayback(params, ctx) {
        const id = text(params && (params.episodeId || params.mediaId || params.id));
        const url = detailUrl(id);
        const refresh = !!(params && params.reason === 'refresh');
        const html = await fetchHtml(url, ctx, {
          notFound: true,
          cache: refresh ? { ttlSec: 0, staleIfErrorSec: 0 } : { ttlSec: 300, staleIfErrorSec: 86400 },
        });
        const streams = [];
        const seen = new Set();
        function add(stream) {
          if (!stream || seen.has(stream.url)) return;
          seen.add(stream.url);
          streams.push(stream);
        }
        add(directVideo(html, url));
        const embeds = embedCandidates(html);
        for (let i = 0; i < embeds.length; i++) {
          const stream = await resolveEmbed(embeds[i], url, ctx);
          if (stream) add(stream);
        }
        if (!streams.length) fail('UNSUPPORTED', '錄播暫無可用播放位址');
        return { streams: streams };
      },

      matchUrl(params) {
        const raw = params && params.url;
        if (!raw) return null;
        let u;
        try { u = new URL(raw); } catch (e) { return null; }
        if (u.protocol !== 'https:' || !SITE_HOST.test(u.hostname)) return null;
        const m = /^\/video\/([^/]+)\/?$/.exec(u.pathname);
        if (!m || !ID_PATTERN.test(m[1])) return null;
        return { mediaId: m[1], episodeId: m[1] };
      },
    },
  };
}
