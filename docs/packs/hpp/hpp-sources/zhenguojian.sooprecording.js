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
  updateUrl: 'https://raw.githubusercontent.com/davncl-star/hghub-hongguo-plugins/main/dist/soop_recording.js',
  id: 'zhenguojian.sooprecording',
  name: 'SOOP 錄播',
  version: '0.6.22',
  protocol: 1,
  description: 'SOOP（AfreecaTV）VOD 錄播，依性感舞蹈、比基尼、內衣、性感女cam 等主題篩選，支援分段與 HLS 播放。',
  author: 'CoderL98/hghub-plugins (adapted)',
  kind: 'source',
  linkDomains: ['sooplive.co.kr', 'sooplive.com'],
  timeouts: { read: 20, playback: 30 },
  homepage: 'https://vod.sooplive.co.kr/',
};

const SEARCH_API = 'https://sch.sooplive.co.kr/api.php';
const VIEW_API = 'https://api.m.sooplive.co.kr/station/video/a/view';
const VOD = 'https://vod.sooplive.co.kr/player/';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Safari/537.36';
const FILE_TYPE = 'REVIEW';
const SCAN_PAGES = 5;
const FOCUS_TAG = /^(?:섹시댄스|섹시여캠|섹시남캠|비키니|란제리)$/;
const CAM_TAG = /^(?:여캠|남캠|신입여캠|신입남캠)$/;
const ID_PATTERN = /^[1-9]\d{0,11}$/;
const FEEDS = [
  { key: 'sexyDance', label: '性感舞蹈', keyword: '섹시댄스', hashSearch: true },
  { key: 'bikini', label: '比基尼', keyword: '비키니', hashSearch: true },
  { key: 'lingerie', label: '內衣', keyword: '란제리', hashSearch: false },
  { key: 'sexyCam', label: '性感女cam', keyword: '섹시여캠', hashSearch: true },
];

function text(value) {
  return typeof value === 'string' ? value : value == null ? '' : String(value);
}

function isEmpty(value) {
  return value === undefined || value === null || value === '';
}

function upgradeHttp(value) {
  const raw = text(value).trim();
  if (!raw) return '';
  if (raw.charAt(0) === '/' && raw.charAt(1) === '/') return 'https:' + raw;
  return raw.replace(/^http:\/\//i, 'https://');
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
  try { u = new URL(raw, base || undefined); } catch (e) { return null; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  if (u.username || u.password || u.port || u.hash) return null;
  if (!isPublicHost(u.hostname)) return null;
  return u;
}

function coverRef(value) {
  const u = publicUrl(upgradeHttp(value), VOD);
  if (!u) return undefined;
  return { url: stableImageRef(u.href), headers: { Referer: 'https://vod.sooplive.co.kr/' } };
}

function parseTags(row) {
  let source = row && row.hash_tags;
  if (!Array.isArray(source) && row && row.tags) source = row.tags;
  if (!Array.isArray(source)) return [];
  const out = [];
  const seen = new Set();
  for (let i = 0; i < source.length && out.length < 30; i++) {
    const raw = typeof source[i] === 'string' ? source[i] : source[i] && (source[i].tag || source[i].name || source[i].hash_tag);
    const tag = text(raw).replace(/^#+/, '').trim();
    if (tag && !seen.has(tag)) { seen.add(tag); out.push(tag); }
  }
  return out;
}

function matchesFocus(row) {
  if (!row || row.file_type !== FILE_TYPE) return false;
  const tags = parseTags(row);
  if (tags.some(function (t) { return CAM_TAG.test(t); })) {
    if (tags.some(function (t) { return t === '섹시'; }) && tags.some(function (t) { return t === '댄스'; })) return true;
  }
  return tags.some(function (t) { return FOCUS_TAG.test(t); });
}

function isBlocked(row) {
  if (Number(row.grade) >= 19) return true;
  if (Number(row.ppv) > 0 || row.ppv === true || row.ppv === 'Y') return true;
  if (text(row.ppv_yn).toUpperCase() === 'Y') return true;
  if (Number(row.fan_flag) > 0) return true;
  if (Number(row.subs_flag) > 0) return true;
  if (!isEmpty(row.auth) && row.auth !== 'OPEN_ALL') return true;
  return false;
}

function timestampMs(value) {
  const raw = text(value).trim();
  if (!raw) return null;
  if (/^\d+$/.test(raw)) {
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) return null;
    return n > 1e12 ? Math.round(n) : Math.round(n * 1000);
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(raw);
  if (!m) return null;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]) - 9, Number(m[5]), Number(m[6]));
  return ms > 0 ? ms : null;
}

function parseDurationMs(value) {
  const ms = Number(value);
  if (!Number.isFinite(ms) || ms <= 0) return 0;
  return Math.round(ms / 1000);
}

function durationOf(row) {
  let ms = Number(row.total_file_duration != null ? row.total_file_duration : row.vod_duration);
  if (Number.isFinite(ms) && ms > 0) return Math.round(ms / 1000);
  const raw = text(row.duration);
  const m = /(\d{1,2}(?::\d{2}){1,2})/.exec(raw);
  if (m) return m[1].split(':').reduce(function (acc, x) { return acc * 60 + Number(x); }, 0);
  return 0;
}

function toCard(row) {
  const id = text(row.title_no);
  const title = text(row.title).trim();
  const vertical = text(row.v_thumb || (row.use_vertical_thumbnail ? row.vertical_thumbnail_path : ''));
  const card = {
    id: id,
    title: title,
    type: 'movie',
    coverAspect: vertical ? 9 / 16 : 16 / 9,
    url: VOD + id,
  };
  const cover = coverRef(vertical);
  if (cover) card.cover = cover;
  const tags = parseTags(row);
  if (tags.length) card.tags = tags;
  const nick = text(row.user_nick).trim();
  if (nick) card.author = { id: text(row.user_id || nick), name: nick };
  const dur = durationOf(row);
  if (dur) card.durationSec = dur;
  const views = Number(row.view_cnt);
  if (Number.isFinite(views) && views > 0) card.stats = { plays: views };
  const uploaded = timestampMs(row.timestamp) || timestampMs(row.reg_date);
  if (uploaded) card.publishedAt = uploaded;
  return card;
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

  function validId(id) {
    return ID_PATTERN.test(text(id));
  }

  async function fetchJson(url, opts, ctx) {
    const o = opts || {};
    const req = {
      url: url,
      method: o.method || 'GET',
      headers: {
        'User-Agent': UA,
        Accept: 'application/json, text/plain, */*',
        'Accept-Language': 'ko,en;q=0.8',
        Referer: o.referer || VOD,
      },
      responseType: 'json',
      timeoutMs: o.timeoutMs || 15000,
      retry: o.retry == null ? 1 : o.retry,
      maxBytes: 2 * 1024 * 1024,
      signal: ctx && ctx.signal,
      credentials: 'omit',
      cache: o.cache || { ttlSec: 300, staleIfErrorSec: 86400 },
    };
    if (o.form) {
      req.method = 'POST';
      req.body = { form: o.form };
      req.headers['Content-Type'] = 'application/x-www-form-urlencoded';
    }
    const res = await hg.http.fetch(req);
    if (!res.ok) fail('UPSTREAM_ERROR', o.label + '請求失敗（HTTP ' + res.status + '）');
    let data = res.data;
    if (typeof data === 'string') {
      try { data = JSON.parse(data); } catch (e) { fail('UPSTREAM_CHANGED', o.label + '資料無效'); }
    }
    if (!data || typeof data !== 'object') fail('UPSTREAM_CHANGED', o.label + '資料無效');
    return data;
  }

  async function fetchSearchPage(keyword, page, hashSearch, ctx) {
    const url = SEARCH_API
      + '?l=DF&m=vodSearch&w=webk&isMobile=0&szType=json&c=UTF-8&v=5.0&tab=vod&isHashSearch=' + (hashSearch ? '1' : '0')
      + '&szKeyword=' + encodeURIComponent(keyword)
      + '&szFileType=' + encodeURIComponent(FILE_TYPE)
      + '&szTerm=1year'
      + '&nPageNo=' + page
      + '&nListCnt=30'
      + '&location=total_search'
      + '&szOrder=view_cnt';
    const data = await fetchJson(url, { label: '錄播搜尋', referer: VOD }, ctx);
    if (data.RESULT !== 1 || !Array.isArray(data.DATA) || typeof data.HAS_MORE_LIST !== 'boolean') {
      fail('UPSTREAM_CHANGED', '錄播資料無效');
    }
    for (let i = 0; i < data.DATA.length; i++) {
      const row = data.DATA[i];
      if (!row || isEmpty(row.title_no) || typeof row.title !== 'string' || typeof row.file_type !== 'string') {
        fail('UPSTREAM_CHANGED', '錄播資料無效');
      }
    }
    return data;
  }

  async function searchVod(keyword, page, ctx, hashSearch) {
    const useHash = hashSearch !== false;
    const seen = new Set();
    let current = page;
    for (let scanned = 0; scanned < SCAN_PAGES; scanned++) {
      const data = await fetchSearchPage(keyword, current, useHash, ctx);
      const items = [];
      for (let i = 0; i < data.DATA.length; i++) {
        const row = data.DATA[i];
        if (!matchesFocus(row) || isBlocked(row)) continue;
        if (!validId(row.title_no)) continue;
        const id = text(row.title_no);
        if (seen.has(id)) continue;
        if (!text(row.title).trim()) continue;
        seen.add(id);
        items.push(toCard(row));
      }
      if (items.length || data.HAS_MORE_LIST !== true) {
        return { items: items, next: data.HAS_MORE_LIST === true ? String(current + 1) : null };
      }
      current += 1;
    }
    return { items: [], next: String(current) };
  }

  async function fetchMetadata(id, ctx) {
    if (!validId(id)) fail('NOT_FOUND', '錄播不存在');
    const data = await fetchJson(VIEW_API, {
      method: 'POST',
      form: { nTitleNo: id, nApiLevel: '10' },
      referer: VOD + id,
      label: '錄播',
      timeoutMs: 20000,
    }, ctx);
    const code = Number(data.code);
    if (code === -6221) fail('NOT_FOUND', '錄播不存在');
    if (code === -6205) fail('AUTH_REQUIRED', '影片暫不可播放');
    if (data.result !== 1 || !data.data || typeof data.data !== 'object') fail('UPSTREAM_CHANGED', '錄播資料無效');
    const meta = data.data;
    if (Number(meta.code) < 0) fail('UNSUPPORTED', '影片暫不可用');
    if (text(meta.title_no) !== id) fail('NOT_FOUND', '錄播不存在');
    if (!matchesFocus(meta)) fail('UNSUPPORTED', '影片內容不符合本站點範圍');
    if (meta.adult_status === 'notLogin' || !isEmpty(meta.sub_upload_type) || meta.is_paid === true || meta.is_paid === 1 || meta.is_ppv === true || meta.is_ppv === 1) {
      fail('AUTH_REQUIRED', '影片需要原站認證或訂閱');
    }
    if (meta.flag !== 'SUCCEED' || Number(meta.is_public) !== 1) fail('UNSUPPORTED', '影片暫不可用');
    if (!text(meta.title).trim() || !Array.isArray(meta.files)) fail('UPSTREAM_CHANGED', '錄播資料無效');
    return meta;
  }

  function parseParts(meta) {
    const files = meta.files;
    if (!files.length) fail('UNSUPPORTED', '影片暫不可用');
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      if (!file || file.hide !== 'N') fail('UNSUPPORTED', '影片暫不可用');
    }
    const parts = [];
    const seenId = new Set();
    const seenOrder = new Set();
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      const rawId = !isEmpty(file.file_info_key) ? text(file.file_info_key) : String(i + 1);
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(rawId)) fail('UPSTREAM_CHANGED', '錄播資料無效');
      const order = Number(file.file_order);
      if (!Number.isInteger(order) || order < 1) fail('UPSTREAM_CHANGED', '錄播資料無效');
      if (seenId.has(rawId) || seenOrder.has(order)) fail('UPSTREAM_CHANGED', '錄播資料無效');
      seenId.add(rawId);
      seenOrder.add(order);
      parts.push({ id: rawId, order: order, file: file, index: i });
    }
    parts.sort(function (a, b) { return a.order - b.order; });
    return parts;
  }

  function partTitle(part, position) {
    const raw = text(part.file && (part.file.file_name || part.file.name || part.file.title)).trim();
    if (raw) return raw;
    return '第 ' + position + ' 段';
  }

  function episodesOf(meta, parts) {
    const episodes = [];
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      const ep = { id: part.id, index: i + 1, episodeNumber: part.order, title: partTitle(part, i + 1) };
      const dur = parseDurationMs(part.file && part.file.file_duration);
      if (dur) ep.durationSec = dur;
      episodes.push(ep);
    }
    return episodes;
  }

  function detailCover(meta) {
    return coverRef(meta.thumb || meta.v_thumb || meta.vertical_thumbnail_path);
  }

  return {
    endpoints: { list() { return [{ id: 'main', label: '主站', url: 'https://vod.sooplive.co.kr/' }]; } },

    home: {
      async getSections(params, ctx) {
        const sections = [];
        for (let i = 0; i < FEEDS.length; i++) {
          const feed = FEEDS[i];
          const page = await searchVod(feed.keyword, 1, ctx, feed.hashSearch);
          if (page.items.length) {
            sections.push({ id: feed.key, title: feed.label, layout: 'grid', imageAspect: 'portrait', items: page.items.slice(0, 12) });
          }
        }
        return { items: sections, next: null };
      },
      async listSection(params, ctx) {
        const feed = findFeed(params && params.sectionId);
        if (!feed) fail('INVALID_ARGUMENT', '未知分區');
        return searchVod(feed.keyword, pageOf(params && params.cursor), ctx, feed.hashSearch);
      },
    },

    catalog: {
      async getCategories() {
        return FEEDS.map(function (f) { return { id: f.key, label: f.label }; });
      },
      async list(params, ctx) {
        const feed = findFeed(params && params.categoryId) || FEEDS[0];
        return searchVod(feed.keyword, pageOf(params && params.cursor), ctx, feed.hashSearch);
      },
    },

    search: {
      async search(params, ctx) {
        const keyword = text(params && params.query).trim().slice(0, 80);
        if (!keyword) return { items: [], next: null };
        return searchVod(keyword, pageOf(params && params.cursor), ctx, false);
      },
    },

    media: {
      async getDetail(params, ctx) {
        const id = text(params && params.id);
        const meta = await fetchMetadata(id, ctx);
        const parts = parseParts(meta);
        const episodes = episodesOf(meta, parts);
        const detail = {
          id: id,
          title: text(meta.title).trim(),
          type: parts.length > 1 ? 'series' : 'movie',
          playlists: [{ id: 'main', label: '預設', episodes: episodes }],
          url: VOD + id,
        };
        const cover = detailCover(meta);
        if (cover) detail.cover = cover;
        const desc = text(meta.content || meta.description || meta.intro).trim();
        if (desc) detail.description = desc;
        const tags = parseTags(meta);
        if (tags.length) detail.tags = tags;
        const nick = text(meta.writer_nick || meta.user_nick).trim();
        if (nick) detail.author = { id: text(meta.writer_id || meta.user_id || nick), name: nick };
        const dur = durationOf(meta);
        if (dur) detail.durationSec = dur;
        const views = Number(meta.view_cnt);
        if (Number.isFinite(views) && views > 0) detail.stats = { plays: views };
        const uploaded = timestampMs(meta.write_timestamp) || timestampMs(meta.timestamp) || timestampMs(meta.write_tm) || timestampMs(meta.reg_date);
        if (uploaded) detail.publishedAt = uploaded;
        return detail;
      },

      async resolvePlayback(params, ctx) {
        const id = text(params && (params.mediaId || params.episodeId || params.id));
        const meta = await fetchMetadata(id, ctx);
        const parts = parseParts(meta);
        const wanted = !isEmpty(params && params.episodeId) ? text(params.episodeId) : '';
        let part = null;
        if (wanted) {
          for (let i = 0; i < parts.length; i++) if (parts[i].id === wanted) part = parts[i];
          if (!part) fail('NOT_FOUND', '找不到指定分段');
        } else if (parts.length === 1) {
          part = parts[0];
        } else {
          part = parts[0];
        }
        const rawFile = part && part.file && part.file.file;
        const u = publicUrl(upgradeHttp(rawFile), VOD + id);
        if (!u || !/\.m3u8$/i.test(u.pathname)) fail('UNSUPPORTED', '錄播暫無可用播放位址');
        return {
          streams: [{
            url: u.href,
            kind: 'media',
            format: 'hls',
            label: '原畫',
            headers: {
              Referer: VOD + id,
              'User-Agent': UA,
              Origin: 'https://vod.sooplive.co.kr',
            },
          }],
        };
      },

      matchUrl(params) {
        const raw = params && params.url;
        if (!raw) return null;
        let u;
        try { u = new URL(raw); } catch (e) { return null; }
        if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
        if (!/(^|\.)(sooplive\.co\.kr|sooplive\.com)$/i.test(u.hostname)) return null;
        const m = /^\/(?:player|vod)\/([^/]+)\/?$/.exec(u.pathname);
        if (!m || !ID_PATTERN.test(m[1])) return null;
        return { mediaId: m[1], episodeId: m[1] };
      },
    },
  };
}
