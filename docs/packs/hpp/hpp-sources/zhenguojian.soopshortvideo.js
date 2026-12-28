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
  updateUrl: 'https://raw.githubusercontent.com/davncl-star/hghub-hongguo-plugins/main/dist/soop_shortvideo.js',
  id: 'zhenguojian.soopshortvideo',
  name: 'SOOP 短视频',
  version: '0.6.22',
  protocol: 1,
  description: '韓國性感舞蹈、比基尼、內衣、性感女cam 短影片，依原站標籤篩選。',
  author: 'CoderL98/hghub-plugins (adapted)',
  kind: 'source',
  linkDomains: ['vod.sooplive.co.kr', 'sooplive.co.kr', 'sooplive.com', 'api.m.sooplive.co.kr'],
  timeouts: { read: 20, playback: 30 },
  homepage: 'https://vod.sooplive.co.kr/',
};

const VOD = 'https://vod.sooplive.co.kr/player/';
const UA = 'Mozilla/5.0 (Linux; Android 10) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/117.0.0.0 Mobile Safari/537.36';
const FILE_TYPE = 'CATCH';
const SCAN_PAGES = 5;
const FEEDS = [
  { key: 'sexyDance', label: '性感舞蹈', query: '섹시댄스', hashSearch: true },
  { key: 'bikini', label: '比基尼', query: '비키니', hashSearch: true },
  { key: 'lingerie', label: '內衣', query: '란제리', hashSearch: false },
  { key: 'sexyCam', label: '性感女cam', query: '섹시여캠', hashSearch: true },
];
const FOCUS_TAG = /^(?:섹시댄스|섹시여캠|섹시남캠|비키니|란제리)$/;
const CAM_TAG = /^(?:여캠|남캠|신입여캠|신입남캠)$/;

export default function (hg) {
  function fail(code, message, extra) {
    throw new hg.PluginError(code, message, extra);
  }

  function pageOf(cursor) {
    const n = parseInt(cursor || '1', 10);
    return Number.isFinite(n) && n > 0 ? n : 1;
  }

  function textOf(v) {
    if (Array.isArray(v)) return v.filter(function (x) { return typeof x === 'string'; }).map(function (x) { return x.trim(); });
    if (typeof v === 'string') {
      return v.split(/[,#\s]+/).map(function (x) { return x.replace(/^#/, '').trim(); }).filter(Boolean);
    }
    return [];
  }

  function matchesFocus(row, query) {
    if (!row || row.file_type !== FILE_TYPE) return false;
    const tags = textOf(row.hash_tags);
    const has = function (re) { return tags.some(function (t) { return re.test(t); }); };
    if (has(FOCUS_TAG)) return true;
    if (has(CAM_TAG) && has(/^섹시$/) && has(/^댄스$/)) return true;
    // 「란제리」等關鍵字在站方是標題搜尋（isHashSearch=0），命中列多半沒有對應標籤。
    const title = String(row.title || '');
    if (query) return title.includes(query);
    return /(?:섹시댄스|비키니|란제리|섹시여캠)/.test(title);
  }

  function blocked(row) {
    return Number(row.grade) >= 19 || !!row.ppv || row.ppv_yn === 'Y' ||
      Number(row.fan_flag) > 0 || Number(row.subs_flag) > 0 ||
      (row.auth && row.auth !== 'OPEN_ALL');
  }

  function coverOf(value) {
    if (!value) return '';
    let u;
    try { u = new URL(String(value)); } catch (e) { return ''; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    u.protocol = 'https:';
    return u.href;
  }

  function durationOf(row) {
    const ms = Number(row.total_file_duration != null ? row.total_file_duration : row.vod_duration);
    if (Number.isFinite(ms) && ms > 0) return Math.round(ms / 1000);
    const parts = String(row.duration || '').split(':');
    if (parts.length >= 2 && parts.every(function (x) { return /^\d+$/.test(x); })) {
      return parts.reduce(function (acc, x) { return acc * 60 + Number(x); }, 0);
    }
    return undefined;
  }

  function itemOf(row, query) {
    if (!matchesFocus(row, query) || blocked(row)) return null;
    const id = String(row.title_no || '');
    const title = String(row.title || '').trim();
    if (!/^[1-9]\d{0,11}$/.test(id) || !title) return null;
    const item = { id: id, title: title, type: 'short' };
    const cover = coverOf(row.thumbnail_path || row.mobile_thumbnail_path || row.thumbnail);
    if (cover) item.cover = cover;
    const nick = row.user_nick || row.original_user_nick;
    if (nick) { item.author = { id: String(row.user_id || nick), name: String(nick) }; }
    const tags = textOf(row.hash_tags);
    if (tags.length) item.tags = tags;
    const views = Number(row.view_cnt);
    if (Number.isFinite(views) && views > 0) item.stats = { plays: views };
    const dur = durationOf(row);
    if (dur) item.durationSec = dur;
    item.entryEpisodeId = id;
    return item;
  }

  async function requestJson(url, opts, ctx, label) {
    const o = opts || {};
    const headers = Object.assign({ 'User-Agent': UA, Referer: VOD }, o.headers || {});
    const req = {
      url: url,
      method: o.method || 'GET',
      headers: headers,
      timeoutMs: 15000,
      retry: 1,
      signal: ctx && ctx.signal,
      credentials: 'omit',
      cache: o.cache || { ttlSec: 300, staleIfErrorSec: 86400 },
    };
    if (o.form) {
      req.body = { form: o.form };
    }
    const res = await hg.http.fetch(req);
    if (!res.ok) fail('UPSTREAM_ERROR', (label || '請求') + '暫時不可用（HTTP ' + res.status + '）');
    let data = res.data;
    if (typeof data === 'string') {
      try { data = JSON.parse(data); } catch (e) { fail('UPSTREAM_CHANGED', (label || '請求') + '返回資料無效'); }
    }
    if (!data || typeof data !== 'object') fail('UPSTREAM_CHANGED', (label || '請求') + '返回資料無效');
    return data;
  }

  async function searchPage(query, page, hashSearch, ctx) {
    const url = 'https://sch.sooplive.co.kr/api.php' +
      '?l=DF&m=vodSearch&w=webk&isMobile=0&szType=json&c=UTF-8&v=5.0&tab=vod&isHashSearch=' + (hashSearch ? '1' : '0') +
      '&szKeyword=' + encodeURIComponent(query) +
      '&szFileType=' + encodeURIComponent(FILE_TYPE) +
      '&szTerm=1year&nPageNo=' + page + '&nListCnt=30&location=total_search&szOrder=view_cnt';
    const data = await requestJson(url, {}, ctx, '搜尋');
    if (Number(data.RESULT) !== 1 || !Array.isArray(data.DATA)) {
      fail('UPSTREAM_CHANGED', '搜尋返回結構已變化');
    }
    return data;
  }

  async function searchFeed(query, page, ctx, hashSearch) {
    const useHash = hashSearch !== false;
    const seen = new Set();
    let current = page;
    for (let scanned = 0; scanned < SCAN_PAGES; scanned++) {
      const data = await searchPage(query, current, useHash, ctx);
      const items = [];
      for (let i = 0; i < data.DATA.length; i++) {
        const it = itemOf(data.DATA[i], query);
        if (!it || seen.has(it.id)) continue;
        seen.add(it.id);
        items.push(it);
      }
      if (items.length || data.HAS_MORE_LIST !== true) {
        return { items: items, next: data.HAS_MORE_LIST === true ? String(current + 1) : null };
      }
      current += 1;
    }
    return { items: [], next: String(current) };
  }

  async function metadata(id, ctx) {
    if (!/^[1-9]\d{0,11}$/.test(id)) fail('INVALID_ARGUMENT', '影片 ID 無效');
    const data = await requestJson(
      'https://api.m.sooplive.co.kr/station/video/a/view',
      { method: 'POST', form: { nTitleNo: id, nApiLevel: '10' }, headers: { Referer: VOD + id }, cache: { ttlSec: 60, staleIfErrorSec: 0 } },
      ctx,
      '詳情',
    );
    const d = data.data;
    if (Number(d && d.code) === -6221) fail('NOT_FOUND', '影片不存在');
    if (Number(d && d.code) === -6205) fail('UPSTREAM_ERROR', '影片暫時無法播放');
    if (Number(data.result) !== 1 || !d || typeof d !== 'object') fail('UPSTREAM_CHANGED', '詳情返回資料無效');
    if (String(d.title_no) !== id) fail('NOT_FOUND', '影片不存在');
    if (!matchesFocus(d)) fail('UPSTREAM_CHANGED', '影片內容不符合本站源範圍');
    if (d.adult_status === 'notLogin' || d.sub_upload_type || d.is_paid || d.is_ppv) {
      fail('AUTH_REQUIRED', '影片需要原站認證或訂閱');
    }
    if (d.flag !== 'SUCCEED' || Number(d.is_public) !== 1) fail('UPSTREAM_CHANGED', '影片暫時無法播放');
    if (!d.title || !Array.isArray(d.files)) fail('UPSTREAM_CHANGED', '詳情返回資料無效');
    return d;
  }

  function partOf(data, episodeId) {
    const files = data.files;
    if (!files.length) fail('UPSTREAM_CHANGED', '影片沒有可播放檔案');
    const usable = files.filter(function (f) { return f && f.hide === 'N' && /^https?:\/\//.test(String(f.file || '')); });
    if (!usable.length) fail('UPSTREAM_CHANGED', '影片暫時無法播放');
    if (episodeId) {
      for (let i = 0; i < usable.length; i++) {
        const f = usable[i];
        const key = String(f.file_info_key || f.idx || '');
        const order = String(f.file_order);
        if (key === episodeId || order === episodeId) return f;
      }
      fail('NOT_FOUND', '找不到指定的影片分段');
    }
    let best = usable[0];
    for (let i = 1; i < usable.length; i++) {
      if (Number(usable[i].file_order) < Number(best.file_order)) best = usable[i];
    }
    return best;
  }

  return {
    endpoints: { list() { return [{ id: 'main', label: '主站', url: 'https://vod.sooplive.co.kr/' }]; } },

    home: {
      async getSections(params, ctx) {
        const sections = [];
        for (let i = 0; i < FEEDS.length; i++) {
          const feed = FEEDS[i];
          const page = await searchFeed(feed.query, 1, ctx, feed.hashSearch);
          if (page.items.length) {
            sections.push({ id: feed.key, title: feed.label, layout: 'grid', imageAspect: 'portrait', more: page.next !== null, items: page.items.slice(0, 12) });
          }
        }
        return { items: sections, next: null };
      },
      async listSection(params, ctx) {
        const feed = findFeed(params && params.sectionId);
        if (!feed) fail('INVALID_ARGUMENT', '未知分區');
        return searchFeed(feed.query, pageOf(params && params.cursor), ctx, feed.hashSearch);
      },
    },

    catalog: {
      async getCategories() {
        return FEEDS.map(function (f) { return { id: f.key, label: f.label }; });
      },
      async list(params, ctx) {
        const feed = findFeed(params && params.categoryId) || FEEDS[0];
        return searchFeed(feed.query, pageOf(params && params.cursor), ctx, feed.hashSearch);
      },
    },

    search: {
      async search(params, ctx) {
        const q = params && params.query ? String(params.query).trim() : '';
        if (!q) return { items: [], next: null };
        return searchFeed(q, pageOf(params && params.cursor), ctx, false);
      },
    },

    media: {
      async getDetail(params, ctx) {
        const id = String((params && params.id) || '');
        const d = await metadata(id, ctx);
        const part = partOf(d, null);
        const item = {
          id: id,
          title: String(d.title),
          type: 'short',
          playlists: [{ id: 'main', label: '預設', episodes: [{ id: id + ':' + String(part.file_info_key || part.idx), index: 1, episodeNumber: 1, label: '播放', title: String(d.title) }] }],
        };
        const cover = coverOf(d.thumb);
        if (cover) item.cover = cover;
        if (d.content) item.description = String(d.content);
        const tags = textOf(d.hash_tags || d.hashtags);
        if (tags.length) item.tags = tags;
        const nick = d.writer_nick || d.user_nick;
        if (nick) item.author = { id: String(d.writer_id || nick), name: String(nick) };
        const dur = durationOf(d);
        if (dur) item.durationSec = dur;
        return item;
      },

      async resolvePlayback(params, ctx) {
        const ep = params && params.episodeId;
        const raw = ep !== undefined && ep !== null ? String(ep) : '';
        if (!raw) fail('INVALID_ARGUMENT', '缺少分集 ID');
        // 分集 ID 形如「影片ID:檔案鍵」，詳情與資訊流都由此解析。
        const colon = raw.lastIndexOf(':');
        if (colon > 0) {
          const vid = raw.slice(0, colon);
          const key = raw.slice(colon + 1);
          const d = await metadata(vid, ctx);
          return playbackOf(d, key, vid, ctx);
        }
        const d = await metadata(raw, ctx);
        return playbackOf(d, null, raw, ctx);
      },
    },
  };

  async function playbackOf(d, episodeId, id, ctx) {
    const part = partOf(d, episodeId);
    let raw = String(part.file || '');
    let u;
    try { u = new URL(raw, VOD); } catch (e) { fail('UPSTREAM_CHANGED', '影片位址無效'); }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') fail('UPSTREAM_CHANGED', '影片位址無效');
    if (!/\.m3u8$/i.test(u.pathname)) fail('UPSTREAM_CHANGED', '影片位址不是 HLS');
    return {
      streams: [{
        url: u.href,
        kind: 'media',
        format: 'hls',
        label: '原畫',
        headers: { Referer: VOD + id, 'User-Agent': UA },
      }],
    };
  }

  function findFeed(key) {
    for (let i = 0; i < FEEDS.length; i++) if (FEEDS[i].key === key) return FEEDS[i];
    return null;
  }
}
