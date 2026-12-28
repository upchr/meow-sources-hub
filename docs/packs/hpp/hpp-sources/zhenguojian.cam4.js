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
  updateUrl: 'https://raw.githubusercontent.com/davncl-star/hghub-hongguo-plugins/main/dist/cam4.js',
  id: 'zhenguojian.cam4',
  name: 'CAM4',
  version: '0.6.22',
  protocol: 1,
  description: '歐美公開直播間。',
  author: 'CoderL98/hghub-plugins (adapted)',
  kind: 'source',
  linkDomains: ['cam4.com', 'www.cam4.com'],
  timeouts: { read: 20, playback: 30 },
  homepage: 'https://www.cam4.com/',
};

const BASE = 'https://www.cam4.com';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const GROUPS = [
  { id: 'female', label: '女主播' },
  { id: 'male', label: '男主播' },
  { id: 'transgender', label: '跨性別' },
  { id: 'couple', label: '情侶' },
];
const QUERY = 'query getTrendingCamsData($input: BroadcastsInput) { broadcasts(input: $input) {total items {id username showType viewers preview {src poster}}} }';

function fail(hg, code, message) { throw new hg.PluginError(code, message); }
function cancelled(hg, ctx) { if (ctx && ctx.signal && ctx.signal.aborted) fail(hg, 'CANCELLED', '操作已取消'); }
function str(value) { return String(value == null ? '' : value).trim(); }

function pageOf(hg, cursor) {
  const raw = cursor == null || cursor === '' ? '1' : String(cursor);
  if (!/^[1-9]\d{0,5}$/.test(raw)) fail(hg, 'INVALID_ARGUMENT', '分頁游標無效');
  return Number(raw);
}

function publicUrl(value, base) {
  const raw = str(value);
  if (!raw) return '';
  try {
    const url = new URL(raw, base);
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) return '';
    return url.href;
  } catch (e) { return ''; }
}

function parseJson(hg, raw, label) {
  let data = raw;
  if (typeof data === 'string') {
    try { data = JSON.parse(data); } catch (e) { fail(hg, 'UPSTREAM_CHANGED', label + '資料無效'); }
  }
  if (!data || typeof data !== 'object') fail(hg, 'UPSTREAM_CHANGED', label + '資料無效');
  return data;
}

function logoRef(value) {
  const url = publicUrl(value, BASE);
  if (!url) return undefined;
  const stable = stableImageRef(url);
  if (!stable) return undefined;
  return { url: stable, headers: { Referer: BASE + '/' } };
}

function itemOf(row, groupId) {
  if (!row || typeof row !== 'object') return null;
  const id = str(row.username);
  if (!/^[A-Za-z0-9_]{1,80}$/.test(id) || row.showType !== 'PUBLIC_SHOW') return null;
  const channel = { id, name: id, groupId };
  const logo = logoRef(row.preview && row.preview.poster);
  if (logo) channel.logo = logo;
  return channel;
}

async function listChannels(hg, params, ctx) {
  cancelled(hg, ctx);
  const groupId = params && params.groupId != null ? String(params.groupId) : 'female';
  if (!GROUPS.some(group => group.id === groupId)) fail(hg, 'INVALID_ARGUMENT', '未知直播分組');
  const page = pageOf(hg, params && params.cursor);
  const res = await hg.http.fetch({
    url: BASE + '/graph',
    method: 'POST',
    headers: {
      'User-Agent': UA,
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Origin: BASE,
      Referer: BASE + '/',
    },
    body: JSON.stringify({
      readOnly: true,
      query: QUERY,
      variables: { input: { cursor: { first: 20, offset: (page - 1) * 20 }, filters: [], gender: groupId, orderBy: 'trending' } },
    }),
    responseType: 'text',
    signal: ctx && ctx.signal,
    timeoutMs: 30000,
    maxBytes: 8 * 1024 * 1024,
    retry: 1,
    credentials: 'omit',
  });
  if (!res.ok) fail(hg, 'UPSTREAM_ERROR', '直播列表請求失敗（HTTP ' + res.status + '）');
  const data = parseJson(hg, res.data, '直播列表');
  const broadcasts = data.data && data.data.broadcasts;
  if (!broadcasts || !Array.isArray(broadcasts.items)) fail(hg, 'UPSTREAM_CHANGED', '直播列表資料格式已變化');
  const items = [];
  for (const row of broadcasts.items) {
    const item = itemOf(row, groupId);
    if (item) items.push(item);
  }
  const total = Number(broadcasts.total);
  const hasNext = Number.isFinite(total) && page * 20 < total;
  return { items, next: hasNext ? String(page + 1) : null };
}

async function resolve(hg, params, ctx) {
  cancelled(hg, ctx);
  const id = str(params && params.channelId);
  if (!/^[A-Za-z0-9_]{1,80}$/.test(id)) fail(hg, 'INVALID_ARGUMENT', '直播間 ID 無效');
  const res = await hg.http.fetch({
    url: BASE + '/rest/v1.0/profile/' + encodeURIComponent(id) + '/streamInfo',
    method: 'GET',
    headers: { Referer: BASE + '/', 'User-Agent': UA, Accept: 'application/json' },
    responseType: 'text',
    signal: ctx && ctx.signal,
    timeoutMs: 30000,
    maxBytes: 8 * 1024 * 1024,
    retry: 1,
    credentials: 'omit',
  });
  if (res.status === 404) fail(hg, 'NOT_FOUND', '直播間不存在');
  if (!res.ok) fail(hg, 'UPSTREAM_ERROR', '直播請求失敗（HTTP ' + res.status + '）');
  const data = parseJson(hg, res.data, '直播請求');
  const url = publicUrl(data.cdnURL || data.edgeURL, BASE);
  if (!url) fail(hg, 'CONTENT_LOCKED', '直播間暫無可用播放位址');
  return {
    streams: [{
      url,
      kind: 'media',
      format: 'hls',
      live: true,
      label: '直播',
      headers: { Referer: BASE + '/' },
    }],
  };
}

export default function (hg) {
  return {
    live: {
      getGroups() { return GROUPS.map(group => ({ ...group })); },
      listChannels(params, ctx) { return listChannels(hg, params, ctx); },
      resolve(params, ctx) { return resolve(hg, params, ctx); },
    },
  };
}
