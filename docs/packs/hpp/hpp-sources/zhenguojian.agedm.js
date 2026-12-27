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
  category: 'anime',
  updateUrl: 'https://raw.githubusercontent.com/davncl-star/hghub-hongguo-plugins/main/dist/agedm.js',
  id: 'zhenguojian.agedm',
  name: 'AGE動漫',
  version: '0.6.22',
  protocol: 1,
  kind: 'source',
  description: 'AGE 動漫番劇來源（測試站源）',
  homepage: 'https://m.agedm.io/',
  defaultHeaders: { Referer: 'https://m.agedm.io/' },
  timeouts: { read: 20, playback: 20 }
};

const SITE = 'https://m.agedm.io';
const API = 'https://api.agedm.io/v2/';
const UA = 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36';
const CATEGORIES = [
  { id: 'tv', label: 'TV番劇', query: 'TV' },
  { id: 'ova', label: 'OVA', query: 'OVA' },
  { id: 'theater', label: '劇場版', query: '剧场版' },
  { id: 'all', label: '全部', query: '' }
];

function object(value) { return value && typeof value === 'object' && !Array.isArray(value) ? value : {}; }
function list(value) { return Array.isArray(value) ? value : []; }
function text(value) { return value == null ? '' : String(value).trim(); }
function firstText(...values) { for (const value of values) { const out = text(value); if (out) return out; } return ''; }
function integer(value) { const n = Number(value); return Number.isSafeInteger(n) && n > 0 ? n : 0; }
function episodeNumber(title, fallback) {
  const match = /第\s*(\d+)\s*[集話话期]/i.exec(text(title));
  if (!match) return fallback;
  const number = Number(match[1]);
  return Number.isSafeInteger(number) && number >= 0 ? number : fallback;
}
function numericID(value) { const raw = text(value); return /^[0-9]{1,32}$/.test(raw) && integer(raw) > 0; }
function pluginError(hg, code, message, options) { throw new hg.PluginError(code, message, options); }
function cancelled(hg, ctx) { if (ctx.signal.aborted) pluginError(hg, 'CANCELLED', '操作已取消'); }
function truncate(value, limit) { const chars = [...text(value)]; return chars.length > limit ? chars.slice(0, limit).join('') : chars.join(''); }

function coverURL(value) {
  const raw = text(value);
  if (!raw) return '';
  if (/^https?:\/\//i.test(raw)) return raw;
  return SITE + (raw.startsWith('/') ? '' : '/') + raw;
}
function mapDrama(row) {
  const data = object(row);
  const id = firstText(data.id, data.AID);
  const title = firstText(data.name, data.Title);
  if (!numericID(id) || !title) return null;
  const tags = [];
  for (const tag of [...list(data.tags_arr), ...list(data.tags)]) {
    const name = truncate(tag, 48);
    if (name && !tags.includes(name)) tags.push(name);
  }
  if (typeof data.tags === 'string') for (const tag of data.tags.split(/[\s,，]+/)) {
    const name = truncate(tag, 48);
    if (name && !tags.includes(name)) tags.push(name);
  }
  const item = {
    id: 'agedm:' + id,
    title: truncate(title, 256),
    type: 'anime',
    description: truncate(firstText(data.intro, data.intro_clean, data.plot), 12000),
    tags,
    category: firstText(data.type, data.plot) || '動漫'
  };
  const cover = coverURL(firstText(data.cover, data.PicSmall));
  if (cover) item.cover = { url: cover, headers: { Referer: SITE + '/' } };
  if (data.status) item.status = /完结/.test(text(data.status)) ? 'finished' : 'ongoing';
  const year = integer(firstText(data.year));
  if (year >= 1900 && year <= 2200) item.year = year;
  if (firstText(data.type)) item.badge = truncate(firstText(data.type), 8);
  const episodeCount = integer(firstText(data.episode_cnt, data.totalEpisodeNum));
  if (episodeCount) item.episodeCount = episodeCount;
  return item;
}

export default function createPlugin(hg) {
  async function api(route, ctx) {
    cancelled(hg, ctx);
    const response = await hg.http.fetch({
      url: API + route,
      headers: { 'User-Agent': UA, Accept: 'application/json, text/plain, */*', 'Accept-Language': 'zh-CN,zh;q=0.9', Referer: SITE + '/', Origin: SITE },
      responseType: 'text', signal: ctx.signal, timeoutMs: 20000, maxBytes: 8 * 1024 * 1024, retry: 1,
      credentials: 'omit', cache: { ttlSec: 300, staleIfErrorSec: 86400 }
    });
    if (!response.ok) pluginError(hg, 'UPSTREAM_ERROR', 'AGE 介面暫時不可用', { retryable: response.status >= 500, details: { status: response.status } });
    let data;
    try { data = JSON.parse(text(response.data)); }
    catch { pluginError(hg, 'UPSTREAM_CHANGED', 'AGE 介面沒有回傳合法 JSON'); }
    const code = firstText(data?.code);
    if (code && code !== '200') pluginError(hg, 'UPSTREAM_ERROR', 'AGE 介面拒絕了請求', { details: { code, message: firstText(data?.message) } });
    return data;
  }

  async function categoryPage(entry, page, ctx) {
    const route = entry.query ? 'search?query=' + encodeURIComponent(entry.query) + '&page=' + page : 'catalog?page=' + page;
    const data = await api(route, ctx);
    const rows = entry.query ? list(object(data.data).videos) : list(data.videos);
    if (!rows.length) pluginError(hg, 'UPSTREAM_CHANGED', 'AGE 分類為空');
    const items = [], seen = new Set();
    for (const row of rows) {
      const item = mapDrama(row);
      if (!item) pluginError(hg, 'UPSTREAM_CHANGED', 'AGE 分類包含無效劇集');
      if (seen.has(item.id)) pluginError(hg, 'UPSTREAM_CHANGED', 'AGE 分類包含重複劇集');
      seen.add(item.id); items.push(item);
    }
    const total = integer(entry.query ? object(data.data).total : data.total);
    return { items, hasMore: total > 0 ? page * 24 < total : rows.length >= 24 };
  }

  async function catalogPage(page, ctx) {
    const data = await api('catalog?page=' + page, ctx);
    const rows = list(data.videos);
    if (!rows.length) pluginError(hg, 'UPSTREAM_CHANGED', 'AGE 目錄為空');
    const items = [], seen = new Set();
    for (const row of rows) {
      const item = mapDrama(row);
      if (!item) pluginError(hg, 'UPSTREAM_CHANGED', 'AGE 目錄包含無效劇集');
      if (seen.has(item.id)) pluginError(hg, 'UPSTREAM_CHANGED', 'AGE 目錄包含重複劇集');
      seen.add(item.id); items.push(item);
    }
    const total = integer(data.total);
    return { items, hasMore: total > 0 ? page * 10 < total : rows.length >= 10 };
  }

  async function detail(seriesID, ctx) {
    const data = await api('detail/' + encodeURIComponent(seriesID), ctx);
    const row = object(data.video);
    const item = mapDrama(row);
    if (!item || item.id !== 'agedm:' + seriesID) pluginError(hg, 'UPSTREAM_CHANGED', 'AGE 詳情與請求劇集不符');
    const vip = text(data.player_vip).split(',').filter(Boolean);
    // playlists 以線路為 key，同一集會在每條線路各出現一次；用集數當唯一鍵合併，
    // 否則 6 條線路各 12 集會被算成 60 集。id 沿用首條提供該集的線路，向後相容舊進度。
    const byNumber = new Map();
    for (const [line, pairs] of Object.entries(object(row.playlists))) {
      for (let index = 0; index < list(pairs).length; index++) {
        const pair = list(pairs)[index];
        const title = firstText(list(pair)[0]) || '第 ' + (index + 1) + ' 集';
        const number = episodeNumber(title, index + 1);
        if (!byNumber.has(number)) byNumber.set(number, { number, title: truncate(title, 256), line, vip: vip.includes(line) });
      }
    }
    const episodes = [...byNumber.values()].sort((a, b) => a.number - b.number).map(entry => ({
      id: 'agedm:' + seriesID + ':' + entry.line + ':' + entry.number,
      index: entry.number,
      episodeNumber: entry.number,
      title: entry.title,
      label: entry.title,
      serverId: entry.line,
      vip: entry.vip
    }));
    if (!episodes.length) pluginError(hg, 'UPSTREAM_CHANGED', 'AGE 詳情沒有分集');
    return { ...item, episodeCount: episodes.length, playlists: [{ id: 'main', episodes }] };
  }

  function parseEpisode(id) {
    const parts = text(id).split(':');
    return parts.length === 4 && parts[0] === 'agedm' && numericID(parts[1]) ? { seriesID: parts[1], line: parts[2], index: integer(parts[3]) } : null;
  }

  async function playerVurl(encoded, ctx) {
    const response = await hg.http.fetch({
      url: 'https://m3u8.wuzhoupai.com:8443/?url=' + encoded,
      headers: { 'User-Agent': UA, Referer: SITE + '/' },
      responseType: 'text', signal: ctx.signal, timeoutMs: 20000, maxBytes: 2 * 1024 * 1024, retry: 1,
      credentials: 'omit', cache: { ttlSec: 300, staleIfErrorSec: 86400 }
    });
    if (!response.ok) return '';
    const match = /var Vurl\s*=\s*'([^']*)'/.exec(text(response.data));
    return match ? firstText(match[1]) : '';
  }

  function positionOf(entries, number) {
    for (let index = 0; index < entries.length; index++) {
      const pair = list(entries[index]);
      if (episodeNumber(firstText(pair[0]), index + 1) === number) return index;
    }
    return -1;
  }

  async function playback(parsed, ctx) {
    const data = await api('detail/' + encodeURIComponent(parsed.seriesID), ctx);
    const playlists = object(object(data.video).playlists);
    const base = firstText(object(data.player_jx).zj, object(data.player_jx).vip);
    if (!/^https?:\/\//i.test(base)) pluginError(hg, 'UPSTREAM_CHANGED', 'AGE 播放器線路無效');
    // 各線路的陣列位置可能不同（例如只有 8 集），用集數重新定位而不是直接用 index-1。
    const positions = new Map();
    for (const [line, pairs] of Object.entries(playlists)) {
      const position = positionOf(list(pairs), parsed.index);
      if (position >= 0) positions.set(line, position);
    }
    const primaryLine = positions.has(parsed.line) ? parsed.line : [...positions.keys()][0];
    if (!primaryLine) pluginError(hg, 'UPSTREAM_CHANGED', 'AGE 找不到指定分集');
    const lines = [primaryLine, ...Object.keys(playlists).filter(line => line !== primaryLine && positions.has(line))];
    const servers = [], errors = [];
    for (const line of lines) {
      const position = positions.get(line);
      if (position === undefined) continue;
      const encoded = firstText(list(list(playlists[line])[position])[1]);
      if (!encoded) continue;
      let vurl = '';
      try { vurl = await playerVurl(encoded, ctx); }
      catch (error) { errors.push(line + ':' + (error?.message || 'HTTP error')); continue; }
      if (/^https?:\/\//i.test(vurl) && /\.m3u8(?:[?#]|$)/i.test(vurl)) {
        return {
          streams: [{ url: vurl, format: 'hls', serverId: line, headers: { Referer: SITE + '/', 'User-Agent': UA } }],
          servers: servers.concat([{ id: line, label: line }]),
          note: 'AGE 播放器解析出的原生 HLS 流'
        };
      }
      servers.push({ id: line, label: line });
    }
    const position = positions.get(primaryLine);
    if (position === undefined) pluginError(hg, 'UPSTREAM_CHANGED', 'AGE 找不到指定分集');
    const playerURL = base + firstText(list(list(playlists[primaryLine])[position])[1]);
    return {
      streams: [{ url: playerURL, format: 'progressive', serverId: primaryLine, external: { app: 'browser', mime: 'text/html' } }],
      servers,
      note: errors.length ? '此源播放器需外部瀏覽器：' + errors.slice(0, 2).join('; ') : '此源為第三方 iframe 雲播放器，播放需在瀏覽器／WebView 中完成'
    };
  }

  return {
    home: {
      async getSections(params, ctx) {
        const data = await api('recommend', ctx);
        const items = list(data.videos).map(mapDrama).filter(Boolean);
        return { items: [{ id: 'recommend', title: 'AGE 推薦', layout: 'row', imageAspect: 'portrait', items }], next: null };
      }
    },
    catalog: {
      getCategories() { return CATEGORIES.map(entry => ({ id: entry.id, label: entry.label })); },
      async list({ categoryId, cursor }, ctx) {
        const entry = CATEGORIES.find(item => item.id === categoryId) || CATEGORIES[CATEGORIES.length - 1];
        let state = {};
        if (cursor) { try { state = JSON.parse(cursor); } catch { pluginError(hg, 'INVALID_ARGUMENT', '分頁游標無效'); } }
        const page = integer(state.page) || 1;
        const result = await categoryPage(entry, page, ctx);
        return { items: result.items, next: result.hasMore ? JSON.stringify({ page: page + 1, categoryId: entry.id }) : null, total: result.items.length };
      }
    },
    search: {
      async search({ query }, ctx) {
        const keyword = truncate(query, 80);
        if (!keyword) return { items: [], next: null };
        const data = await api('search?query=' + encodeURIComponent(keyword), ctx);
        const items = list(object(data.data).videos).map(mapDrama).filter(Boolean);
        return { items, next: null, total: integer(object(data.data).total) || items.length };
      }
    },
    media: {
      async getDetail({ id }, ctx) {
        const seriesID = text(id).startsWith('agedm:') ? text(id).slice(6) : text(id);
        if (!numericID(seriesID)) pluginError(hg, 'INVALID_ARGUMENT', 'AGE 劇集 ID 無效');
        return detail(seriesID, ctx);
      },
      async resolvePlayback({ episodeId }, ctx) {
        const parsed = parseEpisode(episodeId);
        if (!parsed) pluginError(hg, 'INVALID_ARGUMENT', 'AGE 分集 ID 無效');
        return playback(parsed, ctx);
      },
      matchUrl({ url }) {
        try {
          const parsed = new URL(url);
          if (parsed.hostname !== 'm.agedm.io' && parsed.hostname !== 'www.agedm.io' && parsed.hostname !== 'agedm.io') return null;
          const match = /^\/detail\/([0-9]{1,32})$/.exec(parsed.pathname);
          return match ? { mediaId: 'agedm:' + match[1] } : null;
        } catch { return null; }
      }
    }
  };
}
