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

// 野果短劇 HPP 來源插件（移植自 native/core/provider_yeguo.go 與 provider_yeguo_client.go）
// 本站介面與金鑰均取自上游公開頁面 / 公開 JS，不是使用者憑據。

export const meta = {
  category: 'drama',
  updateUrl: 'https://raw.githubusercontent.com/davncl-star/hghub-hongguo-plugins/main/dist/yeguo.js',
  id: 'zhenguojian.yeguo',
  name: '野果',
  version: '0.6.22',
  protocol: 1,
  kind: 'source',
  description: '野果短劇：分類、劇集與播放來源',
  homepage: 'https://ygdj7.com',
  defaultHeaders: { Referer: 'https://www.yeguodj.com/', 'User-Agent': 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36' },
  timeouts: { read: 20, detail: 20, playback: 20 }
};

// 2026-12-04 17:20 實測：舊 api host analyze.buxefaex.cc 連線中斷、
// analyze.ukbitjmg.cc 回 404；新前端 https://yeguodj.com/_nuxt/CnB5APlu.js
// 的 hd() 指向 https://www.yeguodj.com/api.php，POST 表單可回加密 JSON。
const SITE = 'https://www.yeguodj.com';
const TRANSIT = 'https://ygdj7.com';
const API = SITE + '/api.php';
const LEGACY_APIS = ['https://analyze.buxefaex.cc', 'https://analyze.ukbitjmg.cc'];
const UA = 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36';
const FILTER_FIELDS = ['theme', 'setting', 'background', 'time', 'recommend'];
const FIELD_LABELS = { theme: '題材', setting: '設定', background: '背景', time: '年代', recommend: '推薦' };

// ---- 上游公開常數，非使用者憑據 ----
// 取自 https://analyze.ukbitjmg.cc/_nuxt/BIgYouz_.js（上游公開前端設定）。
const YEGUO_KEY = '2acf7e91e9864673';
const YEGUO_IV = '1c29882d3ddfcfd6';
const YEGUO_SIGN_KEY = '5589d41f92a597d016b037ac37db243d';
const YEGUO_MEDIA_KEY = 'f5d965df75336270';
const YEGUO_MEDIA_IV = '97b60394abc2fbe1';
// 上游公開請求常數（Go provider 亦使用），不是登入憑證。
const BUNDLE_ID = 'com.pwa.mater';
const APP_VERSION = '1.3.2';
const SESSION_ID = '0123456789abcdef0123456789abcdef';

const FALLBACK_CATEGORIES = [{ id: '0', label: '全部' }];
for (const field of FILTER_FIELDS) {
  for (let index = 1; index <= 20; index += 1) {
    FALLBACK_CATEGORIES.push({ id: field + ':' + index, label: FIELD_LABELS[field] + ' ' + index });
  }
}

function object(value) { return value && typeof value === 'object' && !Array.isArray(value) ? value : {}; }
function list(value) { return Array.isArray(value) ? value : []; }
function text(value) { return value == null ? '' : String(value).trim(); }
function firstText(...values) { for (const value of values) { const out = text(value); if (out) return out; } return ''; }
function integer(value) { const n = Number(value); return Number.isSafeInteger(n) ? n : 0; }
function numericID(value) { const raw = text(value); return /^[0-9]{1,32}$/.test(raw) && integer(raw) > 0 ? raw : ''; }
function truncate(value, limit) { const chars = [...text(value)]; return chars.length > limit ? chars.slice(0, limit).join('') : chars.join(''); }
function query(values) { return Object.keys(values).map(key => encodeURIComponent(key) + '=' + encodeURIComponent(String(values[key]))).join('&'); }
function pluginError(hg, code, message, options) { throw new hg.PluginError(code, message, options); }
function cancelled(hg, ctx) { if (ctx && ctx.signal && ctx.signal.aborted) pluginError(hg, 'CANCELLED', '操作已取消'); }
function flag(value) {
  if (typeof value === 'boolean') return value;
  const raw = text(value);
  if (raw === '1' || raw === 'true') return true;
  if (raw === '0' || raw === 'false') return false;
  return null;
}
function coverURL(value) {
  const raw = firstText(value);
  if (!raw) return '';
  if (/^https?:\/\//i.test(raw)) return raw;
  if (raw.startsWith('//')) return 'https:' + raw;
  if (raw.startsWith('/')) return SITE + raw;
  return '';
}
function validCategory(category) {
  const id = text(category);
  if (id === '0') return true;
  const parts = id.split(':');
  return parts.length === 2 && FILTER_FIELDS.includes(parts[0]) && /^[1-9][0-9]{0,17}$/.test(parts[1]);
}

function signature(hg, envelope) {
  try {
    const keys = Object.keys(envelope).filter(key => key !== 'sign' && key !== '_ver' && envelope[key] != null).sort();
    const pieces = [];
    for (const key of keys) {
      const value = envelope[key];
      let field;
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') field = String(value);
      else return '';
      if (key === 'data') field = field.replace(/ /g, '+');
      pieces.push(key + '=' + field);
    }
    const input = pieces.join('&') + YEGUO_SIGN_KEY;
    const sha = hg.codec.hexEncode(hg.crypto.digest('sha256', hg.codec.utf8Encode(input)));
    return hg.codec.hexEncode(hg.crypto.digest('md5', hg.codec.utf8Encode(sha)));
  } catch { return ''; }
}

function decryptPayload(hg, encoded) {
  if (typeof hg.crypto.aesDecrypt !== 'function') pluginError(hg, 'UPSTREAM_CHANGED', '野果回傳加密資料但宿主不支援解密');
  let bytes;
  try { bytes = hg.codec.base64Decode(text(encoded).replace(/ /g, '+')); } catch { pluginError(hg, 'UPSTREAM_CHANGED', '野果回傳加密資料格式無效'); }
  try {
    const plain = hg.crypto.aesDecrypt({ mode: 'cbc', key: hg.codec.utf8Encode(YEGUO_KEY), iv: hg.codec.utf8Encode(YEGUO_IV), padding: 'pkcs7' }, bytes);
    return JSON.parse(hg.codec.utf8Decode(plain));
  } catch { pluginError(hg, 'UPSTREAM_CHANGED', '野果回傳加密資料無法解開'); }
}

function mapDrama(row) {
  const data = object(row);
  const id = numericID(firstText(data.video_id, data.id));
  const title = truncate(firstText(data.title, data.name, data.videoTitle), 256);
  if (!id || !title) return null;
  const item = {
    id: 'yeguo:' + id,
    title,
    type: 'series',
    description: truncate(firstText(data.description, data.intro, data.desc), 12000),
    category: '短劇',
    tags: []
  };
  const tags = [], seen = new Set();
  const addTag = value => {
    const tag = truncate(value, 48);
    if (tag && !seen.has(tag) && tags.length < 32) { seen.add(tag); tags.push(tag); }
  };
  for (const value of list(data.tags)) {
    if (typeof value === 'string') addTag(value);
    else addTag(firstText(object(value).name, object(value).title));
  }
  if (typeof data.tags === 'string') for (const value of data.tags.split(/[,，]/)) addTag(value);
  const status = text(data.serialize_status);
  if (status === '1') addTag('更新中');
  else if (status === '2') addTag('已完結');
  item.tags = tags;
  let episodes = 0;
  for (const key of ['episode_count', 'episodes', 'total_serial']) episodes = Math.max(episodes, integer(data[key]));
  if (episodes > 0) item.episodeCount = episodes;
  const cover = coverURL(firstText(data.cover, data.cover_url, data.image, data.thumb));
  if (cover) item.cover = { url: cover, headers: { Referer: SITE + '/' } };
  return item;
}

export default function createPlugin(hg) {
  async function call(route, parameters, ctx) {
    cancelled(hg, ctx);
    const values = {
      bundleId: BUNDLE_ID, version: APP_VERSION, oauth_type: 'web',
      language: 'zh', via: 'pwa', oauth_id: SESSION_ID, trace_id: SESSION_ID, token: ''
    };
    for (const key of Object.keys(object(parameters))) values[key] = String(parameters[key]);
    const isGet = false; // 新 api.php 端全部收 POST 表單
    const url = API + route + (isGet ? '?' + query(values) : '');
    const response = await hg.http.fetch({
      url, method: isGet ? 'GET' : 'POST',
      headers: {
        Accept: 'application/json, text/plain, */*', 'Accept-Language': 'zh-CN,zh;q=0.9',
        'User-Agent': UA, Origin: SITE, Referer: SITE + '/',
        ...(isGet ? {} : { 'Content-Type': 'application/x-www-form-urlencoded' })
      },
      body: isGet ? undefined : query(values),
      responseType: 'text', signal: ctx && ctx.signal, timeoutMs: 20000,
      maxBytes: 8 * 1024 * 1024, retry: 1,
      ...(isGet ? { credentials: 'omit', cache: { ttlSec: 300, staleIfErrorSec: 86400 } } : {})
    });
    if (!response.ok) pluginError(hg, 'UPSTREAM_ERROR', '野果介面暫時不可用', { retryable: response.status >= 500, details: { status: response.status } });
    let envelope;
    try { envelope = JSON.parse(text(response.data)); } catch { pluginError(hg, 'UPSTREAM_CHANGED', '野果介面沒有回傳合法 JSON'); }
    if (!object(envelope)) pluginError(hg, 'UPSTREAM_CHANGED', '野果介面回傳格式無效');
    const sign = firstText(envelope.sign);
    if (sign && /^[0-9a-f]{32}$/i.test(sign)) {
      const expected = signature(hg, envelope);
      if (expected && expected.toLowerCase() !== sign.toLowerCase()) {
        // 簽章異常時仍嘗試解碼，避免因上游改版讓整個來源失效。
        if (typeof hg.log.debug === 'function') hg.log.debug('yeguo signature mismatch');
      }
    }
    let payload = envelope;
    if (typeof envelope.data === 'string' && envelope.data) {
      payload = object(decryptPayload(hg, envelope.data));
    } else if (object(envelope.data)) {
      payload = { ...envelope, ...object(envelope.data) };
    }
    if (firstText(payload.status) === '-1') pluginError(hg, 'UPSTREAM_ERROR', '野果當前內容需要站源授權');
    const data = object(payload.data);
    return Object.keys(data).length ? data : payload;
  }

  async function catalogPage(page, categoryId, keyword, ctx) {
    const route = keyword ? '/api/search/result' : '/api/theater/exploreList';
    const parameters = { page: String(page), limit: '20' };
    if (keyword) { parameters.keyword = keyword; parameters.tab = 'video'; }
    else if (validCategory(categoryId) && categoryId !== '0') {
      const parts = categoryId.split(':');
      parameters[parts[0]] = parts[1];
    }
    const data = await call(route, parameters, ctx);
    if (!Array.isArray(data.list)) pluginError(hg, 'UPSTREAM_CHANGED', '野果目錄格式無效');
    const items = [], seen = new Set();
    for (const row of data.list) {
      const item = mapDrama(row);
      if (item && !seen.has(item.id)) { seen.add(item.id); items.push(item); }
    }
    const limit = integer(firstText(data.limit, data.page_size, data.pageSize, data.per_page, data.perPage)) || 20;
    const total = integer(firstText(data.total, data.total_count, data.totalCount));
    let hasMore = total > 0 ? page * limit < total : items.length >= limit && items.length > 0;
    const more = flag(data.has_more);
    if (more !== null) hasMore = more;
    return { items, hasMore, total: total > 0 ? total : items.length };
  }

  async function detail(seriesID, ctx) {
    const data = await call('/api/playlet/detail', { video_id: seriesID, id: seriesID, episode_id: '0', related_limit: '0' }, ctx);
    const item = mapDrama(data) || {
      id: 'yeguo:' + seriesID, title: '野果短劇 ' + seriesID,
      type: 'series', description: '', category: '短劇', tags: []
    };
    const episodes = [], seenIDs = new Set(), seenNumbers = new Set();
    for (const entry of list(data.episodes)) {
      const row = object(entry);
      if (flag(row.is_adv) === true) continue;
      const epID = numericID(firstText(row.id));
      const number = integer(firstText(row.sort, row.episode, row.index));
      if (!epID || number < 1 || seenIDs.has(epID) || seenNumbers.has(number)) continue;
      seenIDs.add(epID); seenNumbers.add(number);
      const title = truncate(firstText(row.title) || '第 ' + number + ' 集', 256);
      episodes.push({ id: 'yeguo:' + seriesID + ':' + epID, index: number, title, label: '第' + number + '集' });
    }
    episodes.sort((a, b) => a.index - b.index);
    return { ...item, playlists: [{ id: 'main', episodes }] };
  }

  function episodePage(seriesID, number) {
    return SITE + '/drama/video/' + seriesID + '/' + (number > 1 ? 'ep-' + number + '/' : '');
  }

  async function playback(seriesID, epID, ctx) {
    const data = await call('/api/playlet/play', { playlet_id: seriesID, video_id: seriesID, episode_id: epID }, ctx);
    if (flag(data.is_adv) === true) pluginError(hg, 'UPSTREAM_ERROR', '野果未返回該集正片，請重試');
    const number = integer(firstText(data.episode_sort)) || integer(epID) || 1;
    const referer = episodePage(seriesID, number);
    const qualityText = text(data.resolution).toLowerCase();
    let quality = 0;
    const resolution = /^([0-9]{1,5})x([0-9]{1,5})$/.exec(qualityText);
    if (resolution) quality = Math.min(integer(resolution[1]), integer(resolution[2]));
    const streams = [], seen = new Set();
    for (const field of ['video_url', 'video_url_h265', 'video_url_h264']) {
      const raw = firstText(data[field]);
      if (!raw) continue;
      let url;
      try { url = new URL(raw, referer).href; } catch { continue; }
      if (!/^https?:\/\//i.test(url) || seen.has(url)) continue;
      seen.add(url);
      const stream = {
        url,
        format: /\.m3u8(?:[?#]|$)/i.test(new URL(url).pathname) ? 'hls' : 'progressive',
        headers: { Referer: referer, 'User-Agent': UA }
      };
      if (quality > 0) stream.quality = quality;
      streams.push(stream);
    }
    if (!streams.length) pluginError(hg, 'UPSTREAM_CHANGED', '野果未提供該集播放地址');
    return { streams, servers: [{ id: 'main', label: '主線路' }] };
  }

  function parseID(id) {
    const parts = text(id).split(':');
    if (parts[0] !== 'yeguo') return null;
    return numericID(parts[1]) ? parts[1] : null;
  }

  const plugin = {
    matchUrl(params) { return plugin.media.matchUrl(params); },
    home: {
      async getSections(params, ctx) {
        const categories = await plugin.catalog.getCategories(ctx);
        const sections = [];
        for (const category of categories.slice(1, 4)) {
          const result = await catalogPage(1, category.id, '', ctx);
          sections.push({ id: category.id, title: category.label, layout: 'row', imageAspect: 'landscape', items: result.items });
        }
        return { items: sections, next: null };
      }
    },
    catalog: {
      async getCategories(ctx) {
        if (ctx && ctx.signal) {
          try {
                    // 新站 exploreList 回 filters，優先使用；失敗再回落舊 contentOptions。
        try {
          const explore = await call('/api/theater/exploreList', { page: '1', limit: '1' }, ctx);
          const fields = Array.isArray(explore.filters) ? explore.filters : [];
          const categories = [], seen = new Set();
          for (const field of fields) {
            const key = text(field.key);
            if (!FILTER_FIELDS.includes(key)) continue;
            for (const opt of list(field.options)) {
              const value = text(opt.value);
              const label = truncate(text(opt.name || opt.label), 48);
              const id = key + ':' + value;
              if (!value || !label || seen.has(id)) continue;
              seen.add(id); categories.push({ id, label });
            }
          }
          if (categories.length) return categories;
        } catch (error) { if (error && error.code === 'CANCELLED') throw error; }
        const data = await call('/api/home/contentOptions', {}, ctx);
            const filters = object(object(data.video_filter));
            const categories = [], seen = new Set();
            for (const field of FILTER_FIELDS) {
              for (const entry of list(object(filters[field]).list)) {
                const row = object(entry);
                const value = text(row.value);
                const label = truncate(text(row.name), 48);
                const id = field + ':' + value;
                if (value === '0' || !/^[1-9][0-9]{0,17}$/.test(value) || !label || seen.has(id)) continue;
                seen.add(id); categories.push({ id, label });
              }
            }
            if (categories.length) return categories;
          } catch (error) {
            if (error && error.code === 'CANCELLED') throw error;
          }
        }
        return FALLBACK_CATEGORIES.map(category => ({ ...category }));
      },
      async list({ categoryId, cursor } = {}, ctx) {
        let state = {};
        if (cursor) { try { state = JSON.parse(cursor); } catch { pluginError(hg, 'INVALID_ARGUMENT', '野果分頁游標無效'); } }
        const page = integer(firstText(state.page)) || 1;
        if (page < 1 || page > 1000000) pluginError(hg, 'INVALID_ARGUMENT', '野果頁碼無效');
        const category = firstText(categoryId, state.categoryId, '0');
        if (!validCategory(category)) pluginError(hg, 'INVALID_ARGUMENT', '野果分類 ID 無效');
        const result = await catalogPage(page, category, '', ctx);
        return {
          items: result.items,
          next: result.hasMore ? JSON.stringify({ page: page + 1, categoryId: category }) : null,
          total: result.total
        };
      }
    },
    search: {
      async search({ query: keyword } = {}, ctx) {
        const trimmed = truncate(keyword, 80);
        if (!trimmed) return { items: [], next: null, total: 0 };
        const result = await catalogPage(1, '0', trimmed, ctx);
        return { items: result.items, next: null, total: result.total };
      }
    },
    media: {
      async getDetail({ id } = {}, ctx) {
        const seriesID = parseID(id);
        if (!seriesID) pluginError(hg, 'INVALID_ARGUMENT', '野果劇集 ID 無效');
        return detail(seriesID, ctx);
      },
      async resolvePlayback({ episodeId } = {}, ctx) {
        const parts = text(episodeId).split(':');
        if (parts[0] !== 'yeguo' || !numericID(parts[1]) || !numericID(parts[2])) pluginError(hg, 'INVALID_ARGUMENT', '野果播放 ID 無效');
        return playback(parts[1], parts[2], ctx);
      },
      matchUrl({ url } = {}) {
        try {
          const parsed = new URL(text(url));
          const host = parsed.hostname.toLowerCase();
          const yeguoHost = host === 'ygdj7.com' || host === 'www.ygdj7.com' ||
            host === 'analyze.buxefaex.cc' || host.endsWith('.buxefaex.cc') ||
            host.endsWith('.fzchosdi.cc') || host === 'delta.ygrwdsgt.cc' ||
            host === 'yeguodj.com' || host === 'www.yeguodj.com' ||
            host.endsWith('.ukbitjmg.cc') || host.endsWith('.qpvqrlnn.cc');
          if (!yeguoHost) return null;
          const match = /^\/drama\/video\/([0-9]{1,32})\/(?:ep-[0-9]{1,6}\/)?$/.exec(parsed.pathname);
          return match && numericID(match[1]) ? { mediaId: 'yeguo:' + match[1] } : null;
        } catch { return null; }
      }
    }
  };
  return plugin;
}
