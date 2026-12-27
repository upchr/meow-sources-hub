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
  updateUrl: 'https://raw.githubusercontent.com/davncl-star/hghub-hongguo-plugins/main/dist/shorties.js',
  id: 'zhenguojian.shorties',
  name: 'Pornhub Shorties',
  version: '0.6.22',
  protocol: 1,
  kind: 'source',
  description: 'Pornhub Shorties 站源：直式短影音推薦與原生 HLS 播放',
  homepage: 'https://www.pornhub.com/shorties',
  defaultHeaders: { Referer: 'https://www.pornhub.com/' },
  timeouts: { read: 30, playback: 60 },
  linkDomains: ['pornhub.com', 'www.pornhub.com'],
  mature: true
};

const BASE = 'https://www.pornhub.com';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Safari/537.36';
const ID = /^[a-z0-9]{5,64}$/;

function text(value) { return value == null ? '' : String(value).trim(); }
function truncate(value, limit) { const chars = [...text(value)]; return chars.length > limit ? chars.slice(0, limit).join('') : chars.join(''); }
function pluginError(hg, code, message, options) { throw new hg.PluginError(code, message, options); }
function cancelled(hg, ctx) { if (ctx && ctx.signal && ctx.signal.aborted) pluginError(hg, 'CANCELLED', '操作已取消'); }

// 頁面把推薦資料寫成 JSON_SHORTIES = insertAfterNthPosition([...]); 以括號配對取出完整陣列。
function readShorties(html) {
  const m = /JSON_SHORTIES\s*=\s*(?:insertAfterNthPosition\()?\s*(\[)/.exec(html);
  if (!m) return null;
  const start = m.index + m[0].length - 1;
  let depth = 0, quoted = false, escaped = false;
  for (let i = start; i < html.length; i++) {
    const c = html[i];
    if (quoted) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === '[') depth++;
    else if (c === ']' && --depth === 0) {
      try { return JSON.parse(html.slice(start, i + 1)); } catch { return null; }
    }
  }
  return null;
}

function readToken(html) {
  const tag = /<[^>]*\bid=["']shorties["'][^>]*>/i.exec(html)?.[0];
  const token = tag && /\bdata-token=["']([^"']+)["']/i.exec(tag)?.[1];
  return token ? token : null;
}

function readNumber(html, name) {
  const value = Number(new RegExp(name + '\\s*=\\s*(\\d+)').exec(html)?.[1]);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export default function createPlugin(hg) {
  const sessions = new Map();
  let nextSession = 0;

  async function page(path, ctx, options = {}) {
    cancelled(hg, ctx);
    const url = path.startsWith('http') ? path : BASE + path;
    const response = await hg.http.fetch({
      url, method: 'GET',
      headers: { 'User-Agent': UA, Referer: BASE + '/', ...(options.headers || {}) },
      responseType: 'text', signal: ctx && ctx.signal, timeoutMs: 28000, maxBytes: 8 * 1024 * 1024, retry: 1
    });
    if (response.status === 404) pluginError(hg, 'NOT_FOUND', '影片不存在');
    if (!response.ok) pluginError(hg, 'UPSTREAM_ERROR', 'Pornhub Shorties 請求失敗', { details: { status: response.status } });
    const body = text(response.data);
    if (!body) pluginError(hg, 'PARSE', '短影音資料為空');
    if (body.length > 4 * 1024 * 1024) pluginError(hg, 'PARSE', '短影音資料解析失敗');
    return body;
  }

  function item(v) {
    const id = text(v && v.vkey);
    const title = text(v && v.videoTitle);
    if (!ID.test(id) || !title) return null;
    const raw = [v.largePreviewUrl, v.imageUrl].find(u => typeof u === 'string' && /^https:\/\//.test(u) && !/blank\.gif/.test(u));
    if (!raw) return null;
    const entry = {
      id, title: truncate(title, 256), type: 'short', entryEpisodeId: id,
      cover: { url: stableImageRef(raw), headers: { Referer: BASE + '/', Accept: 'image/jpeg' } }
    };
    const name = text(v.name);
    if (name) entry.author = { id: text(v.entityId) || name, name: truncate(name, 120) };
    const likes = Number(v.likeNumber);
    if (Number.isFinite(likes) && likes >= 0) entry.stats = { likes };
    return entry;
  }

  function encodeCursor(state) { return JSON.stringify(state); }
  function decodeCursor(value) {
    let state;
    try { state = JSON.parse(value); } catch { state = null; }
    if (!state || !Number.isSafeInteger(state.seed) || state.seed < 0
      || !Number.isSafeInteger(state.offset) || state.offset < 0
      || !Number.isSafeInteger(state.session) || state.session < 1
      || !Number.isSafeInteger(state.batch) || state.batch < 1) pluginError(hg, 'INVALID_ARGUMENT', '分頁游標無效');
    return state;
  }

  async function findVideo(id, ctx) {
    const rows = readShorties(await page('/shorties/' + id, ctx));
    if (!Array.isArray(rows)) pluginError(hg, 'PARSE', '短影音資料解析失敗');
    const video = rows.find(row => row && text(row.vkey) === id);
    if (!video) pluginError(hg, 'NOT_FOUND', '影片不存在');
    return video;
  }

  return {
    feed: {
      async list({ cursor, limit }, ctx) {
        if (!cursor) {
          const html = await page('/shorties', ctx);
          const token = readToken(html), seed = readNumber(html, 'ddSeed'), offset = readNumber(html, 'ddOffset');
          const rows = readShorties(html);
          if (!token || seed == null || offset == null || !Array.isArray(rows)) pluginError(hg, 'PARSE', '短影音分頁資料無效');
          const session = ++nextSession;
          sessions.set(session, token);
          while (sessions.size > 8) sessions.delete(sessions.keys().next().value);
          return { items: rows.map(item).filter(Boolean), next: encodeCursor({ seed, offset, session, batch: 1 }) };
        }
        const state = decodeCursor(cursor);
        const token = sessions.get(state.session);
        if (!token) pluginError(hg, 'CONFIG', '請重新整理短影片清單');
        const body = await page('/shorties/get?seed=' + state.seed + '&offset=' + state.offset + '&token=' + encodeURIComponent(token) + '&orientation=straight', ctx, {
          headers: { 'X-Request-Token': token, Accept: 'application/json', Referer: BASE + '/shorties' }
        });
        let data;
        try { data = JSON.parse(body); } catch { pluginError(hg, 'PARSE', '短影音資料解析失敗'); }
        if (!data || !Array.isArray(data.videos)) pluginError(hg, 'PARSE', '短影音資料解析失敗');
        const items = data.videos.map(item).filter(Boolean);
        const seed = Number(data.seed), offset = Number(data.offset);
        const hasNext = data.isEmpty !== true && items.length > 0 && Number.isSafeInteger(seed) && Number.isSafeInteger(offset);
        return { items, next: hasNext ? encodeCursor({ seed, offset, session: state.session, batch: state.batch + 1 }) : null };
      }
    },

    media: {
      async getDetail({ id }, ctx) {
        const work = text(id);
        if (!ID.test(work)) pluginError(hg, 'INVALID_ARGUMENT', 'Shorties ID 無效');
        const video = await findVideo(work, ctx);
        const entry = item(video);
        if (!entry) pluginError(hg, 'PARSE', '短影音資料解析失敗');
        return {
          ...entry,
          description: truncate(typeof video.intro === 'string' ? video.intro : '', 1000),
          playlists: [{ id: 'main', label: '正片', episodes: [{ id: work, index: 1, title: truncate(text(video.videoTitle), 120) || '正片' }] }],
          episodeCount: 1
        };
      },

      async resolvePlayback({ episodeId }, ctx) {
        const work = text(episodeId);
        if (!ID.test(work)) pluginError(hg, 'INVALID_ARGUMENT', 'Shorties 分集 ID 無效');
        const video = await findVideo(work, ctx);
        const streams = [], seen = new Set();
        for (const entry of Array.isArray(video.mediaDefinitions) ? video.mediaDefinitions : []) {
          if (!entry || entry.format !== 'hls') continue;
          const url = text(entry.videoUrl), quality = Number(entry.quality);
          if (!/^https:\/\//.test(url) || !Number.isInteger(quality) || quality < 144 || quality > 4320 || seen.has(url)) continue;
          seen.add(url);
          streams.push({ url, kind: 'media', format: 'hls', label: quality + 'P', quality, headers: { Referer: BASE + '/shorties' } });
        }
        if (!streams.length) pluginError(hg, 'UNSUPPORTED', '此影片暫無可用播放地址');
        streams.sort((a, b) => b.quality - a.quality);
        const preferred = streams.find(stream => stream.quality <= 720) || streams[streams.length - 1];
        for (const stream of streams) delete stream.quality;
        preferred.preferred = true;
        return { streams, expiresAt: Date.now() + 3600000, playPage: BASE + '/shorties/' + work };
      },

      matchUrl({ url }) {
        try {
          const parsed = new URL(url);
          if (!/(^|\.)pornhub\.com$/i.test(parsed.hostname)) return null;
          const match = /^\/shorties\/([a-z0-9]{5,64})\/?$/.exec(parsed.pathname);
          return match ? { mediaId: match[1] } : null;
        } catch { return null; }
      }
    }
  };
}
