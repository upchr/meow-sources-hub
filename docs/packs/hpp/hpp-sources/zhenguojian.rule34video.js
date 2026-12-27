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
  updateUrl: 'https://raw.githubusercontent.com/davncl-star/hghub-hongguo-plugins/main/dist/rule34video.js',
  id: 'zhenguojian.rule34video', name: 'Rule34Video', version: '0.6.22', protocol: 1, kind: 'source',
  description: '同人動畫與遊戲角色短片；排行、分類、搜尋與多畫質 MP4 播放',
  homepage: 'https://rule34video.com',
  defaultHeaders: { Referer: 'https://rule34video.com/' },
  timeouts: { read: 25, playback: 45 },
  linkDomains: ['rule34video.com', 'www.rule34video.com'],
  network: { mode: 'native', vpnHint: true }
};

const BASE = 'https://rule34video.com';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Safari/537.36';
const VIDEO_PATH = /^\/video\/\d{1,12}\/[a-z0-9-]{1,240}$/;
const SORTS = ['', 'post_date', 'video_viewed', 'rating', 'duration'];
const BLOCK_LIST = 'custom_list_videos_most_recent_videos';
const BLOCK_SEARCH = 'custom_list_videos_videos_list_search';

function text(value) { return typeof value === 'string' ? value : value == null ? '' : String(value); }

export default function createPlugin(hg) {
  function origin() {
    const current = hg.endpoint && hg.endpoint.current;
    const url = current && typeof current.url === 'string' && current.url ? current.url.replace(/\/+$/, '') : BASE;
    return url || BASE;
  }
  function headers(referer) { return { 'User-Agent': UA, Referer: referer || origin() + '/' }; }
  function fail(code, message) { throw new hg.PluginError(code, message); }

  async function fetchText(url, ctx, referer) {
    const res = await hg.http.fetch({
      url, headers: headers(referer), responseType: 'text', timeoutMs: 20000, retry: 1, maxBytes: 8 * 1024 * 1024,
      signal: ctx && ctx.signal, credentials: 'omit', cache: { ttlSec: 300, staleIfErrorSec: 86400 }
    });
    if (!res.ok) fail('UPSTREAM_ERROR', '頁面暫時不可用（HTTP ' + res.status + '）');
    return text(res.data);
  }

  function absUrl(href) {
    const raw = text(href).trim();
    if (!raw) return '';
    if (/^https?:\/\//i.test(raw)) return raw;
    if (raw.startsWith('//')) return 'https:' + raw;
    return origin() + (raw.startsWith('/') ? raw : '/' + raw);
  }

  function mediaIdOf(href) {
    try {
      const path = new URL(absUrl(href)).pathname.replace(/\/+$/, '');
      return VIDEO_PATH.test(path) ? path : '';
    } catch { return ''; }
  }

  function cover(value) {
    const url = absUrl(value);
    return url ? { url: stableImageRef(url) } : undefined;
  }

  function parseCards(doc) {
    const items = [], seen = new Set();
    for (const a of doc.select('a.th[href]')) {
      const id = mediaIdOf(a.attr('href'));
      if (!id || seen.has(id)) continue;
      const titleEl = a.first('.thumb_title');
      const title = (text(titleEl ? titleEl.text() : '') || text(a.attr('title'))).trim();
      if (!title) continue;
      const img = a.first('img');
      const src = img ? img.attr('data-rd-src') || img.attr('data-src') || img.attr('src') || img.attr('data-rd-jpg') : '';
      const item = { id, title, type: 'movie' };
      const pic = cover(src);
      if (pic) item.cover = pic;
      const timeEl = a.first('.time');
      const duration = text(timeEl ? timeEl.text() : '').trim();
      if (duration) item.badge = duration;
      seen.add(id);
      items.push(item);
    }
    return items;
  }

  function pageOf(cursor) {
    if (cursor == null || cursor === '') return 1;
    const raw = text(cursor);
    if (!/^\d{1,6}$/.test(raw) || Number(raw) < 1) fail('INVALID_ARGUMENT', '分頁游標無效');
    return Number(raw);
  }

  function parseParameters(raw) {
    const params = new URLSearchParams();
    for (const part of text(raw).split(';')) {
      const index = part.indexOf(':');
      if (index < 1) continue;
      for (const key of part.slice(0, index).split('+')) params.set(key, part.slice(index + 1));
    }
    return params;
  }

  function nextPage(doc, page, keyword, sort) {
    const block = keyword === undefined ? BLOCK_LIST : BLOCK_SEARCH;
    for (const a of doc.select('.pagination a[data-parameters]')) {
      if (text(a.attr('data-block-id')) !== block) continue;
      const params = parseParameters(a.attr('data-parameters'));
      if (Number(params.get('from_videos') || params.get('from')) !== page + 1) continue;
      if (keyword !== undefined && params.get('q') !== keyword) continue;
      if ((params.get('sort_by') || '') !== sort) continue;
      return true;
    }
    return false;
  }

  function listingUrl(page, keyword, sort) {
    if (page === 1) {
      if (keyword !== undefined) return origin() + '/search/?q=' + encodeURIComponent(keyword) + (sort ? '&sort_by=' + sort : '');
      return origin() + (sort === 'post_date' ? '/latest-updates' : '/?sort_by=' + (sort || 'rating'));
    }
    const url = new URL(origin() + (keyword !== undefined ? '/search/' : '/'));
    url.searchParams.set('mode', 'async');
    url.searchParams.set('function', 'get_block');
    url.searchParams.set('block_id', keyword === undefined ? BLOCK_LIST : BLOCK_SEARCH);
    if (keyword !== undefined) url.searchParams.set('q', keyword);
    if (sort) url.searchParams.set('sort_by', sort);
    else if (keyword === undefined) url.searchParams.set('sort_by', 'rating');
    url.searchParams.set('from', String(page).padStart(2, '0'));
    return url.href;
  }

  async function listing(params, keyword, defaultSort, ctx) {
    const page = pageOf(params && params.cursor);
    const sort = text(params && params.filters && params.filters.sort) || defaultSort || '';
    if (!SORTS.includes(sort)) fail('INVALID_ARGUMENT', '排序參數無效');
    const html = await fetchText(listingUrl(page, keyword, sort), ctx);
    const doc = hg.html.parse(html);
    return { items: parseCards(doc), next: nextPage(doc, page, keyword, sort) ? String(page + 1) : null };
  }

  function parseFlashvars(html, key) {
    const match = new RegExp('\\b' + key + ":\\s*'([^']*)'").exec(html);
    return match ? match[1].split(',').map(x => x.trim()).filter(Boolean) : [];
  }

  return {
    endpoints: {
      list() { return [{ id: 'main', label: '主站', url: BASE }]; }
    },

    home: {
      async getSections(params, ctx) {
        const rating = await listing({}, undefined, 'rating', ctx);
        const latest = await listing({}, undefined, 'post_date', ctx);
        return { items: [
          { id: 'rating', title: '排行', layout: 'grid', items: rating.items },
          { id: 'latest', title: '最新', layout: 'grid', items: latest.items }
        ], next: null };
      }
    },

    catalog: {
      async getCategories() {
        return [
          { id: 'rating', label: '排行' },
          { id: 'latest', label: '最新' }
        ];
      },
      async list(params, ctx) {
        const key = text(params && params.categoryId) || 'rating';
        if (key === 'rating') return listing(params, undefined, 'rating', ctx);
        if (key === 'latest') return listing(params, undefined, 'post_date', ctx);
        fail('INVALID_ARGUMENT', '未知分類');
      }
    },

    search: {
      async search(params, ctx) {
        const keyword = text(params && params.query).trim();
        if (!keyword) return { items: [], next: null };
        return listing(params, keyword, '', ctx);
      }
    },

    media: {
      async getDetail(params, ctx) {
        const id = text(params && params.id).replace(/\/+$/, '');
        if (!VIDEO_PATH.test(id)) fail('INVALID_ARGUMENT', '作品地址無效');
        const url = origin() + id + '/';
        const html = await fetchText(url, ctx);
        const doc = hg.html.parse(html);
        const titleEl = doc.first('h1.title_video') || doc.first('h1');
        const title = text(titleEl ? titleEl.text() : '').trim();
        if (!title) fail('NOT_FOUND', '影片不存在');
        const metaImage = doc.first('meta[property="og:image"]');
        let coverUrl = (metaImage && metaImage.attr('content')) || '';
        if (!coverUrl) {
          for (const script of doc.select('script[type="application/ld+json"]')) {
            try {
              const data = JSON.parse(text(script.text()));
              if (data && data['@type'] === 'VideoObject') {
                coverUrl = Array.isArray(data.thumbnailUrl) ? data.thumbnailUrl[0] : data.thumbnailUrl;
                break;
              }
            } catch (_) {}
          }
        }
        const tags = [...new Set([...parseFlashvars(html, 'video_categories'), ...parseFlashvars(html, 'video_tags')])].slice(0, 40);
        const detail = {
          id, title, type: 'movie',
          playlists: [{ id: 'main', label: '預設', episodes: [{ id, index: 1, episodeNumber: 1, label: '播放' }] }]
        };
        const pic = cover(coverUrl);
        if (pic) detail.cover = pic;
        if (tags.length) detail.tags = tags;
        return detail;
      },

      async resolvePlayback(params, ctx) {
        const id = text(params && params.episodeId).replace(/\/+$/, '');
        if (!VIDEO_PATH.test(id)) fail('INVALID_ARGUMENT', '缺少分集 ID');
        const referer = origin() + id + '/';
        const html = await fetchText(referer, ctx, referer);
        const values = new Map();
        for (const match of html.matchAll(/\b(video_(?:alt_)?url\d*(?:_text)?):\s*['"]([^'"]+)['"]/g)) values.set(match[1], match[2]);
        const streams = [], seen = new Set();
        for (const [key, value] of values) {
          if (key.endsWith('_text')) continue;
          const rawQuality = text(values.get(key + '_text')).trim().toLowerCase();
          const thousands = /^(\d+)k$/.exec(rawQuality);
          const height = thousands ? Number(thousands[1]) * 540 : parseInt(rawQuality, 10);
          if (!Number.isInteger(height) || height < 1 || height > 4320 || seen.has(height)) continue;
          let url;
          try { url = new URL(value, referer); } catch (_) { continue; }
          if (!/\/get_file\/.+\.mp4\/?$/i.test(url.pathname)) continue;
          seen.add(height);
          streams.push({ url: url.href, kind: 'media', format: 'progressive', label: height + 'P', height, headers: headers(referer) });
        }
        streams.sort((a, b) => b.height - a.height);
        if (!streams.length) fail('UNSUPPORTED', '此影片沒有可用的 MP4 畫質');
        return { streams };
      },

      matchUrl(params) {
        const raw = params && params.url;
        if (!raw) return null;
        try {
          const url = new URL(raw);
          if (!/(^|\.)rule34video\.com$/i.test(url.hostname)) return null;
          const path = url.pathname.replace(/\/+$/, '');
          return VIDEO_PATH.test(path) ? { mediaId: path } : null;
        } catch (_) { return null; }
      }
    }
  };
}
