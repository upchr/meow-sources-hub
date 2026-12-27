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
  category: 'adult-anime',
  mature: true,
  updateUrl: 'https://raw.githubusercontent.com/davncl-star/hghub-hongguo-plugins/main/dist/hentaihaven.js',
  id: 'zhenguojian.hentaihaven', name: 'HentaiHaven', version: '0.6.22', protocol: 1, kind: 'source',
  description: '裏番目錄、搜尋與 HLS 播放',
  homepage: 'https://hentaihaven.xxx/',
  defaultHeaders: { Referer: 'https://hentaihaven.xxx/' },
  timeouts: { read: 30, playback: 60 },
  linkDomains: ['hentaihaven.xxx'],
  network: { mode: 'native', vpnHint: true }
};

const BASE = 'https://hentaihaven.xxx';
const API = BASE + '/api/manga/';
const IMAGE = 'https://img.hentaihaven.xxx/';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Safari/537.36';
const PAGE_SIZE = 20;
const SLUG = /^[a-z0-9-]{1,240}$/;
const SORTS = { trending: { trending_period: 'monthly' }, latest: { orderby: 'date', order: 'desc' } };

function text(value) { return typeof value === 'string' ? value : value == null ? '' : String(value); }
function truncate(value, limit) { const out = text(value).trim(); return out.length > limit ? out.slice(0, limit - 1) + '…' : out; }
function mediaID(slug) { return 'hentaihaven:' + slug; }
function parseMediaID(value) {
  const match = /^hentaihaven:([a-z0-9-]{1,240})(?::(\d+))?$/.exec(text(value));
  if (!match) return null;
  const part = Number(match[2] || 1);
  return { slug: match[1], part: Number.isInteger(part) && part > 0 ? part : 1 };
}
function absUrl(href) {
  const raw = text(href).trim();
  if (!raw) return '';
  if (/^https?:\/\//i.test(raw)) return raw;
  if (raw.startsWith('//')) return 'https:' + raw;
  return BASE + (raw.startsWith('/') ? raw : '/' + raw);
}
function cover(value) {
  const url = absUrl(value);
  return /^https?:\/\//i.test(url) ? { url: stableImageRef(url) } : undefined;
}
function query(params) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params || {})) if (value !== undefined && value !== null && value !== '') search.set(key, String(value));
  return search.toString();
}

export default function createPlugin(hg) {
  function fail(code, message, options) { throw new hg.PluginError(code, message, options); }
  function cancelled(ctx) { if (ctx && ctx.signal && ctx.signal.aborted) fail('CANCELLED', '請求已取消'); }

  async function fetchText(url, ctx, options) {
    cancelled(ctx);
    const settings = options || {};
    const response = await hg.http.fetch({
      url, method: 'GET', headers: Object.assign({ 'User-Agent': UA, Referer: BASE + '/' }, settings.headers || {}),
      responseType: 'text', signal: ctx && ctx.signal, timeoutMs: settings.timeoutMs || 28000,
      maxBytes: settings.maxBytes || 6 * 1024 * 1024, retry: settings.retry == null ? 1 : settings.retry, credentials: 'omit'
    });
    const body = text(response.data);
    if (!response.ok) {
      const challenged = response.status === 403 || /just a moment|cf-challenge|challenge-platform/i.test(body.slice(0, 4000));
      if (challenged) fail('INTERACTION_REQUIRED', 'HentaiHaven 需要人機驗證，請在瀏覽器完成後重試', { details: { status: response.status } });
      if (response.status === 404) fail('NOT_FOUND', '內容不存在', { details: { status: 404 } });
      if (response.status === 429) fail('RATE_LIMITED', '請求過於頻繁', { details: { status: 429 } });
      fail('UPSTREAM_ERROR', 'HentaiHaven 請求失敗', { details: { status: response.status } });
    }
    if (/<title>\s*Just a moment\.\.\./i.test(body.slice(0, 3000))) fail('INTERACTION_REQUIRED', 'HentaiHaven 需要人機驗證，請在瀏覽器完成後重試');
    return body;
  }

  async function api(params, ctx) {
    const suffix = query(params);
    const body = await fetchText(API + (suffix ? '?' + suffix : ''), ctx, { headers: { Accept: 'application/json' } });
    let data;
    try { data = JSON.parse(body); } catch { fail('UPSTREAM_CHANGED', 'HentaiHaven 返回的資料無效'); }
    if (!Array.isArray(data && data.data)) fail('UPSTREAM_CHANGED', 'HentaiHaven 返回的資料無效');
    return data.data;
  }

  function item(row) {
    const slug = text(row && row.slug).trim();
    const title = truncate(row && row.title && (row.title.rendered || row.title), 256);
    if (!SLUG.test(slug) || !title) return null;
    const result = { id: mediaID(slug), title, type: 'video' };
    const thumb = text(row.meta && row.meta.vraven_remote_thumbnail).trim();
    if (thumb) result.cover = cover(IMAGE + thumb.replace(/^\/+/, ''));
    const time = Date.parse(text(row.date));
    if (Number.isFinite(time)) result.publishedAt = time;
    return result;
  }

  function pageOf(cursor) {
    if (cursor == null || cursor === '') return 1;
    const raw = text(cursor);
    if (!/^\d{1,6}$/.test(raw) || Number(raw) < 1) fail('INVALID_ARGUMENT', '分頁游標無效');
    return Number(raw);
  }

  async function listing(kind, cursor, keyword, ctx) {
    const page = pageOf(cursor);
    const params = Object.assign({ per_page: PAGE_SIZE, page }, SORTS[kind] || SORTS.trending);
    if (keyword !== undefined) params.search = truncate(keyword, 100);
    const rows = await api(params, ctx);
    return { items: rows.map(item).filter(Boolean), next: rows.length >= PAGE_SIZE ? String(page + 1) : null };
  }

  function watchUrl(slug) { return BASE + '/watch/' + slug + '/'; }

  async function readDetail(rawID, ctx) {
    const parsed = typeof rawID === 'string' && rawID.startsWith('hentaihaven:') ? parseMediaID(rawID) : { slug: text(rawID).trim(), part: 1 };
    if (!parsed || !SLUG.test(parsed.slug)) fail('INVALID_ARGUMENT', '作品編號無效');
    const url = watchUrl(parsed.slug);
    const html = await fetchText(url, ctx);
    const doc = hg.html.parse(html);
    const titleEl = doc.first('h1') || doc.first('.entry-title');
    const title = truncate(titleEl ? titleEl.text() : '', 256) || parsed.slug;
    const meta = doc.first('meta[property="og:image"]');
    const episodes = [], seen = new Set();
    for (const anchor of doc.select('a[href*="/watch/' + parsed.slug + '/episode-"]')) {
      const href = absUrl(anchor.attr('href'));
      const match = /\/episode-(\d+)\/?/.exec(href);
      if (!match || seen.has(match[1])) continue;
      seen.add(match[1]);
      episodes.push({ id: match[1], title: '第 ' + match[1] + ' 集', url: href });
    }
    episodes.sort((a, b) => Number(a.id) - Number(b.id));
    return { slug: parsed.slug, part: parsed.part, url, title, cover: meta ? absUrl(meta.attr('content')) : '', episodes };
  }

  function videoUrls(doc) {
    const out = [];
    function visit(value) {
      if (!value || typeof value !== 'object') return;
      if (value['@type'] === 'VideoObject' && typeof value.contentUrl === 'string') out.push(value.contentUrl);
      if (Array.isArray(value)) value.forEach(visit);
      if (Array.isArray(value['@graph'])) value['@graph'].forEach(visit);
    }
    for (const script of doc.select('script[type="application/ld+json"]')) {
      try { visit(JSON.parse(text(script.text()))); } catch { /* 忽略壞掉的 JSON-LD */ }
    }
    return out;
  }

  return {
    endpoints: { list() { return [{ id: 'main', label: '主站', url: BASE }]; } },

    home: {
      async getSections(params, ctx) {
        const [trending, latest] = await Promise.all([listing('trending', '', undefined, ctx), listing('latest', '', undefined, ctx)]);
        const sections = [];
        if (trending.items.length) sections.push({ id: 'trending', title: '熱門', layout: 'row', imageAspect: 'landscape', more: true, items: trending.items.slice(0, 12) });
        if (latest.items.length) sections.push({ id: 'latest', title: '最新', layout: 'row', imageAspect: 'landscape', more: true, items: latest.items.slice(0, 12) });
        return { items: sections, next: null };
      },
      async listSection({ sectionId, cursor }, ctx) {
        if (!SORTS[sectionId]) fail('INVALID_ARGUMENT', '未知分區');
        return listing(sectionId, cursor, undefined, ctx);
      }
    },

    catalog: {
      async getCategories() { return [{ id: 'trending', label: '熱門' }, { id: 'latest', label: '最新' }]; },
      async getFilters() { return { filters: [], sorts: [] }; },
      async list({ categoryId, cursor }, ctx) {
        const kind = categoryId || 'trending';
        if (!SORTS[kind]) fail('INVALID_ARGUMENT', '未知分類');
        return listing(kind, cursor, undefined, ctx);
      }
    },

    search: {
      async search({ query, cursor }, ctx) {
        const keyword = truncate(query, 100).trim();
        if (!keyword) return { items: [], next: null };
        return listing('trending', cursor, keyword, ctx);
      }
    },

    media: {
      async getDetail({ id }, ctx) {
        const row = await readDetail(id, ctx);
        const detail = {
          id: mediaID(row.slug), title: row.title, type: 'video', category: '裏番',
          description: row.episodes.length ? '共 ' + row.episodes.length + ' 集' : '',
          playlistMode: 'episodes',
          playlists: [{
            id: 'main', label: '播放', kind: 'main',
            episodes: (row.episodes.length ? row.episodes : [{ id: '1', title: '第 1 集', url: row.url }]).map((ep, index) => ({
              id: mediaID(row.slug) + ':' + ep.id, index: index + 1, title: ep.title
            }))
          }],
          episodeCount: row.episodes.length || 1
        };
        const pic = cover(row.cover);
        if (pic) detail.cover = pic;
        return detail;
      },

      async resolvePlayback({ episodeId }, ctx) {
        const parsed = parseMediaID(episodeId);
        if (!parsed) fail('INVALID_ARGUMENT', 'HentaiHaven 分集 ID 無效');
        const row = await readDetail(mediaID(parsed.slug), ctx);
        const episode = row.episodes.find(ep => Number(ep.id) === parsed.part) || row.episodes[0] || { id: '1', title: '第 1 集', url: row.url };
        const html = await fetchText(episode.url, ctx);
        const doc = hg.html.parse(html);
        const url = videoUrls(doc).map(value => { try { return new URL(String(value).trim(), episode.url); } catch { return null; } })
          .find(candidate => candidate && candidate.protocol === 'https:' && /\.m3u8$/i.test(candidate.pathname));
        if (!url) fail('UNSUPPORTED', '此分集沒有可用 HLS');
        const headers = { Referer: episode.url, 'User-Agent': UA };
        return {
          streams: [{
            url: url.href, kind: 'media', format: 'hls', label: episode.title, preferred: true, headers,
            transforms: { playlist: { type: 'plugin', name: 'hh-master' } }
          }],
          expiresAt: Date.now() + 3600000
        };
      },

      matchUrl({ url }) {
        try {
          const parsed = new URL(url);
          if (!/^(?:www\.)?hentaihaven\.xxx$/.test(parsed.hostname)) return null;
          const match = /^\/watch\/([a-z0-9-]{1,240})(?:\/|$)/.exec(parsed.pathname);
          return match ? { mediaId: mediaID(match[1]) } : null;
        } catch { return null; }
      }
    },

    transformResource({ kind, name, data, state }) {
      if (kind !== 'playlist' || name !== 'hh-master') return { data };
      const playlist = new TextDecoder().decode(data);
      if (!playlist.includes('#EXT-X-STREAM-INF')) return { data };
      // 上游的字幕軌會讓整個 HLS 工作階段在裝置上載入失敗；只保留影音。
      const out = playlist.split(/\r?\n/)
        .filter(line => !/^#EXT-X-MEDIA:.*TYPE=SUBTITLES/i.test(line))
        .join('\n')
        .replace(/,SUBTITLES="[^"]*"/gi, '');
      return { data: new TextEncoder().encode(out), contentType: 'application/vnd.apple.mpegurl' };
    }
  };
}
