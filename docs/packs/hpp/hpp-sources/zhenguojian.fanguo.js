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
  updateUrl: 'https://raw.githubusercontent.com/davncl-star/hghub-hongguo-plugins/main/dist/fanguo.js',
  id: 'zhenguojian.fanguo',
  name: '飯果',
  version: '0.6.22',
  protocol: 1,
  kind: 'source',
  description: '飯果（西飯）短劇：標籤目錄、搜尋、分集與播放',
  homepage: 'https://xifan-api-cn.youlishipin.com/',
  defaultHeaders: { Referer: 'https://xifan-api-cn.youlishipin.com/' },
  timeouts: { read: 20, detail: 20, playback: 20 }
};

const SOURCE = 'fanguo';
const BASE = 'https://xifan-api-cn.youlishipin.com';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const DEFAULT_KEYWORD = '都市';
const CATEGORIES = [
  { id: '都市', label: '都市' }, { id: '甜宠', label: '甜寵' }, { id: '逆袭', label: '逆襲' },
  { id: '战神', label: '戰神' }, { id: '古装', label: '古裝' }, { id: '穿越', label: '穿越' }, { id: '萌宝', label: '萌寶' }
];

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
function validSeries(value) { return /^[0-9]{1,32}(?:#[^\s:#@]{1,64})?$/.test(text(value)); }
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

function mapDrama(row, base) {
  const data = object(row);
  const id = firstText(data.duanjuId, data.duanju_id, data.id);
  const source = firstText(data.source);
  const series = source ? id + '#' + source : id;
  if (!validSeries(series)) return null;
  const title = stripTags(firstText(data.title, data.name));
  if (!title) return null;
  const tags = tagsOf(data.categories);
  const item = {
    id: SOURCE + ':' + series, title: truncate(title, 256), type: 'series',
    description: truncate(stripTags(firstText(data.description, data.desc, data.intro)), 12000),
    category: tags.join(', ') || '短劇', tags
  };
  const count = integer(firstText(data.total, data.totalEpisodeNum));
  if (count) item.episodeCount = count;
  const cover = coverURL(firstText(data.coverImageUrl, data.cover_image_url, data.cover), base);
  if (cover) item.cover = { url: cover, headers: { Referer: BASE + '/' } };
  return item;
}

export default function createPlugin(hg) {
  async function fetchJSON(url, ctx, options = {}) {
    cancelled(hg, ctx);
    const response = await hg.http.fetch({
      url, method: options.method || 'GET', body: options.body,
      headers: { Accept: '*/*', 'Accept-Language': 'zh-CN,zh;q=0.9', Referer: BASE + '/', 'User-Agent': UA, ...object(options.headers) },
      responseType: 'text', signal: ctx.signal, timeoutMs: 20000, maxBytes: 8 * 1024 * 1024, retry: 1,
            ...(options.method ? {} : { credentials: 'omit', cache: { ttlSec: 300, staleIfErrorSec: 86400 } })
    });
    if (!response.ok) pluginError(hg, 'UPSTREAM_ERROR', '飯果介面暫時不可用', { retryable: response.status >= 500, details: { status: response.status } });
    let data;
    try { data = JSON.parse(text(response.data)); } catch { pluginError(hg, 'UPSTREAM_CHANGED', '飯果介面沒有回傳合法 JSON'); }
    if (!object(data)) pluginError(hg, 'UPSTREAM_CHANGED', '飯果介面回傳格式無效');
    return data;
  }

  async function searchList(keyword, ctx) {
    const values = { reqType: 'search', offset: '0', keyword, quickEngineVersion: '-1', scene: '' };
    const url = BASE + '/xifan/search/getSearchList?' + query(values);
    const data = await fetchJSON(url, ctx);
    const result = object(data.result);
    const items = [], seen = new Set();
    for (const block of list(result.elements)) {
      for (const entry of list(object(block).contents)) {
        const item = mapDrama(object(entry).duanjuVo, BASE);
        if (item && !seen.has(item.id)) { seen.add(item.id); items.push(item); }
      }
    }
    return items;
  }

  async function detail(seriesID, ctx) {
    const hash = seriesID.indexOf('#');
    const duanjuID = hash >= 0 ? seriesID.slice(0, hash) : seriesID;
    const source = hash >= 0 ? seriesID.slice(hash + 1) : '';
    const url = BASE + '/xifan/drama/getDuanjuInfo?' + query({ duanjuId: duanjuID, source });
    const data = await fetchJSON(url, ctx);
    const row = object(data.result);
    const item = mapDrama({ ...row, duanjuId: duanjuID, source }, BASE) || {
      id: SOURCE + ':' + seriesID, title: '第 ' + duanjuID + ' 部短劇', type: 'series', category: '短劇', tags: []
    };
    const episodes = [], seen = new Set();
    for (const [index, entry] of list(row.episodeList).entries()) {
      const node = object(entry);
      const videoURL = firstText(node.playUrl, node.play_url, node.videoUrl);
      if (!videoURL || seen.has(videoURL)) continue;
      const number = integer(firstText(node.index, node.episode, node.sort)) || index + 1;
      seen.add(videoURL);
      episodes.push({ id: SOURCE + ':' + seriesID + ':' + number, index: number, title: truncate(firstText(node.title, node.name) || '第' + number + '集', 256), label: '第' + number + '集', url: videoURL });
    }
    episodes.sort((a, b) => a.index - b.index);
    if (!episodes.length) pluginError(hg, 'UPSTREAM_CHANGED', '飯果詳情沒有可播放分集');
    return { item, episodes };
  }

  const plugin = {
    matchUrl(params) { return plugin.media.matchUrl(params); },
    home: {
      async getSections(params, ctx) {
        const items = [];
        for (const category of CATEGORIES.slice(0, 3)) {
          items.push({ id: category.id, title: category.label, layout: 'row', imageAspect: 'landscape', items: await searchList(category.id, ctx) });
        }
        return { items, next: null };
      }
    },
    catalog: {
      getCategories() { return CATEGORIES.map(category => ({ ...category })); },
      async list({ categoryId }, ctx) {
        const keyword = CATEGORIES.some(category => category.id === text(categoryId)) ? text(categoryId) : DEFAULT_KEYWORD;
        const items = await searchList(keyword, ctx);
        return { items, next: null, total: items.length };
      }
    },
    search: {
      async search({ query: keyword }, ctx) {
        const term = truncate(keyword, 80);
        if (!term) return { items: [], next: null, total: 0 };
        const items = await searchList(term, ctx);
        return { items, next: null, total: items.length };
      }
    },
    media: {
      async getDetail({ id }, ctx) {
        const seriesID = parseId(id);
        if (!seriesID) pluginError(hg, 'INVALID_ARGUMENT', '飯果 ID 無效');
        const result = await detail(seriesID, ctx);
        return {
          ...result.item,
          playlists: [{ id: 'main', episodes: result.episodes.map(({ id: episodeID, index, title, label }) => ({ id: episodeID, index, title, label })) }]
        };
      },
      async resolvePlayback({ episodeId }, ctx) {
        const parsed = parseEpisode(episodeId);
        if (!parsed) pluginError(hg, 'INVALID_ARGUMENT', '飯果分集 ID 無效');
        const result = await detail(parsed.seriesID, ctx);
        const episode = result.episodes.find(entry => entry.index === parsed.number);
        if (!episode) pluginError(hg, 'UPSTREAM_CHANGED', '飯果找不到該分集');
        return {
          streams: [{ url: episode.url, format: /\.m3u8(?:[?#]|$)/i.test(episode.url) ? 'hls' : 'progressive', headers: { Referer: BASE + '/', 'User-Agent': UA } }],
          servers: [{ id: 'main', label: '主線路' }]
        };
      },
      matchUrl({ url }) {
        try {
          const parsed = new URL(url);
          if (parsed.hostname !== 'xifan-api-cn.youlishipin.com') return null;
          if (!/^\/xifan\/drama\/getDuanjuInfo\/?$/i.test(parsed.pathname)) return null;
          const id = parsed.searchParams.get('duanjuId') || '';
          const source = parsed.searchParams.get('source') || '';
          const series = source ? id + '#' + source : id;
          return validSeries(series) ? { mediaId: SOURCE + ':' + series } : null;
        } catch { return null; }
      }
    }
  };
  return plugin;
}
