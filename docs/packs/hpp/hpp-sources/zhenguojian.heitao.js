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
  mature: true,
  updateUrl: 'https://raw.githubusercontent.com/davncl-star/hghub-hongguo-plugins/main/dist/heitao.js',
  id: 'zhenguojian.heitao',
  name: '黑桃影视',
  version: '0.6.22',
  protocol: 1,
  kind: 'source',
  description: '黑桃影视（heitaodj）站源移植',
  homepage: 'https://heitaodj.com/',
  defaultHeaders: { Referer: 'https://heitaodj.com/' },
  timeouts: { read: 20, detail: 20, playback: 20 }
};

const SITE = 'https://heitaodj.com';
const UA = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36';
const AGE_COOKIE = 'heitao_age_confirmed=1';
const FALLBACK_CATS = [
  { id: '1', label: '电影' }, { id: '2', label: '电视剧' }, { id: '3', label: '综艺' }, { id: '4', label: '动漫' }
];

function object(value) { return value && typeof value === 'object' && !Array.isArray(value) ? value : {}; }
function text(value) { return value == null ? '' : String(value).trim(); }
function firstText(...values) { for (const value of values) { const out = text(value); if (out) return out; } return ''; }
function truncate(value, limit) { const chars = [...text(value)]; return chars.length > limit ? chars.slice(0, limit).join('') : chars.join(''); }
function pluginError(hg, code, message, options) { throw new hg.PluginError(code, message, options); }
function cancelled(hg, ctx) { if (ctx && ctx.signal && ctx.signal.aborted) pluginError(hg, 'CANCELLED', '操作已取消'); }
function safeJSON(body) { return String(body).replace(/(^|[:,\s])(\d{16,})(?=\s*[,}\]])/g, '$1"$2"'); }
function unescapeHTML(value) {
  return text(value).replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ').replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code) || 0));
}
function stripTags(value) { return unescapeHTML(text(value).replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim(); }
function absoluteURL(value) {
  const raw = unescapeHTML(value);
  if (!raw) return '';
  if (/^https?:\/\//i.test(raw)) return raw;
  if (raw.startsWith('//')) return 'https:' + raw;
  return SITE + '/' + raw.replace(/^\.\//, '').replace(/^\//, '');
}
function cover(candidate) { const url = stableImageRef(absoluteURL(candidate)); return url ? { url, headers: { Referer: SITE + '/' } } : undefined; }
function mediaID(id) { return 'heitao:' + text(id); }
function parseMediaID(id) { const parts = text(id).split(':'); return parts[0] === 'heitao' && /^[1-9][0-9]{0,17}$/.test(parts[1]) ? { videoId: parts[1] } : null; }

function parseCategories(html) {
  const out = [], seen = new Set();
  for (const match of html.matchAll(/href=["']\/?index\.php\/vod\/type\/id\/(\d+)\.html["'][^>]*>([\s\S]{1,120}?)<\/a>/gi)) {
    const label = stripTags(match[2]);
    if (!label || seen.has(match[1])) continue;
    seen.add(match[1]);
    out.push({ id: match[1], label: truncate(label, 60) });
  }
  return out.length ? out : FALLBACK_CATS.map(item => ({ ...item }));
}

function parseCards(html) {
  const out = [], seen = new Set();
  const re = /<a[^>]*class=["'][^"']*thumb[^"']*["'][^>]*>([\s\S]{0,1800}?)<\/a>/gi;
  let match;
  while ((match = re.exec(html))) {
    const open = match[0].slice(0, match[0].indexOf('>') + 1);
    const id = /href=["']\/?index\.php\/vod\/detail\/id\/(\d+)\.html["']/i.exec(open)?.[1];
    if (!id || seen.has(id)) continue;
    const block = match[1];
    const title = firstText(unescapeHTML(/\balt=["']([^"']+)["']/i.exec(block)?.[1]), stripTags(/<h3[^>]*>([\s\S]{1,300}?)<\/h3>/i.exec(block)?.[1]), stripTags(block));
    if (!title) continue;
    const image = /<img[^>]*>/i.exec(block)?.[0] || '';
    const imageURL = firstText(/\bdata-original=["']([^"']+)["']/i.exec(image)?.[1], /\bdata-src=["']([^"']+)["']/i.exec(image)?.[1], /\bsrc=["']([^"']+)["']/i.exec(image)?.[1]);
    const label = stripTags(/class=["'][^"']*note[^"']*["'][^>]*>([\s\S]{1,120}?)<\/span>/i.exec(block)?.[1]);
    seen.add(id);
    const item = { id: mediaID(id), title: truncate(title, 256), type: 'video', category: '视频', description: '', cover: cover(imageURL) };
    if (label) item.label = truncate(label, 80);
    out.push(item);
  }
  return out;
}

function lastPage(html) {
  let max = 1;
  for (const match of html.matchAll(/page\/(\d+)\.html/g)) {
    const page = Number(match[1]);
    if (page > max && page < 100000) max = page;
  }
  return max;
}

function ldInfo(html) {
  const match = /<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/i.exec(html);
  if (!match) return {};
  try { return object(JSON.parse(safeJSON(match[1]))); } catch { return {}; }
}

function parseGroups(html, videoId) {
  const groups = new Map();
  const re = new RegExp('href=["\']\\/?index\\.php\\/vod\\/play\\/id\\/' + videoId + '\\/sid\\/(\\d+)\\/nid\\/(\\d+)\\.html["\'][^>]*>([\\s\\S]{0,200}?)<\\/a>', 'gi');
  let match;
  while ((match = re.exec(html))) {
    const sid = match[1], nid = Number(match[2]);
    if (!nid) continue;
    if (!groups.has(sid)) groups.set(sid, []);
    groups.get(sid).push({ sid, nid: String(nid), title: stripTags(match[3]) || '第' + nid + '集', index: groups.get(sid).length + 1 });
  }
  for (const list of groups.values()) list.sort((a, b) => a.nid - b.nid).forEach((entry, index) => { entry.index = index + 1; });
  if (!groups.size) return [];
  const best = [...groups.values()].sort((a, b) => b.length - a.length || Number(a[0].sid) - Number(b[0].sid))[0];
  return best;
}

function balancedJSON(body, start) {
  let depth = 0, inString = false, escape = false;
  for (let index = start; index < body.length; index++) {
    const ch = body[index];
    if (escape) { escape = false; continue; }
    if (ch === '\\') { escape = true; continue; }
    if (ch === '"') { inString = !inString; continue; }
    if (inString) continue;
    if (ch === '{') depth++;
    if (ch === '}') { depth--; if (depth === 0) return body.slice(start, index + 1); }
  }
  return '';
}

function decodePlayerURL(hg, raw, encrypt) {
  let value = unescapeHTML(raw);
  if (encrypt === 1) { try { value = decodeURIComponent(value); } catch {} }
  if (encrypt === 2) {
    try { value = hg.codec.utf8Decode(hg.codec.base64Decode(value)); } catch {}
    try { value = decodeURIComponent(value); } catch {}
  }
  return absoluteURL(value);
}

export default function createPlugin(hg) {
  async function fetchHTML(path, ctx, referer) {
    cancelled(hg, ctx);
    const response = await hg.http.fetch({
      url: SITE + path, headers: { 'User-Agent': UA, Accept: 'text/html,*/*', Cookie: AGE_COOKIE, Referer: referer || SITE + '/' },
      responseType: 'text', signal: ctx && ctx.signal, timeoutMs: 20000, maxBytes: 8 * 1024 * 1024, retry: 1
    });
    if (!response.ok) pluginError(hg, 'UPSTREAM_ERROR', '黑桃影视 请求失败', { details: { status: response.status } });
    const body = text(response.data);
    if (!body) pluginError(hg, 'UPSTREAM_CHANGED', '黑桃影视 返回空内容');
    return body;
  }

  async function detailPage(videoId, ctx) {
    if (!/^[1-9][0-9]{0,17}$/.test(videoId)) pluginError(hg, 'INVALID_ARGUMENT', '黑桃影视 ID 无效');
    const body = await fetchHTML('/index.php/vod/detail/id/' + videoId + '.html', ctx);
    const ld = ldInfo(body);
    const title = firstText(unescapeHTML(ld.name), stripTags(/<h1[^>]*>([\s\S]{1,300}?)<\/h1>/i.exec(body)?.[1]));
    if (!title) pluginError(hg, 'UPSTREAM_CHANGED', '黑桃影视 详情缺少标题');
    const item = {
      id: mediaID(videoId), title: truncate(title, 256), type: 'video', category: '视频',
      description: truncate(unescapeHTML(ld.description), 12000), cover: cover(firstText(ld.image, /<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i.exec(body)?.[1]))
    };
    const episodes = parseGroups(body, videoId);
    return { item, episodes };
  }

  async function listPage(path, ctx) {
    const body = await fetchHTML(path, ctx);
    return { items: parseCards(body), hasMore: pageFrom(path) < lastPage(body) };
  }
  function pageFrom(path) { return Number(/\/page\/(\d+)\.html/.exec(path)?.[1]) || 1; }

  return {
    home: {
      async getSections(params, ctx) {
        const home = await fetchHTML('/', ctx);
        const sections = [];
        const free = await listPage('/index.php/vod/free.html', ctx).catch(() => ({ items: [] }));
        if (free.items.length) sections.push({ id: 'free', title: '免费专区', layout: 'row', imageAspect: 'landscape', items: free.items.slice(0, 20) });
        const latest = parseCards(home);
        if (latest.length) sections.push({ id: 'latest', title: '最新上线', layout: 'row', imageAspect: 'landscape', items: latest });
        for (const category of parseCategories(home).slice(0, 2)) {
          const result = await listPage('/index.php/vod/show/id/' + category.id + '/page/1.html', ctx);
          if (result.items.length) sections.push({ id: category.id, title: category.label, layout: 'row', imageAspect: 'landscape', items: result.items });
        }
        return { items: sections, next: null };
      }
    },
    catalog: {
      async getCategories(ctx) {
        const home = await fetchHTML('/', ctx);
        return [{ id: 'free', label: '免费专区' }].concat(parseCategories(home));
      },
      async list({ categoryId, cursor }, ctx) {
        let state = {};
        if (cursor) { try { state = JSON.parse(cursor); } catch { pluginError(hg, 'INVALID_ARGUMENT', '分頁游標無效'); } }
        const page = Number.isInteger(state.page) && state.page > 0 ? state.page : 1;
        const path = categoryId === 'free'
          ? (page === 1 ? '/index.php/vod/free.html' : '/index.php/vod/free/page/' + page + '.html')
          : categoryId
            ? '/index.php/vod/show/id/' + encodeURIComponent(categoryId) + '/page/' + page + '.html'
            : '/index.php/vod/show/page/' + page + '.html';
        const result = await listPage(path, ctx);
        return { items: result.items, next: result.hasMore ? JSON.stringify({ page: page + 1, categoryId: categoryId || '' }) : null, total: result.items.length };
      }
    },
    search: {
      async search({ query, cursor }, ctx) {
        const keyword = truncate(query, 80);
        if (!keyword) return { items: [], next: null, total: 0 };
        let state = {};
        if (cursor) { try { state = JSON.parse(cursor); } catch { pluginError(hg, 'INVALID_ARGUMENT', '分頁游標無效'); } }
        const page = Number.isInteger(state.page) && state.page > 0 ? state.page : 1;
        const path = page === 1
          ? '/index.php/vod/search/wd/' + encodeURIComponent(keyword) + '.html'
          : '/index.php/vod/search/page/' + page + '/wd/' + encodeURIComponent(keyword) + '.html';
        const result = await listPage(path, ctx);
        return { items: result.items, next: result.hasMore ? JSON.stringify({ page: page + 1, keyword }) : null, total: result.items.length };
      }
    },
    media: {
      async getDetail({ id }, ctx) {
        const parsed = parseMediaID(id);
        if (!parsed) pluginError(hg, 'INVALID_ARGUMENT', '黑桃影视 ID 无效');
        const { item, episodes } = await detailPage(parsed.videoId, ctx);
        return {
          ...item,
          playlists: [{ id: 'main', episodes: episodes.map((entry, index) => ({ id: mediaID(parsed.videoId) + ':' + entry.index, index: entry.index, title: truncate(entry.title, 120) })) }]
        };
      },
      async resolvePlayback({ episodeId }, ctx) {
        const parts = text(episodeId).split(':');
        const parsed = parseMediaID(parts.slice(0, 2).join(':'));
        const index = Number(parts[2]);
        if (!parsed || !Number.isInteger(index) || index < 1) pluginError(hg, 'INVALID_ARGUMENT', '黑桃影视 分集 ID 无效');
        const { episodes } = await detailPage(parsed.videoId, ctx);
        const entry = episodes.find(item => item.index === index);
        if (!entry) pluginError(hg, 'INVALID_ARGUMENT', '黑桃影视 分集不存在');
        const playerURL = SITE + '/index.php/vod/player/id/' + parsed.videoId + '/nid/' + entry.nid + '/sid/' + entry.sid + '.html';
        const response = await hg.http.fetch({
          url: playerURL, headers: { 'User-Agent': UA, Cookie: AGE_COOKIE, Referer: SITE + '/index.php/vod/play/id/' + parsed.videoId + '/sid/' + entry.sid + '/nid/' + entry.nid + '.html' },
          responseType: 'text', signal: ctx && ctx.signal, timeoutMs: 20000, maxBytes: 4 * 1024 * 1024, retry: 1
        });
        if (!response.ok) pluginError(hg, 'UPSTREAM_ERROR', '黑桃影视 播放页不可用', { details: { status: response.status } });
        const body = text(response.data);
        const marker = body.indexOf('player_aaaa');
        let source = {};
        if (marker >= 0) {
          const brace = body.indexOf('{', marker);
          const raw = brace >= 0 ? balancedJSON(body, brace) : '';
          if (raw) { try { source = object(JSON.parse(safeJSON(raw))); } catch { source = {}; } }
        }
        const url = decodePlayerURL(hg, firstText(source.url, /['"](https?:\/\/[^'"]+?\.(?:m3u8|mp4)[^'"]*)['"]/i.exec(body)?.[1]), Number(source.encrypt) || 0);
        if (!url) {
          if (/pw-gate|会员专享|開通會員|开通会员|请先登录/.test(body)) {
            pluginError(hg, 'UPSTREAM_CHANGED', '黑桃影視主目錄已改為會員專享，這一集需開通會員才能播放；可改看「免費專區」分類', { retryable: false });
          }
          pluginError(hg, 'UPSTREAM_CHANGED', '黑桃影视 播放地址缺失');
        }
        return { streams: [{ url, format: /\.m3u8(?:[?#]|$)/i.test(url) ? 'hls' : 'progressive', headers: { Referer: SITE + '/', 'User-Agent': UA } }], servers: [{ id: 'main', label: '默认线路' }] };
      },
      matchUrl({ url }) {
        try {
          const parsed = new URL(url);
          if (parsed.hostname.replace(/^www\./, '') !== 'heitaodj.com') return null;
          const match = /^\/index\.php\/vod\/detail\/id\/([1-9][0-9]{0,17})\.html\/?$/i.exec(parsed.pathname);
          return match ? { mediaId: mediaID(match[1]) } : null;
        } catch { return null; }
      }
    }
  };
}
