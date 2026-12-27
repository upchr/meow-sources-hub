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
  updateUrl: 'https://raw.githubusercontent.com/davncl-star/hghub-hongguo-plugins/main/dist/popkontv_shortvideo.js',
  id: 'zhenguojian.popkontvshortvideo',
  name: 'PopkonTV 短视频',
  version: '0.6.22',
  protocol: 1,
  description: '韓國主播、偶像、直播精華短片，CLIP 熱門與最新排行。',
  author: 'CoderL98/hghub-plugins (adapted)',
  kind: 'source',
  linkDomains: ['popkontv.com', 'www.popkontv.com'],
  timeouts: { read: 20, playback: 30 },
  homepage: 'https://www.popkontv.com/clip',
};

const BASE = 'https://www.popkontv.com';
const API = BASE + '/api/proxy/vod/v1';
const UA = 'Mozilla/5.0 (Linux; Android 10) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/117.0.0.0 Mobile Safari/537.36';
const PAGE_SIZE = 20;
const FEEDS = [
  { key: 'popular', label: '熱門', sortType: 2 },
  { key: 'latest', label: '最新', sortType: 4 },
  { key: 'views', label: '觀看最多', sortType: 1 },
];

export default function (hg) {
  function fail(code, message, extra) {
    throw new hg.PluginError(code, message, extra);
  }

  function pageOf(cursor) {
    const n = parseInt(cursor || '1', 10);
    return Number.isFinite(n) && n > 0 ? n : 1;
  }

  function findFeed(key) {
    for (let i = 0; i < FEEDS.length; i++) if (FEEDS[i].key === key) return FEEDS[i];
    return null;
  }

  function encURL(value) {
    if (!value) return '';
    let u;
    try { u = new URL(String(value)); } catch (e) { return ''; }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return '';
    // 檔名含韓文與空格，交給 URL 正規化編碼；主機由站方 CDN 提供，不限定固定網域。
    return u.href;
  }

  function tagsOf(v) {
    if (Array.isArray(v)) {
      return v.filter(function (x) { return typeof x === 'string'; }).map(function (x) { return x.trim(); }).filter(Boolean);
    }
    return [];
  }

  function itemOf(row) {
    if (!row || typeof row !== 'object') return null;
    const id = String(row.idx || '').trim();
    const title = String(row.vodTitle || '').trim();
    if (!/^[1-9]\d{0,8}$/.test(id) || !title) return null;
    const item = { id: id, title: title, type: 'short' };
    const cover = encURL(row.thumbnailUrl);
    if (cover) item.cover = cover;
    const tags = tagsOf(row.hashTags);
    if (tags.length) item.tags = tags;
    const views = Number(row.viewCnt);
    if (Number.isFinite(views) && views > 0) item.stats = { plays: views };
    item.entryEpisodeId = id;
    return item;
  }

  async function api(path, body, ctx, label) {
    const res = await hg.http.fetch({
      url: API + path,
      method: 'POST',
      headers: { 'User-Agent': UA, 'Content-Type': 'application/json', Origin: BASE, Referer: BASE + '/' },
      body: JSON.stringify(Object.assign({ partnerCode: 'P-00001', signId: '' }, body)),
      timeoutMs: 15000,
      retry: 1,
      signal: ctx && ctx.signal,
      credentials: 'omit',
      cache: { ttlSec: path === '/detail' ? 60 : 300, staleIfErrorSec: path === '/detail' ? 0 : 86400 },
    });
    if (!res.ok) fail('UPSTREAM_ERROR', (label || '請求') + '暫時不可用（HTTP ' + res.status + '）');
    let data = res.data;
    if (typeof data === 'string') {
      try { data = JSON.parse(data); } catch (e) { fail('UPSTREAM_CHANGED', (label || '請求') + '返回資料無效'); }
    }
    if (!data || typeof data !== 'object') fail('UPSTREAM_CHANGED', (label || '請求') + '返回資料無效');
    if (data.statusCd !== 'S2000') fail('UPSTREAM_CHANGED', (label || '請求') + '返回資料無效');
    if (!data.data || typeof data.data !== 'object') fail('UPSTREAM_CHANGED', (label || '請求') + '返回資料無效');
    return data.data;
  }

  async function listClip(feed, page, ctx) {
    const data = await api('/list', {
      category: 1, groupCode: 20, pageNum: page, pageSize: PAGE_SIZE, sortType: feed.sortType,
    }, ctx, '列表');
    if (!Array.isArray(data.vodList)) fail('UPSTREAM_CHANGED', '列表返回結構已變化');
    const total = Number(data.totalCnt);
    if (!Number.isFinite(total) || total < 0) fail('UPSTREAM_CHANGED', '列表返回結構已變化');
    const items = [];
    for (let i = 0; i < data.vodList.length; i++) {
      const it = itemOf(data.vodList[i]);
      if (it) items.push(it);
    }
    const next = data.vodList.length && page * PAGE_SIZE < total ? String(page + 1) : null;
    return { items: items, next: next };
  }

  async function metadata(id, ctx) {
    if (!/^[1-9]\d{0,8}$/.test(id)) fail('INVALID_ARGUMENT', '影片 ID 無效');
    const data = await api('/detail', { idx: Number(id) }, ctx, '詳情');
    if (String(data.pk_code) !== id || !data.vodTitle) fail('NOT_FOUND', '影片不存在');
    return data;
  }

  function playbackOf(d) {
    let raw = String(d.vodAddress || '').trim();
    if (raw.indexOf('//') === 0) raw = 'https:' + raw;
    let u;
    try { u = new URL(raw, BASE); } catch (e) { fail('UPSTREAM_CHANGED', '影片位址無效'); }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') fail('UPSTREAM_CHANGED', '影片位址無效');
    if (!/\.(mp4|m4v|mov|webm)$/i.test(u.pathname)) fail('UPSTREAM_CHANGED', '影片位址格式不支援');
    return {
      streams: [{
        url: u.href,
        kind: 'media',
        format: 'progressive',
        label: '原畫',
        headers: { Referer: BASE + '/', 'User-Agent': UA },
      }],
    };
  }

  return {
    endpoints: { list() { return [{ id: 'main', label: '主站', url: BASE + '/' }]; } },

    home: {
      async getSections(params, ctx) {
        const sections = [];
        for (let i = 0; i < FEEDS.length; i++) {
          const feed = FEEDS[i];
          const page = await listClip(feed, 1, ctx);
          if (page.items.length) {
            sections.push({ id: feed.key, title: feed.label, layout: 'grid', imageAspect: 'portrait', items: page.items.slice(0, 12) });
          }
        }
        return { items: sections, next: null };
      },
      async listSection(params, ctx) {
        const feed = findFeed(params && params.sectionId);
        if (!feed) fail('INVALID_ARGUMENT', '未知分區');
        return listClip(feed, pageOf(params && params.cursor), ctx);
      },
    },

    catalog: {
      async getCategories() {
        return FEEDS.map(function (f) { return { id: f.key, label: f.label }; });
      },
      async list(params, ctx) {
        const feed = findFeed(params && params.categoryId) || FEEDS[0];
        return listClip(feed, pageOf(params && params.cursor), ctx);
      },
    },

    media: {
      async getDetail(params, ctx) {
        const id = String((params && params.id) || '');
        const d = await metadata(id, ctx);
        const item = {
          id: id,
          title: String(d.vodTitle),
          type: 'short',
          playlists: [{ id: 'main', label: '預設', episodes: [{ id: id, index: 1, episodeNumber: 1, label: '播放', title: String(d.vodTitle) }] }],
        };
        const cover = encURL(d.vodPoster || d.thumbnailUrl);
        if (cover) item.cover = cover;
        const desc = String(d.contentTxt || '').trim();
        if (desc) item.description = desc;
        const tags = tagsOf(d.hashTags);
        if (tags.length) item.tags = tags;
        const nick = String(d.nickName || '').trim();
        if (nick) item.author = { id: String(d.cast_signid || nick), name: nick };
        const views = Number(d.viewCnt);
        if (Number.isFinite(views) && views > 0) item.stats = { plays: views };
        return item;
      },

      async resolvePlayback(params, ctx) {
        const id = String((params && params.episodeId) || (params && params.id) || '');
        if (!id) fail('INVALID_ARGUMENT', '缺少影片 ID');
        const d = await metadata(id, ctx);
        return playbackOf(d);
      },
    },
  };
}