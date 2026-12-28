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
  category: 'adult-live',
  mature: true,
  updateUrl: 'https://raw.githubusercontent.com/davncl-star/hghub-hongguo-plugins/main/dist/xlovecam.js',
  id: 'zhenguojian.xlovecam',
  name: 'XloveCam',
  version: '0.6.22',
  protocol: 1,
  description: '公開直播間。',
  author: 'CoderL98/hghub-plugins (adapted)',
  kind: 'source',
  linkDomains: ['xlovecam.com', 'www.xlovecam.com'],
  timeouts: { read: 20, playback: 30 },
  homepage: 'https://www.xlovecam.com/en/',
};

const BASE = 'https://www.xlovecam.com';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const CATEGORY_PATH = /^\/en\/models\/[a-z0-9-]{1,100}\/$/;
const CHANNEL_ID = /^[A-Za-z0-9_-]{2,80}$/;

function fail(hg, code, message) { throw new hg.PluginError(code, message); }
function cancelled(hg, ctx) { if (ctx && ctx.signal && ctx.signal.aborted) fail(hg, 'CANCELLED', '操作已取消'); }
function str(value) { return String(value == null ? '' : value).trim(); }

function publicUrl(value, base) {
  const raw = str(value);
  if (!raw) return '';
  try {
    const url = new URL(raw, base);
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) return '';
    return url.href;
  } catch (e) { return ''; }
}

function logoRef(value) {
  const url = publicUrl(value, BASE);
  if (!url) return undefined;
  const stable = stableImageRef(url);
  if (!stable) return undefined;
  return { url: stable, headers: { Referer: BASE + '/en/' } };
}

function parseAppData(hg, html) {
  const match = String(html || '').match(/<script[^>]+id=["']app-data["'][^>]*>([\s\S]*?)<\/script>/i);
  if (!match) fail(hg, 'UPSTREAM_CHANGED', '直播資料無效');
  try {
    const data = JSON.parse(match[1]);
    if (!data || typeof data !== 'object') fail(hg, 'UPSTREAM_CHANGED', '直播資料無效');
    return data;
  } catch (e) {
    if (e && e.code === 'UPSTREAM_CHANGED') throw e;
    fail(hg, 'UPSTREAM_CHANGED', '直播資料無效');
  }
}

async function fetchPage(hg, path, ctx) {
  cancelled(hg, ctx);
  const res = await hg.http.fetch({
    url: BASE + path,
    method: 'GET',
    headers: { 'User-Agent': UA, Referer: BASE + '/en/', Accept: 'text/html,application/xhtml+xml' },
    responseType: 'text',
    signal: ctx && ctx.signal,
    timeoutMs: 30000,
    maxBytes: 8 * 1024 * 1024,
    retry: 1,
    credentials: 'omit',
  });
  if (res.status === 404) fail(hg, 'NOT_FOUND', '直播間不存在');
  if (!res.ok) fail(hg, 'UPSTREAM_ERROR', '直播請求失敗（HTTP ' + res.status + '）');
  if (typeof res.data !== 'string' || !res.data) fail(hg, 'UPSTREAM_CHANGED', '直播資料無效');
  return parseAppData(hg, res.data);
}

function itemOf(row, groupId) {
  if (!row || typeof row !== 'object') return null;
  const id = str(row.nickname);
  if (!CHANNEL_ID.test(id) || !str(row.profileImg) || !str(row.hlsPlaylist) || row.showType !== 1) return null;
  const channel = { id, name: id, groupId };
  const logo = logoRef(row.profileImg);
  if (logo) channel.logo = logo;
  return channel;
}

async function getGroups(hg, params, ctx) {
  cancelled(hg, ctx);
  const data = await fetchPage(hg, '/en/', ctx);
  const groups = data.online && data.online.filter && data.online.filter.data;
  if (!Array.isArray(groups)) fail(hg, 'UPSTREAM_CHANGED', '直播資料無效');
  const out = [{ id: '/en/', label: '全部' }];
  const seen = new Set(['/en/']);
  for (const group of groups) {
    const title = str(group && group.title);
    const items = Array.isArray(group && group.itemList) ? group.itemList : [];
    for (const item of items) {
      const uri = str(item && item.uri);
      if (!CATEGORY_PATH.test(uri) || seen.has(uri)) continue;
      seen.add(uri);
      const label = str(item && item.title);
      out.push({ id: uri, label: title && label ? title + ' · ' + label : (label || uri) });
    }
  }
  return out;
}

function encodeForm(input) {
  const pairs = [];
  function add(prefix, value) {
    if (value && typeof value === 'object') {
      for (const [key, child] of Object.entries(value)) add(prefix ? prefix + '[' + key + ']' : key, child);
    } else if (value !== undefined) {
      pairs.push(encodeURIComponent(prefix) + '=' + encodeURIComponent(value == null ? '' : String(value)));
    }
  }
  for (const [key, value] of Object.entries(input)) add(key, value);
  return pairs.join('&');
}

async function listChannels(hg, params, ctx) {
  cancelled(hg, ctx);
  const path = params && params.groupId != null ? String(params.groupId) : '/en/';
  if (path !== '/en/' && !CATEGORY_PATH.test(path)) fail(hg, 'INVALID_ARGUMENT', '未知直播分組');
  let page = 1;
  let next = null;
  const rawCursor = params && params.cursor;
  if (rawCursor != null && rawCursor !== '') {
    let cursor;
    try { cursor = JSON.parse(String(rawCursor)); } catch (e) { fail(hg, 'INVALID_ARGUMENT', '直播分頁參數無效'); }
    if (!cursor || typeof cursor !== 'object' || cursor.path !== path || !Number.isInteger(cursor.page) || cursor.page < 2 ||
        !Number.isInteger(cursor.from) || cursor.from < 25 || cursor.from > 10000 || !Number.isInteger(cursor.time)) {
      fail(hg, 'INVALID_ARGUMENT', '直播分頁參數無效');
    }
    page = cursor.page;
    next = cursor;
  }
  const data = await fetchPage(hg, path, ctx);
  const online = data.online;
  let result = online && online.performerList;
  if (page > 1) {
    const token = data.Config && data.Config.csrfProtectionToken;
    if (typeof token !== 'string' || !token) fail(hg, 'UPSTREAM_CHANGED', '直播資料無效');
    const cursorData = { from: next.from, time: next.time, off: next.off == null ? null : next.off };
    const input = {
      config: {
        filter: (online && online.filter && online.filter.selected) || {},
        nickname: '',
        favorite: 0,
        recent: 0,
        vip: 0,
        sort: { id: (online && online.sort && online.sort.selected) || 35 },
      },
      offset: { from: next.from, length: 25 },
      origin: 'btn-more',
      stat: 0,
      data: cursorData,
      csrfProtectionToken: token,
    };
    cancelled(hg, ctx);
    const res = await hg.http.fetch({
      url: BASE + '/performerAction/onlineList/?x-req=' + page + '&x-off-s=' + next.from,
      method: 'POST',
      headers: {
        'User-Agent': UA,
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-Requested-With': 'XMLHttpRequest',
        Accept: 'application/json',
        Referer: BASE + '/en/',
      },
      body: encodeForm(input),
      responseType: 'text',
      signal: ctx && ctx.signal,
      timeoutMs: 30000,
      maxBytes: 8 * 1024 * 1024,
      retry: 1,
      credentials: 'omit',
    });
    if (!res.ok) fail(hg, 'UPSTREAM_ERROR', '直播列表請求失敗（HTTP ' + res.status + '）');
    let body = res.data;
    if (typeof body === 'string') {
      try { body = JSON.parse(body); } catch (e) { fail(hg, 'UPSTREAM_CHANGED', '直播資料無效'); }
    }
    if (!body || typeof body !== 'object') fail(hg, 'UPSTREAM_CHANGED', '直播資料無效');
    result = body.content;
  }
  if (!result || !Array.isArray(result.performerList)) fail(hg, 'UPSTREAM_CHANGED', '直播資料無效');
  const items = [];
  for (const row of result.performerList) {
    const item = itemOf(row, path);
    if (item) items.push(item);
  }
  const nextQuery = result.nextQuery;
  const hasNext = result.moreItemAvailable === true && nextQuery && Number.isInteger(nextQuery.from) && Number.isInteger(nextQuery.time);
  const cursor = hasNext
    ? JSON.stringify({ page: page + 1, path, from: nextQuery.from, time: nextQuery.time, off: nextQuery.off == null ? null : nextQuery.off })
    : null;
  return { items, next: cursor };
}

function performer(data, id) {
  const p = (data.chat && data.chat.performerInfo && data.chat.performerInfo.performer) ||
    (data.bioPageData && data.bioPageData.performer);
  if (!p || String(p.nickname || '').toLowerCase() !== id.toLowerCase()) return null;
  const stream = p.liveStreamInfo || p.streamInfo || {};
  return {
    nickname: p.nickname,
    profileImg: p.profileImg || stream.profileImg,
    hlsPlaylist: stream.hlsPlaylist || p.hlsPlaylistFree,
    rating: stream.rating,
    showType: stream.showType != null ? stream.showType : p.showType,
    online: p.online != null ? p.online : p.isOnline,
  };
}

async function resolve(hg, params, ctx) {
  cancelled(hg, ctx);
  const id = str(params && params.channelId);
  if (!CHANNEL_ID.test(id)) fail(hg, 'INVALID_ARGUMENT', '直播間 ID 無效');
  const data = await fetchPage(hg, '/en/model/' + encodeURIComponent(id.toLowerCase()) + '/', ctx);
  const info = performer(data, id);
  if (!info) fail(hg, 'NOT_FOUND', '直播間不存在');
  if (info.showType !== 1 || !(info.online === 1 || info.online === true)) fail(hg, 'CONTENT_LOCKED', '直播間不存在或已下線');
  const url = publicUrl(info.hlsPlaylist, BASE);
  if (!url) fail(hg, 'CONTENT_LOCKED', '直播間暫無可用播放位址');
  return {
    streams: [{
      url,
      kind: 'media',
      format: 'hls',
      live: true,
      label: '直播',
      headers: { Referer: BASE + '/en/' },
    }],
  };
}

export default function (hg) {
  return {
    live: {
      getGroups(params, ctx) { return getGroups(hg, params, ctx); },
      listChannels(params, ctx) { return listChannels(hg, params, ctx); },
      resolve(params, ctx) { return resolve(hg, params, ctx); },
    },
  };
}
