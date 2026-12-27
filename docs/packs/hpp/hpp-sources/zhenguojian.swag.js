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
  mature: true,
  updateUrl: 'https://raw.githubusercontent.com/davncl-star/hghub-hongguo-plugins/main/dist/swag.js',
  id: 'zhenguojian.swag',
  name: 'SWAG 短影片',
  version: '0.6.22',
  protocol: 1,
  kind: 'source',
  description: 'SWAG 站源：短影片推薦、詳情與 AES-HLS 原生播放',
  homepage: 'https://swag.live',
  defaultHeaders: { Referer: 'https://swag.live/' },
  timeouts: { read: 30, playback: 60 },
  linkDomains: ['swag.live', 'www.swag.live']
};

const API = 'https://api.swag.live';
const PUBLIC = 'https://public.swag.live';
const BASE = 'https://swag.live';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Safari/537.36';
const ID = /^[a-f0-9]{24}$/;
const WORK = /^\/[a-z0-9-]*\/?([a-f0-9]{24})\/?$/;
const KEY_PATH = /\/messages\/[^/]*\/assets\/([a-f0-9]{24})\/key/;
const CJK = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]/;
const PLAYLIST = 'swag-playlist';
const KEY = 'swag-key';

function text(value) { return value == null ? '' : String(value).trim(); }
function truncate(value, limit) { const chars = [...text(value)]; return chars.length > limit ? chars.slice(0, limit).join('') : chars.join(''); }
function pluginError(hg, code, message, options) { throw new hg.PluginError(code, message, options); }
function cancelled(hg, ctx) { if (ctx && ctx.signal && ctx.signal.aborted) pluginError(hg, 'CANCELLED', '操作已取消'); }
function cover(value) {
  const url = text(value);
  return /^https?:\/\//i.test(url) ? { url: stableImageRef(url), headers: { Referer: BASE + '/' } } : undefined;
}
function parseMediaID(id) { const value = text(id); return ID.test(value) ? value : null; }
function captionText(row) {
  const caption = row && row.caption;
  if (caption && typeof caption === 'object') return text(caption.text);
  return text(caption) || text(row && (row.text || row.title));
}
function isFreeShort(row) {
  if (!row || !ID.test(text(row.id))) return false;
  if (Number(row.unlockPrice) > 0) return false;
  const asset = (row.assets || []).find(item => /^video\//.test(String(item['content-type'] || '')) && item.url);
  if (!asset) return false;
  const tags = [...(row.hashtags || []), ...(row.categories || []), captionText(row), text(row.text)].join(' ');
  return CJK.test(tags) || /taiwan|japan|korea|china|hong ?kong/i.test(tags);
}
function rowItem(row) {
  const thumbnail = text(row.metadata && row.metadata.thumbnail_url) || text(row.thumbnail_url);
  const item = { id: text(row.id), title: truncate(captionText(row) || 'SWAG', 256), type: 'movie', category: '视频' };
  const image = cover(thumbnail ? (thumbnail.startsWith('http') ? thumbnail : PUBLIC + thumbnail) : '');
  if (image) item.cover = image;
  const posted = text(row.postedAt);
  if (posted) item.badge = posted.slice(0, 10);
  return item;
}

export default function createPlugin(hg) {
  async function request(url, ctx, options = {}) {
    cancelled(hg, ctx);
    const response = await hg.http.fetch({
      url, method: 'GET',
      headers: { Referer: BASE + '/', 'User-Agent': UA, ...(options.headers || {}) },
      responseType: options.responseType || 'json',
      signal: ctx && ctx.signal, timeoutMs: 28000, maxBytes: 8 * 1024 * 1024, retry: 1, credentials: 'omit'
    });
    if (!response.ok) pluginError(hg, response.status === 401 || response.status === 403 ? 'AUTH_REQUIRED' : 'UPSTREAM_ERROR', 'SWAG 请求失败', { details: { status: response.status } });
    if (options.responseType === 'text') return response.data;
    if (typeof response.data !== 'string') return response.data;
    try { return JSON.parse(response.data); } catch { pluginError(hg, 'PARSE', 'SWAG 响应格式异常'); }
  }
  async function feed(page, ctx) {
    const rows = await request(API + '/feeds/shorts_curated?limit=20&page=' + page, ctx);
    if (!Array.isArray(rows)) pluginError(hg, 'PARSE', 'SWAG 列表格式异常');
    return rows;
  }
  function readCursor(cursor) {
    if (!cursor) return 1;
    try { const state = JSON.parse(cursor); return Number.isInteger(state.page) && state.page > 0 ? state.page : 1; }
    catch { pluginError(hg, 'INVALID_ARGUMENT', '分页游标无效'); }
  }
  async function detail(id, ctx) {
    const messageId = parseMediaID(id);
    if (!messageId) pluginError(hg, 'INVALID_ARGUMENT', '无效的作品 ID');
    const row = await request(API + '/messages/' + messageId, ctx);
    if (!row || text(row.id) !== messageId) pluginError(hg, 'UPSTREAM_ERROR', 'SWAG 详情不可用');
    return row;
  }
  function thumbnail(row) {
    const value = text(row.metadata && row.metadata.thumbnail_url) || text(row.thumbnail_url);
    if (value) return value.startsWith('http') ? value : PUBLIC + value;
    const asset = (row.assets || [])[0];
    return asset && asset.id ? PUBLIC + '/assets/' + asset.id + '/poster.jpg' : '';
  }

  return {
    home: {
      async getSections(params, ctx) {
        const items = (await feed(1, ctx)).filter(isFreeShort).map(rowItem).slice(0, 24);
        if (!items.length) return { items: [], next: null };
        return { items: [{ id: 'recommended', title: '推薦', layout: 'grid', imageAspect: 'portrait', more: false, items }], next: null };
      }
    },
    catalog: {
      async getCategories() { return [{ id: 'recommend', label: '推薦' }]; },
      async list({ categoryId, cursor }, ctx) {
        if (text(categoryId) && text(categoryId) !== 'recommend') pluginError(hg, 'INVALID_ARGUMENT', '未知分类');
        const page = readCursor(cursor);
        const rows = await feed(page, ctx);
        const items = rows.filter(isFreeShort).map(rowItem);
        return { items, next: rows.length >= 20 ? JSON.stringify({ page: page + 1 }) : null, total: items.length };
      }
    },
    media: {
      async getDetail({ id }, ctx) {
        const row = await detail(id, ctx);
        const title = truncate(captionText(row) || 'SWAG', 256);
        const tags = [...new Set([...(row.hashtags || []), ...(row.categories || [])].map(text).filter(Boolean))].slice(0, 20);
        const detailItem = {
          id: text(row.id), title, type: 'movie', category: '视频',
          cover: cover(thumbnail(row)),
          description: truncate(text(row.description), 1000),
          tags,
          playlists: [{ id: 'main', label: '正片', episodes: [{ id: text(row.id), index: 1, title: '正片' }] }],
          episodeCount: 1
        };
        if (Number(row.views) > 0) detailItem.stats = { views: Number(row.views) };
        return detailItem;
      },
      async resolvePlayback({ episodeId }, ctx) {
        const row = await detail(episodeId, ctx);
        if (Number(row.unlockPrice) > 0) pluginError(hg, 'CONTENT_LOCKED', '此影片需要付費解鎖');
        const asset = (row.assets || []).find(item => /^video\//.test(String(item['content-type'] || '')) && item.aes === true && item.url);
        if (!asset) pluginError(hg, 'UNSUPPORTED', '此影片暂無可用播放地址');
        const masterUrl = asset.url.startsWith('http') ? asset.url : PUBLIC + asset.url;
        const master = text(await request(masterUrl, ctx, { responseType: 'text' }));
        const lines = master.split(/\r?\n/);
        const variants = [];
        for (let index = 0; index < lines.length; index++) {
          if (!/^#EXT-X-STREAM-INF/i.test(lines[index])) continue;
          const target = text(lines[index + 1]);
          if (!target || target.startsWith('#')) continue;
          const resolution = /RESOLUTION=\d+x(\d+)/i.exec(lines[index]);
          variants.push({ url: new URL(target, masterUrl).href, height: resolution ? Number(resolution[1]) : 0 });
        }
        if (!variants.length) pluginError(hg, 'UNSUPPORTED', '此影片暂無可用播放地址');
        const clientId = hg.crypto.randomUUID();
        const sessionId = hg.crypto.randomUUID();
        let keyRef = null;
        for (const variant of variants.slice(0, 3)) {
          const playlist = text(await request(variant.url, ctx, { responseType: 'text' }));
          const uri = /#EXT-X-KEY:[^\r\n]*URI="([^"]+)"/i.exec(playlist)?.[1];
          const match = uri ? KEY_PATH.exec(uri) : null;
          if (match) { keyRef = { messageId: text(row.id), assetId: match[1] }; break; }
        }
        if (!keyRef) pluginError(hg, 'UNSUPPORTED', '此影片暂無可用播放地址');
        const wrapped = await request(API + '/messages/' + keyRef.messageId + '/assets/' + keyRef.assetId + '/key', ctx, {
          headers: { 'X-Client-ID': clientId, 'X-Session-ID': sessionId }
        });
        const kek = hg.crypto.digest('sha256', clientId + sessionId);
        const rawKey = hg.crypto.aesDecrypt({ mode: 'gcm', key: kek, iv: hg.codec.hexDecode(text(wrapped.nonce)) }, hg.codec.hexDecode(text(wrapped.wrapped_key)));
        const keyState = { key: hg.codec.base64Encode(rawKey) };
        const streams = variants
          .sort((a, b) => b.height - a.height)
          .map(variant => ({
            url: variant.url, kind: 'media', format: 'hls',
            label: variant.height ? variant.height + 'P' : 'HLS',
            headers: { Referer: BASE + '/', 'User-Agent': UA, 'X-Client-ID': clientId, 'X-Session-ID': sessionId },
            transforms: {
              playlist: { type: 'plugin', name: PLAYLIST, state: { messageId: text(row.id) } },
              key: { type: 'plugin', name: KEY, state: keyState }
            }
          }));
        if (streams.length) streams[0].preferred = true;
        return { streams, expiresAt: Date.now() + 3600000, playPage: BASE + '/p/' + text(row.id) };
      },
      matchUrl({ url }) {
        try {
          const parsed = new URL(url);
          if (!/(^|\.)swag\.live$/i.test(parsed.hostname)) return null;
          const match = /\/(?:p|m|message|post)\/([a-f0-9]{24})/.exec(parsed.pathname);
          return match ? { mediaId: match[1] } : null;
        } catch { return null; }
      }
    },
    transformResource({ kind, data, state }) {
      if (kind === 'playlist') {
        const playlist = new TextDecoder().decode(data);
        if (!playlist.includes('#EXTM3U')) return { data };
        const messageId = text(state && state.messageId);
        const rewritten = playlist.replace(/(#EXT-X-KEY:[^\r\n]*?URI=")([^"]+)(")/gi, (line, head, uri, tail) => {
          const match = KEY_PATH.exec(uri);
          if (!match || !ID.test(messageId)) return line;
          return head + API + '/messages/' + messageId + '/assets/' + match[1] + '/key' + tail;
        });
        return { data: new TextEncoder().encode(rewritten), contentType: 'application/vnd.apple.mpegurl' };
      }
      if (kind === 'key' && state && state.key) return { data: hg.codec.base64Decode(text(state.key)) };
      return { data };
    }
  };
}
