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
  updateUrl: 'https://raw.githubusercontent.com/davncl-star/hghub-hongguo-plugins/main/dist/drama91.js',
  id: 'zhenguojian.drama91',
  name: '91短劇',
  version: '0.6.22',
  protocol: 1,
  description: '91成人短劇：AI 短劇、漫劇、真人劇與影片，支援推薦、排行榜、分類、搜尋與分集 HLS 播放。',
  author: 'CoderL98/hghub-plugins (adapted)',
  kind: 'source',
  linkDomains: ['91crdjai.com', 'www.91crdjai.com'],
  timeouts: { read: 20, playback: 30 },
  homepage: 'https://91crdjai.com/',
};

const BASE = 'https://91crdjai.com';
const UA = 'Mozilla/5.0 (Linux; Android 10) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/117.0.0.0 Mobile Safari/537.36';
const WORK_RE = /^((?:duanju|manju|zhenrenju|shipin)\/[1-9]\d*)$/;
const TYPES = [
  { id: 'duanju', label: '成人短劇', channel: 'duanju' },
  { id: 'manju', label: '成人漫劇', channel: 'dongman-sm' },
  { id: 'zhenrenju', label: '真人劇', channel: 'zhibo-huifang' },
  { id: 'shipin', label: '成人影片', channel: 'videos' },
];
const SORTS = [
  { id: 'hot', label: '熱門' },
  { id: 'new', label: '最新' },
];
// 91 站封面以固定 AES-128-CBC（PKCS7）加密；宿主原生解密後得到 JPEG。
const COVER_TRANSFORM = { type: 'aes-cbc', key: 'ZjVkOTY1ZGY3NTMzNjI3MA==', iv: 'OTdiNjAzOTRhYmMyZmJlMQ==', padding: 'pkcs7' };
const HOME_SECTIONS = [
  { id: 'recommend', title: '推薦' },
  { id: 'ranking', title: '排行榜' },
  { id: 'duanju:hot', title: '成人短劇' },
];

export default function (hg) {
  function fail(code, message) {
    throw new hg.PluginError(code, message);
  }

  function text(value) {
    return value == null ? '' : String(value).trim();
  }

  function nodeText(node) {
    return node ? text(node.text()) : '';
  }

  function pageOf(cursor) {
    const n = parseInt(cursor || '1', 10);
    return Number.isFinite(n) && n > 0 ? n : 1;
  }

  function absURL(value) {
    const raw = text(value);
    if (!raw) return '';
    try {
      const u = new URL(raw, BASE);
      if (u.protocol !== 'https:' && u.protocol !== 'http:') return '';
      return u.href;
    } catch (e) {
      return '';
    }
  }

  function linkId(value) {
    const href = absURL(value);
    if (!href) return '';
    try {
      const u = new URL(href);
      if (u.origin !== BASE) return '';
      const m = /^\/((?:duanju|manju|zhenrenju|shipin)\/[1-9]\d*)(?:-[^/]+)?\/(?:[1-9]\d*\/)?$/.exec(u.pathname);
      return m ? m[1] : '';
    } catch (e) {
      return '';
    }
  }

  function normalizeWorkID(value) {
    const raw = text(value);
    if (/^[1-9]\d{0,8}$/.test(raw)) return 'duanju/' + raw;
    if (!WORK_RE.test(raw)) fail('INVALID_ARGUMENT', '作品 ID 無效');
    return raw;
  }

  function coverRef(node) {
    const img = node && node.first ? (node.first('img') || node) : null;
    const raw = img ? (img.attr('data-src') || img.attr('src')) : '';
    const url = absURL(raw);
    if (!url) return null;
    return { url: stableImageRef(url), headers: { Referer: BASE + '/' }, transform: { ...COVER_TRANSFORM } };
  }

  function parseCount(value) {
    const s = text(value).replace(/,/g, '');
    const m = /^([0-9]+(?:\.[0-9]+)?)\s*(万|萬|亿|億|w|k)?/i.exec(s);
    if (!m) return undefined;
    const n = Number(m[1]);
    if (!Number.isFinite(n)) return undefined;
    const unit = m[2] ? m[2].toLowerCase() : '';
    if (unit === '万' || unit === '萬' || unit === 'w') return Math.round(n * 10000);
    if (unit === '亿' || unit === '億') return Math.round(n * 100000000);
    if (unit === 'k') return Math.round(n * 1000);
    return Math.round(n);
  }

  async function fetchDoc(url, ctx, label, opts) {
    const o = opts || {};
    const headers = { 'User-Agent': UA, Referer: BASE + '/', 'Cache-Control': 'no-cache' };
    const req = {
      url: url,
      method: o.method || 'GET',
      headers: headers,
      responseType: 'text',
      timeoutMs: 15000,
      retry: 1,
      maxBytes: 8 * 1024 * 1024,
      signal: ctx && ctx.signal,
      credentials: 'omit',
      cache: { ttlSec: o.ttlSec == null ? 300 : o.ttlSec, staleIfErrorSec: o.ttlSec === 0 ? 0 : 86400 },
    };
    if (o.json) {
      headers['Content-Type'] = 'application/json';
      headers['Origin'] = BASE;
      req.body = JSON.stringify(o.body == null ? {} : o.body);
    }
    const res = await hg.http.fetch(req);
    if (res.status === 401) fail('LOGIN_REQUIRED', '91短劇需要登入後存取');
    if (res.status === 403) fail('BLOCKED', '存取受限');
    if (res.status === 404) fail('NOT_FOUND', '91短劇作品或分集不存在');
    if (!res.ok) fail('UPSTREAM_ERROR', (label || '請求') + '暫時不可用（HTTP ' + res.status + '）');
    const raw = typeof res.data === 'string' ? res.data : '';
    if (o.json) {
      try {
        const data = JSON.parse(raw);
        if (!data || typeof data !== 'object') throw new Error('bad');
        return data;
      } catch (e) {
        fail('UPSTREAM_CHANGED', (label || '請求') + '返回資料無效');
      }
    }
    return hg.html.parse(raw);
  }

  function makeItem(id, title, card, recommend) {
    const item = { id: id, title: title, type: 'series' };
    const img = card.first(recommend ? '.sh-poster' : '.p-img');
    const pic = coverRef(img);
    if (pic) item.cover = pic;
    const badge = nodeText(card.first(recommend ? '.sh-meta strong' : '.eps-flag')).replace('★', '');
    if (badge) {
      const chars = [...badge];
      item.badge = chars.length > 8 ? chars.slice(0, 8).join('') : badge;
    }
    const score = parseFloat(nodeText(card.first('.score')).replace('★', ''));
    if (!recommend && Number.isFinite(score) && score > 0) item.score = Math.min(10, score);
    return item;
  }

  function cards(root, recommend) {
    const items = [];
    const seen = new Set();
    if (!root) return items;
    const rows = root.select(recommend ? '.sh-slide' : 'a.card');
    for (let i = 0; i < rows.length; i++) {
      const card = rows[i];
      const anchor = recommend ? (card.first('.sh-more') || card.first('.sh-btn') || card) : card;
      const id = linkId(anchor.attr('href'));
      const title = nodeText(card.first(recommend ? '.sh-title' : 'h3'));
      const img = card.first(recommend ? '.sh-poster' : '.p-img');
      if (!id || !title || !img || seen.has(id)) continue;
      seen.add(id);
      items.push(makeItem(id, title, card, recommend));
    }
    return items;
  }

  function list(doc, page, fragment, search) {
    const body = doc.first(search ? '.grid[data-search-result-count]' : '.grid');
    if (!body) fail('UPSTREAM_CHANGED', '91短劇列表解析失敗');
    const pager = doc.first('.pager[data-pages]');
    const totalPages = pager ? Number(pager.attr('data-pages')) : 1;
    if (!Number.isSafeInteger(totalPages) || totalPages < 1) fail('UPSTREAM_CHANGED', '91短劇列表解析失敗');
    const current = pager ? (pager.attr('data-page') || nodeText(pager.first('.pg.cur'))) : '';
    if (current && Number(current) !== page) fail('UPSTREAM_CHANGED', '91短劇列表解析失敗');
    const items = cards(body, false);
    return { items: items, next: page < totalPages ? String(page + 1) : null };
  }

  async function feedCategory(type, sort, page, ctx) {
    const url = BASE + '/api/list/fragment?scope=category&key=' + type.channel + '&sort=' + sort.id + '&page=' + page;
    const doc = await fetchDoc(url, ctx, '分類');
    return list(doc, page, true, false);
  }

  async function feedRanking(page, ctx) {
    const doc = await fetchDoc(BASE + '/paihang/' + (page > 1 ? 'page/' + page + '/' : ''), ctx, '排行榜');
    return list(doc, page, false, false);
  }

  async function feedRecommend(ctx) {
    const doc = await fetchDoc(BASE + '/', ctx, '推薦');
    const hero = doc.first('main .shelf-hero');
    const items = cards(hero, true);
    if (!hero || !items.length) fail('UPSTREAM_CHANGED', '91短劇推薦解析失敗');
    return { items: items, next: null };
  }

  function feedCategoryTarget(categoryId) {
    const raw = text(categoryId);
    const m = /^(duanju|manju|zhenrenju|shipin):(hot|new)$/.exec(raw);
    if (!m) return null;
    const type = TYPES.find(function (t) { return t.id === m[1]; });
    const sort = SORTS.find(function (s) { return s.id === m[2]; });
    return type && sort ? { type: type, sort: sort } : null;
  }

  async function loadFeed(sectionId, page, ctx) {
    const raw = text(sectionId);
    if (raw === 'recommend') return feedRecommend(ctx);
    if (raw === 'ranking') return feedRanking(page, ctx);
    const target = feedCategoryTarget(raw);
    if (!target) fail('INVALID_ARGUMENT', '未知分類');
    return feedCategory(target.type, target.sort, page, ctx);
  }

  async function detail(value, ctx) {
    const id = normalizeWorkID(value);
    const numericId = id.split('/')[1];
    const doc = await fetchDoc(BASE + '/' + id + '/', ctx, '詳情', { ttlSec: 60 });
    const rawData = nodeText(doc.first('#videoInitialData'));
    let data;
    try { data = JSON.parse(rawData); } catch (e) { fail('UPSTREAM_CHANGED', '91短劇詳情解析失敗'); }
    if (!data || String(data.id) !== numericId || linkId(data.playBase) !== id) fail('UPSTREAM_CHANGED', '91短劇詳情解析失敗');
    const base = absURL(data.playBase);
    let path = '';
    try { path = new URL(base).pathname; } catch (e) { fail('UPSTREAM_CHANGED', '91短劇詳情解析失敗'); }
    if (!/^\/(?:duanju|manju|zhenrenju|shipin)\/[1-9]\d*(?:-[^/]+)?\/$/.test(path)) fail('UPSTREAM_CHANGED', '91短劇詳情解析失敗');
    const title = nodeText(doc.first('.detail-title'));
    if (!title) fail('UPSTREAM_CHANGED', '91短劇詳情解析失敗');

    const chapters = [];
    const seen = new Set();
    const links = doc.select('.ep-grid a[href]');
    for (let i = 0; i < links.length; i++) {
      const u = absURL(links[i].attr('href'));
      let parsed;
      try { parsed = new URL(u); } catch (e) { parsed = null; }
      if (!parsed || linkId(u) !== id || !parsed.pathname.startsWith(path)) fail('UPSTREAM_CHANGED', '91短劇詳情解析失敗');
      const ep = /^([1-9]\d*)\/$/.exec(parsed.pathname.slice(path.length));
      if (!ep) fail('UPSTREAM_CHANGED', '91短劇詳情解析失敗');
      if (!seen.has(ep[1])) { seen.add(ep[1]); chapters.push(Number(ep[1])); }
    }
    chapters.sort(function (a, b) { return a - b; });
    const countMatch = /共\s*(\d+)\s*集/.exec(nodeText(doc.first('.ep-panel .sec-head')));
    const count = countMatch ? Number(countMatch[1]) : 0;
    if (!count || chapters.length !== count || chapters.some(function (n, i) { return n !== i + 1; })) {
      fail('UPSTREAM_CHANGED', '91短劇分集解析失敗');
    }

    const item = { id: id, title: title, type: 'series' };
    const pic = coverRef(doc.first('.d-poster'));
    if (pic) item.cover = pic;
    const desc = nodeText(doc.first('#viBody'));
    if (desc) item.description = desc;
    const tags = [];
    const tagNodes = doc.select('.d-tags a');
    for (let i = 0; i < tagNodes.length; i++) {
      const t = nodeText(tagNodes[i]);
      if (t && !tags.includes(t)) tags.push(t);
    }
    if (tags.length) item.tags = tags;
    const rating = parseFloat(nodeText(doc.first('.rv')));
    if (Number.isFinite(rating) && rating > 0) item.score = Math.min(10, rating);
    let views;
    let published;
    const rows = doc.select('.work-meta > div');
    for (let i = 0; i < rows.length; i++) {
      const key = nodeText(rows[i].first('dt'));
      const val = nodeText(rows[i].first('dd'));
      if (key === '热度' || key === '熱度') views = parseCount(val);
      else if (key === '发布' || key === '發布') published = val;
    }
    if (Number.isSafeInteger(views)) item.stats = { hot: views };
    const likes = Number(data.likesNum);
    if (Number.isSafeInteger(likes) && likes > 0) item.stats = { ...(item.stats || {}), likes: likes };
    if (published) item.description = (item.description ? item.description + '\n' : '') + '發布：' + published;

    const related = cards(doc.first('.section'), false).filter(function (r) { return r.id !== id; }).slice(0, 12);
    if (related.length) item.related = related;

    item.playlists = [{
      id: 'main',
      label: '預設',
      kind: 'main',
      episodes: chapters.map(function (n, i) {
        return { id: id + ':' + n, index: i + 1, episodeNumber: n, label: '第 ' + n + ' 集', title: title };
      }),
    }];
    return item;
  }

  return {
    endpoints: { list() { return [{ id: 'main', label: '主站', url: BASE + '/' }]; } },

    home: {
      async getSections(params, ctx) {
        const sections = [];
        for (let i = 0; i < HOME_SECTIONS.length; i++) {
          const def = HOME_SECTIONS[i];
          if (def.id === 'ranking' || def.id === 'duanju:hot') {
            const page = await loadFeed(def.id, 1, ctx);
            sections.push({ id: def.id, title: def.title, layout: 'row', imageAspect: 'portrait', items: page.items.slice(0, 12) });
          } else {
            const page = await loadFeed(def.id, 1, ctx);
            sections.push({ id: def.id, title: def.title, layout: 'hero', imageAspect: 'portrait', items: page.items.slice(0, 8) });
          }
        }
        return { items: sections, next: null };
      },
      async listSection(params, ctx) {
        return loadFeed(params && params.sectionId, pageOf(params && params.cursor), ctx);
      },
    },

    catalog: {
      async getCategories() {
        const out = [];
        for (const type of TYPES) {
          for (const sort of SORTS) {
            out.push({ id: type.id + ':' + sort.id, label: type.label + '·' + sort.label });
          }
        }
        return out;
      },
      async list(params, ctx) {
        const categoryId = text(params && params.categoryId) || 'duanju:hot';
        if (!feedCategoryTarget(categoryId)) fail('INVALID_ARGUMENT', '未知分類');
        return loadFeed(categoryId, pageOf(params && params.cursor), ctx);
      },
    },

    search: {
      async search(params, ctx) {
        const q = text(params && params.query);
        if (!q) return { items: [], next: null };
        const page = pageOf(params && params.cursor);
        const url = BASE + '/search/' + encodeURIComponent(q) + '/' + (page > 1 ? page + '/' : '');
        const doc = await fetchDoc(url, ctx, '搜尋', { ttlSec: 120 });
        return list(doc, page, false, true);
      },
    },

    media: {
      async getDetail(params, ctx) {
        return detail(params && params.id, ctx);
      },

      async resolvePlayback(params, ctx) {
        const raw = text(params && params.episodeId);
        let id = '';
        let ep = '';
        const m = /^((?:duanju|manju|zhenrenju|shipin)\/[1-9]\d*):([1-9]\d*)$/.exec(raw);
        if (m) { id = m[1]; ep = m[2]; }
        else {
          const legacy = /^([1-9]\d{0,8}):([1-9]\d*)$/.exec(raw);
          if (legacy) { id = 'duanju/' + legacy[1]; ep = legacy[2]; }
        }
        if (!id || !ep) fail('INVALID_ARGUMENT', '分集 ID 無效');
        const numericId = id.split('/')[1];
        const result = await fetchDoc(BASE + '/api/videos/' + numericId + '/episodes/' + ep + '/playback', ctx, '播放', {
          method: 'POST', json: true, ttlSec: 0, body: {},
        });
        const data = result.data;
        const streams = data && data.streams;
        if (result.status !== 1 || !data || !streams || !streams.main) fail('NOT_FOUND', '91短劇該分集暫無可用播放位址');
        if (String(data.id) !== numericId || String(data.n != null ? data.n : data.ep) !== ep || data.manifest_method !== 'GET') {
          fail('UPSTREAM_CHANGED', '91短劇媒體資料無效');
        }
        let target;
        try { target = new URL(text(streams.main)); } catch (e) { fail('UPSTREAM_CHANGED', '91短劇媒體位址無效'); }
        const headers = { Referer: BASE + '/', 'User-Agent': UA };
        if (data.cdn && data.cdn.m3u8Enabled) {
          if (data.cdn.authKey !== 'x-cdn-auth' || typeof data.cdn.authValue !== 'string' || !data.cdn.authValue || !/^[0-9]{1,12}$/.test(String(data.cdn.app))) {
            fail('UPSTREAM_CHANGED', '91短劇 CDN 資料無效');
          }
          headers['x-cdn-auth'] = data.cdn.authValue;
          headers['x-cdn-app'] = String(data.cdn.app);
        }
        return {
          streams: [{
            url: target.href,
            kind: 'media',
            format: 'hls',
            label: '原畫',
            headers: headers,
          }],
          expiresAt: Date.now() + 3600000,
        };
      },
    },
  };
}
