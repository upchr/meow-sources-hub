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
  updateUrl: 'https://raw.githubusercontent.com/davncl-star/hghub-hongguo-plugins/main/dist/maoguo.js',
  id: 'zhenguojian.maoguo',
  name: '貓果',
  version: '0.6.22',
  protocol: 1,
  kind: 'source',
  description: '貓果短劇（七猫）：目錄、搜尋、分集與播放',
  homepage: 'https://api-store.qmplaylet.com/',
  defaultHeaders: { Referer: 'https://api-store.qmplaylet.com/' },
  timeouts: { read: 20, detail: 20, playback: 20 }
};

const SOURCE = 'maoguo';
const BASE = 'https://api-store.qmplaylet.com';
const READ = 'https://api-read.qmplaylet.com';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const CATEGORIES = [{ id: '0', label: '推荐' }];
// 以下 device / channel / track / key 常數取自上游 App 內建公開參數，不是使用者憑據。
const MAOGUO_KEY = 'd3dGiJc651gSQ8w1';
const TRACK_ID = 'ec1280db127955061754851657967';
// 官方 API 目前所有要求簽章的請求回 44010120「验签失败」（實測 2026-12-03）。
// 以下為公開代理 API（無需帳號/密鑰），僅作官方回空/驗簽失敗時的降級來源。
const PROXY_SITES = ['https://api.suyanw.cn/api/qimao_duanju.php', 'https://itapi.top/api/qmdj', 'https://xiaoqi.icofun.cn/API/qimao_duanju.php'];
const PROXY_KEYWORD = '短劇';
const CHAR_MAP = {
  '+': 'P', '/': 'X', '0': 'M', '1': 'U', '2': 'l', '3': 'E', '4': 'r', '5': 'Y', '6': 'W', '7': 'b', '8': 'd', '9': 'J',
  A: '9', B: 's', C: 'a', D: 'I', E: '0', F: 'o', G: 'y', H: '_', I: 'H', J: 'G', K: 'i', L: 't',
  M: 'g', N: 'N', O: 'A', P: '8', Q: 'F', R: 'k', S: '3', T: 'h', U: 'f', V: 'R', W: 'q', X: 'C',
  Y: '4', Z: 'p', a: 'm', b: 'B', c: 'O', d: 'u', e: 'c', f: '6', g: 'K', h: 'x', i: '5', j: 'T',
  k: '-', l: '2', m: 'z', n: 'S', o: 'Z', p: '1', q: 'V', r: 'v', s: 'j', t: 'Q', u: '7', v: 'D',
  w: 'w', x: 'n', y: 'L', z: 'e'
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
function validSeries(value) { const raw = text(value); return /^[0-9]{1,32}$/.test(raw) && integer(raw) > 0; }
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
function authHeaders(hg) {
  const payload = {
    static_score: '0.8', uuid: '00000000-7fc7-08dc-0000-000000000000',
    'device-id': '20250220125449b9b8cac84c2dd3d035c9052a2572f7dd0122edde3cc42a70',
    mac: '', sourceuid: 'aa7de295aad621a6', 'refresh-type': '0', model: '22021211RC',
    'wlb-imei': '', 'client-id': 'aa7de295aad621a6', brand: 'Redmi', oaid: '',
    'oaid-no-cache': '', 'sys-ver': '12', 'trusted-id': '', 'phone-level': 'H',
    imei: '', 'wlb-uid': 'aa7de295aad621a6', 'session-id': String(Date.now())
  };
  const json = '{' + Object.keys(payload).sort().map(key => JSON.stringify(key) + ':' + JSON.stringify(payload[key])).join(',') + '}';
  const encoded = hg.codec.base64Encode(hg.codec.utf8Encode(json));
  let qmParams = '';
  for (const char of encoded) qmParams += Object.prototype.hasOwnProperty.call(CHAR_MAP, char) ? CHAR_MAP[char] : char;
  const sign = md5(hg, 'AUTHORIZATION=app-version=10001application-id=com.duoduo.readchannel=unknownis-white=net-env=5platform=androidqm-params=' + qmParams + 'reg=' + MAOGUO_KEY);
  return {
    'net-env': '5', reg: '', channel: 'unknown', 'is-white': '', platform: 'android',
    'application-id': 'com.duoduo.read', 'app-version': '10001', 'User-Agent': 'webviewversion/0',
    'qm-params': qmParams, sign, Accept: 'application/json', 'X-Requested-With': 'com.duoduo.read'
  };
}

function mapDrama(row, base) {
  const data = object(row);
  const seriesID = firstText(data.playlet_id, data.playletId, data.id);
  if (!validSeries(seriesID)) return null;
  const title = stripTags(firstText(data.title, data.playlet_name, data.name));
  if (!title) return null;
  const tags = tagsOf(data.tags, data.tag_list);
  const item = {
    id: SOURCE + ':' + seriesID, title: truncate(title, 256), type: 'series',
    description: truncate(stripTags(firstText(data.intro, data.description, data.desc)), 12000),
    category: tags.join(', ') || '短劇', tags
  };
  const count = integer(firstText(data.total_episode_num, data.totalEpisodeNum, data.total));
  if (count) item.episodeCount = count;
  const cover = coverURL(firstText(data.image_link, data.imageLink, data.cover, data.cover_url), base);
  if (cover) item.cover = { url: cover, headers: { Referer: BASE + '/' } };
  return item;
}

export default function createPlugin(hg) {
  async function fetchJSON(url, ctx, options = {}) {
    cancelled(hg, ctx);
    const response = await hg.http.fetch({
      url, method: options.method || 'GET', body: options.body,
      headers: { Accept: 'application/json', 'Accept-Language': 'zh-CN,zh;q=0.9', Referer: BASE + '/', 'User-Agent': UA, ...object(options.headers) },
      responseType: 'text', signal: ctx.signal, timeoutMs: 20000, maxBytes: 8 * 1024 * 1024, retry: 1,
            ...(options.method ? {} : { credentials: 'omit', cache: { ttlSec: 300, staleIfErrorSec: 86400 } })
    });
    if (!response.ok) pluginError(hg, 'UPSTREAM_ERROR', '貓果介面暫時不可用', { retryable: response.status >= 500, details: { status: response.status } });
    let data;
    try { data = JSON.parse(text(response.data)); } catch { pluginError(hg, 'UPSTREAM_CHANGED', '貓果介面沒有回傳合法 JSON'); }
    if (!object(data)) pluginError(hg, 'UPSTREAM_CHANGED', '貓果介面回傳格式無效');
    return data;
  }

  async function proxyJSON(values, ctx) {
    let last = null;
    for (const proxy of PROXY_SITES) {
      try {
        const data = await fetchJSON(proxy + '?' + query(values), ctx, { headers: { Referer: proxy + '/', 'User-Agent': UA } });
        if (object(data).errors) { last = new Error('代理拒絕請求'); continue; }
        return data;
      } catch (error) {
        if (error && error.code === 'CANCELLED') throw error;
        last = error;
      }
    }
    throw last || pluginError(hg, 'UPSTREAM_ERROR', '貓果代理來源不可用');
  }

  async function catalog(page, categoryID, ctx) {
    const tag = /^[0-9]{1,18}$/.test(categoryID) ? categoryID : '0';
    const values = { tag_id: tag, playlet_privacy: '1', operation: '1' };
    if (page > 1) values.next_id = String(page);
    values.sign = md5(hg, (page > 1 ? 'next_id=' + page : '') + 'operation=1playlet_privacy=1tag_id=' + tag + MAOGUO_KEY);
    const url = BASE + '/api/v1/playlet/index?' + query(values);
    const data = await fetchJSON(url, ctx, { headers: authHeaders(hg) });
    let rows = list(object(data.data).list);
    if (!rows.length) {
      const proxy = await proxyJSON({ name: PROXY_KEYWORD, page: String(page) }, ctx);
      rows = list(object(proxy.data).list);
    }
    const items = [], seen = new Set();
    for (const row of rows) {
      const item = mapDrama(row, BASE);
      if (item && !seen.has(item.id)) { seen.add(item.id); items.push(item); }
    }
    return { items, hasMore: items.length > 0 && page < 50 };
  }

  async function detail(seriesID, ctx) {
    const sign = md5(hg, 'playlet_id=' + seriesID + MAOGUO_KEY);
    const url = READ + '/player/api/v1/playlet/info?' + query({ playlet_id: seriesID, sign });
    const data = await fetchJSON(url, ctx, { headers: authHeaders(hg) });
    let row = object(data.data);
    if (!list(row.play_list).length) {
      const proxy = await proxyJSON({ id: seriesID }, ctx);
      row = object(proxy.data);
    }
    const item = mapDrama(row, BASE) || {
      id: SOURCE + ':' + seriesID, title: '第 ' + seriesID + ' 部短劇', type: 'series', category: '短劇', tags: []
    };
    const episodes = [], seen = new Set();
    for (const [index, entry] of list(row.play_list).entries()) {
      const node = object(entry);
      const videoURL = firstText(node.video_url, node.videoUrl, node.url);
      if (!videoURL || seen.has(videoURL)) continue;
      const number = integer(firstText(node.sort, node.episode, node.index)) || index + 1;
      seen.add(videoURL);
      episodes.push({ id: SOURCE + ':' + seriesID + ':' + number, index: number, title: truncate(firstText(node.title, node.name) || '第' + number + '集', 256), label: '第' + number + '集', url: videoURL });
    }
    episodes.sort((a, b) => a.index - b.index);
    if (!episodes.length) pluginError(hg, 'UPSTREAM_CHANGED', '貓果詳情沒有可播放分集');
    return { item, episodes };
  }

  const plugin = {
    matchUrl(params) { return plugin.media.matchUrl(params); },
    home: {
      async getSections(params, ctx) {
        const items = [];
        for (const category of CATEGORIES) {
          const result = await catalog(1, category.id, ctx);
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
        const result = await catalog(page, text(categoryId), ctx);
        return { items: result.items, next: result.hasMore ? JSON.stringify({ page: page + 1, categoryId: text(categoryId) }) : null, total: result.items.length };
      }
    },
    search: {
      async search({ query: keyword }, ctx) {
        const term = truncate(keyword, 80);
        if (!term) return { items: [], next: null, total: 0 };
        const sign = md5(hg, 'extend=page=1read_preference=0track_id=' + TRACK_ID + 'wd=' + term + MAOGUO_KEY);
        const values = { extend: '', page: '1', wd: term, read_preference: '0', track_id: TRACK_ID, sign };
        const url = BASE + '/api/v1/playlet/search?' + query(values);
        const data = await fetchJSON(url, ctx, { headers: authHeaders(hg) });
        let rows = list(object(data.data).list);
        if (!rows.length) {
          const proxy = await proxyJSON({ name: term, page: '1' }, ctx);
          rows = list(object(proxy.data).list);
        }
        const items = [], seen = new Set();
        for (const row of rows) {
          const item = mapDrama(row, BASE);
          if (item && !seen.has(item.id)) { seen.add(item.id); items.push(item); }
        }
        return { items, next: null, total: items.length };
      }
    },
    media: {
      async getDetail({ id }, ctx) {
        const seriesID = parseId(id);
        if (!seriesID) pluginError(hg, 'INVALID_ARGUMENT', '貓果 ID 無效');
        const result = await detail(seriesID, ctx);
        return {
          ...result.item,
          playlists: [{ id: 'main', episodes: result.episodes.map(({ id: episodeID, index, title, label }) => ({ id: episodeID, index, title, label })) }]
        };
      },
      async resolvePlayback({ episodeId }, ctx) {
        const parsed = parseEpisode(episodeId);
        if (!parsed) pluginError(hg, 'INVALID_ARGUMENT', '貓果分集 ID 無效');
        const result = await detail(parsed.seriesID, ctx);
        const episode = result.episodes.find(entry => entry.index === parsed.number);
        if (!episode) pluginError(hg, 'UPSTREAM_CHANGED', '貓果找不到該分集');
        return {
          streams: [{ url: episode.url, format: /\.m3u8(?:[?#]|$)/i.test(episode.url) ? 'hls' : 'progressive', headers: { Referer: BASE + '/', 'User-Agent': UA } }],
          servers: [{ id: 'main', label: '主線路' }]
        };
      },
      matchUrl({ url }) {
        try {
          const parsed = new URL(url);
          if (parsed.hostname !== 'api-store.qmplaylet.com' && parsed.hostname !== 'api-read.qmplaylet.com') return null;
          const id = parsed.searchParams.get('playlet_id') || '';
          return validSeries(id) ? { mediaId: SOURCE + ':' + id } : null;
        } catch { return null; }
      }
    }
  };
  return plugin;
}
