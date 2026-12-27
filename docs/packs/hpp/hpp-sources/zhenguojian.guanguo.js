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
  updateUrl: 'https://raw.githubusercontent.com/davncl-star/hghub-hongguo-plugins/main/dist/guanguo.js',
  id: 'zhenguojian.guanguo',
  name: '觀果',
  version: '0.6.22',
  protocol: 1,
  kind: 'source',
  description: '觀果（围观）短劇：POST 目錄搜尋、詳情分集與播放',
  homepage: 'https://api.drama.9ddm.com/',
  defaultHeaders: { Referer: 'https://api.drama.9ddm.com/' },
  timeouts: { read: 20, detail: 20, playback: 20 }
};

const SOURCE = 'guanguo';
const BASE = 'https://api.drama.9ddm.com';
const UA = 'okhttp/5.1.0';
const PAGE_SIZE = 30;
// '最新' 與 '玄幻仙侠' 在上游 search 介面回空陣列（實測 2026-12-03），換成實際有資料的 subject。
const CATEGORIES = [
  { id: '全部', label: '全部' }, { id: '都市', label: '都市' },
  { id: '重生', label: '重生' }, { id: '愛情', label: '愛情' }
];
// 以下 version / device / clientInfo 派生常數取自上游 App 內建公開參數，不是使用者憑據。
const PUBLIC_QUERY = {
  version_code: '1500', version_name: '1.5.0', device_name: 'Pixel 8 Pro', device_type: 'phone',
  is_first_day: 'true', is_first_24h: 'true', app_launch_way: 'icon',
  default_homepage: 'homepage_interaction', device_owning_firm: 'Google',
  font_scale: 'default', os_type: '1'
};

function object(value) { return value && typeof value === 'object' && !Array.isArray(value) ? value : {}; }
function list(value) { return Array.isArray(value) ? value : []; }
function text(value) { return value == null ? '' : String(value).trim(); }
function firstText(...values) { for (const value of values) { const out = text(value); if (out) return out; } return ''; }
function integer(value) { const n = Number(value); return Number.isSafeInteger(n) && n > 0 ? n : 0; }
function truncate(value, limit) { const chars = [...text(value)]; return chars.length > limit ? chars.slice(0, limit).join('') : chars.join(''); }
function query(values) {
  return Object.keys(values).sort().map(key => encodeURIComponent(key) + '=' + encodeURIComponent(String(values[key])).replace(/%20/g, '+')).join('&');
}
function pluginError(hg, code, message, options) { throw new hg.PluginError(code, message, options); }
function cancelled(hg, ctx) { if (!ctx || !ctx.signal || ctx.signal.aborted) pluginError(hg, 'CANCELLED', '操作已取消'); }
function decodeEntities(value) {
  return text(value).replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code))).replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16))).replace(/&nbsp;/g, ' ').replace(/&#39;/g, "'");
}
function stripTags(value) { return decodeEntities(text(value).replace(/<[^>]{1,80}>/g, ' ').replace(/\s+/g, ' ')); }
// 上游 oneId 是 18 位以上Snowflake ID，會超過 Number.MAX_SAFE_INTEGER，不能用 integer() 過濾。
function validSeries(value) { const raw = text(value); return /^[0-9]{1,32}$/.test(raw) && /[1-9]/.test(raw); }
function parseId(value) {
  const parts = text(value).split(':');
  const raw = parts.length > 1 ? (parts[0] === SOURCE ? parts[1] : '') : parts[0];
  return validSeries(raw) ? raw : '';
}
function parseEpisode(value) {
  const parts = text(value).split(':');
  if (parts.length !== 3 || parts[0] !== SOURCE || !validSeries(parts[1]) || !integer(parts[2])) return null;
  return { seriesID: parts[1], number: integer(parts[2]) };
}
function absoluteURL(value, base) {
  const raw = text(value);
  if (!raw) return '';
  if (/^https?:\/\//i.test(raw)) return raw;
  if (raw.startsWith('//')) return 'https:' + raw;
  if (raw.startsWith('/')) return base + raw;
  return base + '/' + raw;
}
function coverURL(value, base) {
  if (typeof value === 'string') return absoluteURL(value, base);
  if (Array.isArray(value)) { for (const entry of value) { const url = coverURL(entry, base); if (url) return url; } return ''; }
  const row = object(value);
  for (const key of ['url', 'contentUrl', 'thumbnailUrl']) { const url = coverURL(row[key], base); if (url) return url; }
  return '';
}
function tagText(value) {
  if (typeof value === 'string') return text(value);
  const row = object(value);
  return firstText(row.name, row.title, row.class_name);
}
function tagsOf(...values) {
  const tags = [], seen = new Set();
  const add = value => { const tag = truncate(tagText(value), 48); if (tag && !seen.has(tag) && tags.length < 16) { seen.add(tag); tags.push(tag); } };
  for (const value of values) {
    if (Array.isArray(value)) for (const entry of value) add(entry);
    else if (typeof value === 'string') for (const entry of value.split(/[,，]/)) add(entry);
  }
  return tags;
}
function md5(hg, value) { return hg.codec.hexEncode(hg.crypto.digest('md5', hg.codec.utf8Encode(value))); }
function guanguoQuery(hg, extra) {
  const stamp = String(Date.now()).slice(-10);
  return { ...PUBLIC_QUERY, clientInfo: md5(hg, stamp), ...object(extra) };
}
function episodeURL(node) {
  const row = object(node);
  const direct = firstText(row.playUrl, row.videoUrl, row.play_url);
  if (direct) return direct;
  let best = '', quality = -1;
  for (const entry of list(row.videoClarityList)) {
    const clarity = object(entry);
    const address = firstText(clarity.playUrl, clarity.videoUrl, clarity.url);
    if (!address) continue;
    const level = integer(clarity.clarity) || integer(clarity.quality) || integer(clarity.definition);
    if (level > quality) { best = address; quality = level; }
  }
  return best;
}
function mapDrama(row, base) {
  const data = object(row);
  const seriesID = firstText(data.oneId, data.one_id, data.id);
  if (!validSeries(seriesID)) return null;
  const title = stripTags(firstText(data.title, data.name));
  if (!title) return null;
  const tags = tagsOf(data.shortPlayTag);
  const item = {
    id: SOURCE + ':' + seriesID, title: truncate(title, 256), type: 'series',
    description: truncate(stripTags(firstText(data.description, data.desc)), 12000),
    category: tags.join(', ') || '短劇', tags
  };
  const count = integer(firstText(data.episodeCount, data.totalEpisodeCount));
  if (count) item.episodeCount = count;
  const cover = coverURL(firstText(data.horzPoster, data.vertPoster, data.cover), base);
  if (cover) item.cover = { url: cover, headers: { Referer: BASE + '/' } };
  return item;
}

export default function createPlugin(hg) {
  async function fetchJSON(url, ctx, options = {}) {
    cancelled(hg, ctx);
    const response = await hg.http.fetch({
      url, method: options.method || 'GET', body: options.body,
      headers: {
        Accept: '*/*', 'Accept-Language': 'zh-CN,zh;q=0.9', Referer: BASE + '/', 'User-Agent': UA,
        'Content-Type': 'application/json; charset=utf-8', ...object(options.headers)
      },
      responseType: 'text', signal: ctx.signal, timeoutMs: 20000, maxBytes: 8 * 1024 * 1024, retry: 1,
            ...(options.method ? {} : { credentials: 'omit', cache: { ttlSec: 300, staleIfErrorSec: 86400 } })
    });
    if (!response.ok) pluginError(hg, 'UPSTREAM_ERROR', '觀果介面暫時不可用', { retryable: response.status >= 500, details: { status: response.status } });
    let data;
    try { data = JSON.parse(text(response.data)); } catch { pluginError(hg, 'UPSTREAM_CHANGED', '觀果介面沒有回傳合法 JSON'); }
    if (!object(data)) pluginError(hg, 'UPSTREAM_CHANGED', '觀果介面回傳格式無效');
    return data;
  }

  async function searchList(page, keyword, subject, ctx) {
    if (page > 500) return { items: [], hasMore: false };
    const url = BASE + '/drama/home/search?' + query(guanguoQuery(hg));
    const body = JSON.stringify({ audience: '全部', order: '最新', page, pageSize: PAGE_SIZE, searchWord: keyword, subject });
    const data = await fetchJSON(url, ctx, { method: 'POST', body });
    const items = [], seen = new Set();
    for (const row of list(data.data)) {
      const item = mapDrama(row, BASE);
      if (item && !seen.has(item.id)) { seen.add(item.id); items.push(item); }
    }
    return { items, hasMore: items.length >= PAGE_SIZE };
  }

  async function detail(seriesID, ctx) {
    const values = guanguoQuery(hg, { oneId: seriesID, page: '1', pageSize: '1000', userId: '0', queryAll: 'true' });
    const url = BASE + '/drama/home/shortVideoDetail?' + query(values);
    const data = await fetchJSON(url, ctx);
    const item = mapDrama({ ...data, oneId: seriesID }, BASE) || {
      id: SOURCE + ':' + seriesID, title: '第 ' + seriesID + ' 部短劇', type: 'series', category: '短劇', tags: []
    };
    const episodes = [], seen = new Set();
    for (const [index, entry] of list(data.data).entries()) {
      const node = object(entry);
      const videoURL = episodeURL(node);
      if (!videoURL || seen.has(videoURL)) continue;
      const number = integer(firstText(node.playOrder, node.episodeOrder, node.index, node.episode)) || index + 1;
      seen.add(videoURL);
      episodes.push({ id: SOURCE + ':' + seriesID + ':' + number, index: number, title: truncate(firstText(node.title, node.name) || '第' + number + '集', 256), label: '第' + number + '集', url: videoURL });
    }
    episodes.sort((a, b) => a.index - b.index);
    if (!episodes.length) pluginError(hg, 'UPSTREAM_CHANGED', '觀果詳情沒有可播放分集');
    const total = integer(firstText(data.totalEpisodeCount));
    if (total > episodes.length) item.episodeCount = total;
    else item.episodeCount = episodes.length;
    return { item, episodes };
  }

  const plugin = {
    matchUrl(params) { return plugin.media.matchUrl(params); },
    home: {
      async getSections(params, ctx) {
        const items = [];
        for (const category of CATEGORIES.slice(0, 3)) {
          const result = await searchList(1, '', category.id, ctx);
          items.push({ id: category.id, title: category.label, layout: 'row', imageAspect: 'landscape', items: result.items });
        }
        return { items, next: null };
      }
    },
    catalog: {
      getCategories() { return CATEGORIES.map(category => ({ ...category })); },
      async list({ categoryId, cursor }, ctx) {
        let state = {};
        if (cursor) { try { state = JSON.parse(cursor); } catch { pluginError(hg, 'INVALID_ARGUMENT', '分頁游標無效'); } }
        if (!object(state)) pluginError(hg, 'INVALID_ARGUMENT', '分頁游標無效');
        const page = integer(state.page) || 1;
        const subject = text(categoryId) || '全部';
        if (subject.length > 64 || /[|/\\\x00\r\n]/.test(subject)) pluginError(hg, 'INVALID_ARGUMENT', '觀果分類無效');
        const result = await searchList(page, '', subject, ctx);
        return { items: result.items, next: result.hasMore ? JSON.stringify({ page: page + 1, categoryId: subject }) : null, total: result.items.length };
      }
    },
    search: {
      async search({ query: keyword }, ctx) {
        const term = truncate(keyword, 80);
        if (!term) return { items: [], next: null, total: 0 };
        const result = await searchList(1, term, '', ctx);
        return { items: result.items, next: null, total: result.items.length };
      }
    },
    media: {
      async getDetail({ id }, ctx) {
        const seriesID = parseId(id);
        if (!seriesID) pluginError(hg, 'INVALID_ARGUMENT', '觀果 ID 無效');
        const result = await detail(seriesID, ctx);
        return {
          ...result.item,
          playlists: [{ id: 'main', episodes: result.episodes.map(({ id: episodeID, index, title, label }) => ({ id: episodeID, index, title, label })) }]
        };
      },
      async resolvePlayback({ episodeId }, ctx) {
        const parsed = parseEpisode(episodeId);
        if (!parsed) pluginError(hg, 'INVALID_ARGUMENT', '觀果分集 ID 無效');
        const result = await detail(parsed.seriesID, ctx);
        const episode = result.episodes.find(entry => entry.index === parsed.number);
        if (!episode) pluginError(hg, 'UPSTREAM_CHANGED', '觀果找不到該分集');
        return {
          streams: [{ url: episode.url, format: /\.m3u8(?:[?#]|$)/i.test(episode.url) ? 'hls' : 'progressive', headers: { Referer: BASE + '/', 'User-Agent': UA } }],
          servers: [{ id: 'main', label: '主線路' }]
        };
      },
      matchUrl({ url }) {
        try {
          const parsed = new URL(url);
          if (parsed.hostname !== 'api.drama.9ddm.com') return null;
          if (!/^\/drama\/home\/shortVideoDetail\/?$/i.test(parsed.pathname)) return null;
          const id = parsed.searchParams.get('oneId') || '';
          return validSeries(id) ? { mediaId: SOURCE + ':' + id } : null;
        } catch { return null; }
      }
    }
  };
  return plugin;
}
