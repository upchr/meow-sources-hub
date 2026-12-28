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
  updateUrl: 'https://raw.githubusercontent.com/davncl-star/hghub-hongguo-plugins/main/dist/stripchat_asia.js',
  id: 'zhenguojian.stripchatasia',
  name: 'Stripchat 亞洲直播',
  version: '0.6.22',
  protocol: 1,
  description: '中國與亞洲公開直播間。',
  author: 'CoderL98/hghub-plugins (adapted)',
  kind: 'source',
  linkDomains: ['stripchat.com', 'zh.stripchat.com'],
  timeouts: { read: 20, playback: 30 },
  homepage: 'https://zh.stripchat.com/',
};

const BASE = 'https://zh.stripchat.com';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const TAGS = ['tagLanguageChinese', 'tagLanguageJapanese', 'tagLanguageKorean'];
const GROUPS = [{ id: 'asia', label: '亞洲' }];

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

function logoRef(value, base = 'https://static-proxy.strpst.com') {
  const url = publicUrl(value, base);
  if (!url) return undefined;
  const stable = stableImageRef(url);
  if (!stable) return undefined;
  return { url: stable, headers: { Referer: BASE + '/' } };
}

function isAsian(row, context = '') {
  if (!row || typeof row !== 'object') return false;
  const gender = str(row.broadcastGender || row.gender).toLowerCase();
  if (gender !== 'female' && gender !== 'females') return false;
  const country = str(row.country).toLowerCase();
  if (/^(?:cn|tw|jp|kr|hk|mo|sg|my)$/.test(country)) return true;
  const tags = [
    ...(Array.isArray(row.tags) ? row.tags : []),
    ...(Array.isArray(row.lastTagsAliases) ? row.lastTagsAliases : []),
    ...(Array.isArray(row.tagGroups) ? row.tagGroups.flatMap(group => (group && Array.isArray(group.tags) ? group.tags : [])) : []),
    String(context || ''),
  ].join(' ').toLowerCase();
  return /(?:chinese|japanese|korean|taiwan|asian|hong[ -]?kong|singapore|malaysia|中国|中文|日本|韩国|台湾|亞洲|亚洲)/i.test(tags);
}

function itemOf(row, context, groupId) {
  if (!row || typeof row !== 'object') return null;
  const id = str(row.id);
  if (!/^[1-9]\d{5,11}$/.test(id) || !row.username || row.status !== 'public' || row.isLive !== true || !isAsian(row, context)) return null;
  const channel = { id, name: String(row.username), groupId };
  const logo = logoRef(row.previewUrlThumbSmall || row.previewUrlThumbBig || row.avatarUrl);
  if (logo) channel.logo = logo;
  return channel;
}

async function getJson(hg, path, ctx, label) {
  cancelled(hg, ctx);
  const res = await hg.http.fetch({
    url: BASE + path,
    method: 'GET',
    headers: { Referer: BASE + '/', 'User-Agent': UA, Accept: 'application/json' },
    responseType: 'text',
    signal: ctx && ctx.signal,
    timeoutMs: 20000,
    maxBytes: 8 * 1024 * 1024,
    retry: 1,
    credentials: 'omit',
  });
  if (!res.ok) {
    if (res.status === 404) fail(hg, 'NOT_FOUND', '直播間不存在');
    fail(hg, 'UPSTREAM_ERROR', label + '失敗（HTTP ' + res.status + '）');
  }
  let data = res.data;
  if (typeof data === 'string') {
    try { data = JSON.parse(data); } catch (e) { fail(hg, 'UPSTREAM_CHANGED', label + '資料無效'); }
  }
  if (!data || typeof data !== 'object') fail(hg, 'UPSTREAM_CHANGED', label + '資料無效');
  return data;
}

async function remember(hg, entries) {
  const saved = (await hg.storage.get('rooms')) || {};
  const map = saved && typeof saved === 'object' ? saved : {};
  for (const entry of entries) {
    const row = entry && entry.row;
    const id = str(row && row.id);
    const stream = str((row && row.streamName) || id);
    if (!/^[1-9]\d{5,11}$/.test(id) || !/^\d{6,12}$/.test(stream)) continue;
    delete map[id];
    map[id] = { stream, hls: str(row.hlsPlaylist), at: Date.now() };
  }
  const ids = Object.keys(map);
  for (const id of ids.slice(0, Math.max(0, ids.length - 300))) delete map[id];
  await hg.storage.set('rooms', map);
}

async function cachedRoom(hg, id) {
  const rooms = (await hg.storage.get('rooms')) || {};
  const room = rooms[id];
  if (!room || typeof room !== 'object') return null;
  const at = Number(room.at);
  return Number.isFinite(at) && Date.now() - at < 15 * 60 * 1000 ? room : null;
}

async function hlsDomains(hg, ctx) {
  const cached = await hg.storage.get('hlsDomains');
  if (cached && Array.isArray(cached.domains) && Number.isFinite(Number(cached.at)) && Date.now() - Number(cached.at) < 6 * 3600 * 1000) {
    return cached.domains;
  }
  let fallback = [];
  try {
    const data = await getJson(hg, '/api/front/v3/config/static', ctx, '直播設定');
    const match = JSON.stringify(data).match(/"fallbackDomains":(\[[^\]]*\])/);
    const parsed = match ? JSON.parse(match[1]) : [];
    if (Array.isArray(parsed)) {
      fallback = parsed.filter(domain => typeof domain === 'string' && /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(domain));
    }
  } catch (e) {
    if (e && e.code === 'CANCELLED') throw e;
  }
  const domains = [...new Set([...fallback, 'doppiocdn.org'])];
  await hg.storage.set('hlsDomains', { at: Date.now(), domains });
  return domains;
}

async function room(hg, id, ctx) {
  const data = await getJson(hg, '/api/front/v2/models/' + id + '/cam', ctx, '直播間');
  const profile = data.user;
  const user = profile && profile.user;
  const cam = data.cam;
  if (!user || String(user.id) !== id || user.isDeleted === true) fail(hg, 'NOT_FOUND', '直播間不存在');
  const tagged = {
    ...user,
    tags: (profile && profile.tags) || user.tags,
    tagGroups: (profile && profile.tagGroups) || user.tagGroups,
    lastTagsAliases: (profile && profile.lastTagsAliases) || user.lastTagsAliases,
  };
  if (user.status !== 'public' || user.isLive !== true || !isAsian(tagged) || !cam || cam.isCamAvailable !== true) {
    fail(hg, 'CONTENT_LOCKED', '直播間暫不可用');
  }
  return { user, cam };
}

async function listChannels(hg, params, ctx) {
  cancelled(hg, ctx);
  const groupId = params && params.groupId != null ? String(params.groupId) : 'asia';
  if (groupId !== 'asia') fail(hg, 'INVALID_ARGUMENT', '未知直播分組');
  const page = pageOf(hg, params && params.cursor);
  const offset = (page - 1) * 20;
  const responses = await Promise.all(TAGS.map(async tag => {
    const filter = encodeURIComponent(JSON.stringify([[tag]]));
    const data = await getJson(hg, '/api/front/models?limit=20&offset=' + offset + '&primaryTag=girls&filterGroupTags=' + filter, ctx, '直播列表');
    if (!Array.isArray(data.models)) fail(hg, 'UPSTREAM_CHANGED', '直播列表資料格式已變化');
    return { tag, data };
  }));
  const entries = responses.flatMap(({ tag, data }) => data.models.map(row => ({ tag, row })));
  if (!entries.length && !responses.some(({ data }) => Number.isFinite(Number(data.totalCount)))) {
    fail(hg, 'UPSTREAM_CHANGED', '直播列表資料格式已變化');
  }
  const unique = new Map();
  for (const entry of entries) {
    const item = itemOf(entry.row, entry.tag, groupId);
    if (item && !unique.has(item.id)) unique.set(item.id, item);
  }
  await remember(hg, entries.filter(entry => unique.has(str(entry.row && entry.row.id))));
  const hasNext = responses.some(({ data }) => data.models.length === 20);
  return { items: [...unique.values()], next: hasNext ? String(page + 1) : null };
}

async function resolve(hg, params, ctx) {
  cancelled(hg, ctx);
  const id = str(params && params.channelId);
  if (!/^[1-9]\d{5,11}$/.test(id)) fail(hg, 'INVALID_ARGUMENT', '直播間 ID 無效');
  const cached = await cachedRoom(hg, id);
  let stream;
  if (cached) {
    stream = str(cached.stream);
  } else {
    const info = await room(hg, id, ctx);
    stream = str(info.cam.streamName || id);
  }
  if (!/^\d{6,12}$/.test(stream)) fail(hg, 'UPSTREAM_CHANGED', '直播資料無效');
  let current = '';
  if (cached && cached.hls) {
    try {
      const url = new URL(String(cached.hls));
      if (url.protocol === 'https:' && /^[a-z0-9.-]+$/i.test(url.hostname)) current = url.hostname;
    } catch (e) { current = ''; }
  }
  const domains = await hlsDomains(hg, ctx);
  const hosts = [...new Set([current, ...domains.map(domain => 'edge-hls.' + domain)].filter(Boolean))].slice(0, 16);
  return {
    streams: hosts.map(host => ({
      url: 'https://' + host + '/hls/' + stream + '/master/' + stream + '_auto.m3u8?pkey=B0p93vi8Uj6AYyZb',
      kind: 'media',
      format: 'hls',
      live: true,
      label: '直播',
      headers: { Referer: BASE + '/' },
    })),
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
