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
  category: 'adult-av',
  mature: true,
  updateUrl: 'https://raw.githubusercontent.com/davncl-star/hghub-hongguo-plugins/main/dist/popkontv_recording.js',
  id: 'zhenguojian.popkontvrecording',
  name: 'PopkonTV 錄播',
  version: '0.6.22',
  protocol: 1,
  description: 'PopkonTV 直播錄像（VOD），提供推薦錄播列表、搜尋與原畫 MP4 播放。',
  author: 'CoderL98/hghub-plugins (adapted)',
  kind: 'source',
  linkDomains: ['popkontv.com'],
  timeouts: { read: 20, playback: 30 },
  homepage: 'https://www.popkontv.com/vod',
};

const BASE = 'https://www.popkontv.com';
const API = BASE + '/api/proxy/vod/v1';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Safari/537.36';
const ID_PATTERN = /^[1-9]\d{0,8}$/;
const CATEGORY = { id: 'recommend', label: '推薦', code: 9, groupCode: 1 };
const PAGE_SIZE = 20;

function text(value) {
  return typeof value === 'string' ? value : value == null ? '' : String(value);
}

function isPublicHost(hostname) {
  const host = text(hostname).toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    const p = host.split('.').map(Number);
    if (p[0] === 0 || p[0] === 10 || p[0] === 127) return false;
    if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return false;
    if (p[0] === 169 && p[1] === 254) return false;
    if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return false;
    if (p[0] === 192 && p[1] === 168) return false;
    return true;
  }
  if (host.indexOf(':') >= 0) {
    const bare = host.replace(/^\[|\]$/g, '');
    if (bare === '::' || bare === '::1') return false;
    if (/^(fc|fd|fe80)/i.test(bare) || /^::ffff:/i.test(bare)) return false;
  }
  return true;
}

function publicUrl(value, base) {
  const raw = text(value).trim();
  if (!raw) return null;
  let u;
  try { u = new URL(raw, base || BASE + '/'); } catch (e) { return null; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  if (u.username || u.password || u.port || u.hash) return null;
  if (!isPublicHost(u.hostname)) return null;
  return u;
}

function coverRef(value) {
  const u = publicUrl(value);
  if (!u) return undefined;
  return { url: stableImageRef(u.href), headers: { Referer: BASE + '/' } };
}

function parseCount(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
  const m = /([\d.,]+)/.exec(text(value).replace(/,/g, ''));
  if (!m) return 0;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

function dateMs(value) {
  const m = /^(\d{4})[.\-/](\d{2})[.\-/](\d{2})/.exec(text(value).trim());
  if (!m) return null;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return ms > 0 ? ms : null;
}

function parseTags(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  const seen = new Set();
  for (let i = 0; i < value.length && out.length < 30; i++) {
    const raw = typeof value[i] === 'string' ? value[i] : value[i] && (value[i].tag || value[i].name || value[i].hashTag);
    const tag = text(raw).replace(/^#+/, '').trim();
    if (tag && !seen.has(tag)) { seen.add(tag); out.push(tag); }
  }
  return out;
}

export default function (hg) {
  function fail(code, message, extra) {
    throw new hg.PluginError(code, message, extra);
  }

  function pageOf(cursor) {
    if (cursor == null || cursor === '') return 1;
    const raw = text(cursor);
    if (!/^\d{1,6}$/.test(raw) || Number(raw) < 1) fail('INVALID_ARGUMENT', '分頁游標無效');
    return Number(raw);
  }

  async function api(path, body, ctx, label) {
    const res = await hg.http.fetch({
      url: API + path,
      method: 'POST',
      headers: {
        'User-Agent': UA,
        Accept: 'application/json, text/plain, */*',
        'Accept-Language': 'ko,en;q=0.8',
        'Content-Type': 'application/json',
        Origin: BASE,
        Referer: BASE + '/',
      },
      body: JSON.stringify(Object.assign({ partnerCode: 'P-00001', signId: '' }, body || {})),
      responseType: 'json',
      timeoutMs: 15000,
      retry: 1,
      maxBytes: 2 * 1024 * 1024,
      signal: ctx && ctx.signal,
      credentials: 'omit',
      cache: { ttlSec: 300, staleIfErrorSec: 86400 },
    });
    if (!res.ok) fail('UPSTREAM_ERROR', '錄播請求失敗（HTTP ' + res.status + '）');
    let data = res.data;
    if (typeof data === 'string') {
      try { data = JSON.parse(data); } catch (e) { fail('UPSTREAM_CHANGED', '錄播資料無效'); }
    }
    if (!data || typeof data !== 'object') fail('UPSTREAM_CHANGED', '錄播資料無效');
    if (data.statusCd !== 'S2000') fail('UPSTREAM_CHANGED', '錄播資料無效');
    if (!data.data || typeof data.data !== 'object') fail('UPSTREAM_CHANGED', '錄播資料無效');
    return data.data;
  }

  function listItem(v) {
    if (!v || typeof v !== 'object') return null;
    const id = text(v.idx);
    const title = text(v.vodTitle).trim();
    if (!ID_PATTERN.test(id) || !title) return null;
    const item = { id: id, title: title, type: 'movie', url: BASE + '/vod/' + id };
    const cover = coverRef(v.thumbnailUrl);
    if (cover) item.cover = cover;
    const views = parseCount(v.viewCntComma != null ? v.viewCntComma : v.viewCnt);
    if (views) item.stats = { plays: views };
    return item;
  }

  async function listFeed(page, ctx) {
    const data = await api('/list', {
      category: CATEGORY.code,
      groupCode: CATEGORY.groupCode,
      pageNum: page,
      pageSize: PAGE_SIZE,
      sortType: 2,
    }, ctx, '錄播列表');
    if (!Array.isArray(data.vodList) || !Number.isFinite(Number(data.totalCnt))) fail('UPSTREAM_CHANGED', '錄播資料無效');
    const items = [];
    const seen = new Set();
    let mapped = 0;
    for (let i = 0; i < data.vodList.length; i++) {
      const card = listItem(data.vodList[i]);
      if (!card) continue;
      mapped++;
      if (seen.has(card.id)) continue;
      seen.add(card.id);
      items.push(card);
    }
    if (data.vodList.length > 0 && mapped === 0) fail('UPSTREAM_CHANGED', '錄播資料無效');
    const total = Number(data.totalCnt);
    return { items: items, next: page * PAGE_SIZE < total ? String(page + 1) : null };
  }

  function detailOf(data, id) {
    if (!data || text(data.pk_code) !== id || !text(data.vodTitle).trim()) fail('NOT_FOUND', '錄播不存在');
    const detail = {
      id: id,
      title: text(data.vodTitle).trim(),
      type: 'movie',
      playlists: [{ id: 'main', label: '預設', episodes: [{ id: id, index: 1, episodeNumber: 1, label: '播放', title: text(data.vodTitle).trim() }] }],
      url: BASE + '/vod/' + id,
    };
    const cover = coverRef(data.vodPoster);
    if (cover) detail.cover = cover;
    const desc = text(data.contentTxt).trim();
    if (desc) detail.description = desc;
    const tags = parseTags(data.hashTags);
    if (tags.length) detail.tags = tags;
    const nick = text(data.nickName).trim();
    if (nick) detail.author = { id: text(data.cast_signid || data.id || data.memberId || nick), name: nick };
    const uploaded = dateMs(data.rdate);
    if (uploaded) detail.publishedAt = uploaded;
    const views = Number(data.viewCnt);
    if (Number.isFinite(views) && views > 0) detail.stats = { plays: views };
    return detail;
  }

  async function fetchDetail(id, ctx) {
    if (!ID_PATTERN.test(id)) fail('NOT_FOUND', '錄播不存在');
    const data = await api('/detail', { idx: Number(id) }, ctx, '錄播');
    return detailOf(data, id);
  }

  return {
    endpoints: { list() { return [{ id: 'main', label: '主站', url: BASE + '/' }]; } },

    home: {
      async getSections(params, ctx) {
        const page = await listFeed(1, ctx);
        const sections = [];
        if (page.items.length) {
          sections.push({ id: CATEGORY.id, title: CATEGORY.label, layout: 'grid', imageAspect: 'portrait', items: page.items.slice(0, 12) });
        }
        return { items: sections, next: null };
      },
      async listSection(params, ctx) {
        const sectionId = params && params.sectionId;
        if (sectionId && sectionId !== CATEGORY.id) fail('INVALID_ARGUMENT', '未知分區');
        return listFeed(pageOf(params && params.cursor), ctx);
      },
    },

    catalog: {
      async getCategories() {
        return [{ id: CATEGORY.id, label: CATEGORY.label }];
      },
      async list(params, ctx) {
        const categoryId = params && params.categoryId;
        if (categoryId && categoryId !== CATEGORY.id) fail('INVALID_ARGUMENT', '未知分類');
        return listFeed(pageOf(params && params.cursor), ctx);
      },
    },

    search: {
      async search(params, ctx) {
        const keyword = text(params && params.query).trim().toLowerCase();
        if (!keyword) return { items: [], next: null };
        const page = await listFeed(pageOf(params && params.cursor), ctx);
        const items = page.items.filter(function (item) {
          return item.title.toLowerCase().indexOf(keyword) >= 0;
        });
        return { items: items, next: page.next };
      },
    },

    media: {
      async getDetail(params, ctx) {
        return fetchDetail(text(params && params.id), ctx);
      },

      async resolvePlayback(params, ctx) {
        const id = text(params && (params.episodeId || params.mediaId || params.id));
        if (!ID_PATTERN.test(id)) fail('NOT_FOUND', '錄播不存在');
        const data = await api('/detail', { idx: Number(id) }, ctx, '錄播');
        if (!data || text(data.pk_code) !== id) fail('NOT_FOUND', '錄播不存在');
        const u = publicUrl(data.vodAddress, BASE + '/');
        if (!u || !/\.mp4$/i.test(u.pathname)) fail('UNSUPPORTED', '錄播暫無可用播放位址');
        return {
          streams: [{
            url: u.href,
            kind: 'media',
            format: 'progressive',
            label: '原畫',
            headers: {
              Referer: BASE + '/',
              'User-Agent': UA,
            },
          }],
        };
      },

      matchUrl(params) {
        const raw = params && params.url;
        if (!raw) return null;
        let u;
        try { u = new URL(raw); } catch (e) { return null; }
        if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
        if (!/(^|\.)popkontv\.com$/i.test(u.hostname)) return null;
        const m = /^\/vod\/([^/]+)\/?$/.exec(u.pathname);
        if (!m || !ID_PATTERN.test(m[1])) return null;
        return { mediaId: m[1], episodeId: m[1] };
      },
    },
  };
}
