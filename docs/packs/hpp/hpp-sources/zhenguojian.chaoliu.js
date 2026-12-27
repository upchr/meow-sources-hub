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
  updateUrl: 'https://raw.githubusercontent.com/davncl-star/hghub-hongguo-plugins/main/dist/chaoliu.js',
  id: 'zhenguojian.chaoliu',
  name: '潮流AV',
  version: '0.6.22',
  protocol: 1,
  kind: 'source',
  description: '潮流AV（mjv 系列站台）站源移植',
  homepage: 'https://mjv011.com/',
  defaultHeaders: { Referer: 'https://mjv011.com/' },
  timeouts: { read: 20, detail: 20, playback: 20 }
};

const SITES = [
  'https://mjv011.com', 'https://mjv001.com', 'https://mjv012.com', 'https://mjv009.com', 'https://mjv002.com',
  'https://mjv013.com', 'https://mjv010.com', 'https://mjv003.com', 'https://mjv004.com', 'https://mjv005.com',
  'https://mjv006.com', 'https://mjv007.com', 'https://mjv008.com', 'https://mjv014.com', 'https://mjv015.com'
];
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36';
const AGE_COOKIE = 'YES_Eighteen=IamOverEighteenYearsOld';
const CATS = [
  { id: 'chinese', label: '中文' }, { id: 'censored', label: '有码' }, { id: 'uncensored', label: '无码' },
  { id: 'reducing-mosaic', label: '减马赛克' }, { id: 'amateurjav', label: '素人' }, { id: 'dt', label: 'DT' },
  { id: 'animation', label: '动画' }, { id: 'CensoredAnimation', label: '有码动画' },
  { id: 'UncensoredAnimation', label: '无码动画' }, { id: 'tdAnimation', label: '卡通' }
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
function decodeURIValue(value) { try { return decodeURIComponent(String(value)); } catch { return String(value); } }
function validSeries(value) { return /^[A-Za-z0-9-]+_content\/\d+\/[A-Za-z0-9._~%-]{1,128}$/.test(text(value)); }
function absoluteURL(value, site) {
  const raw = unescapeHTML(value);
  if (!raw) return '';
  if (/^https?:\/\//i.test(raw)) return raw;
  if (raw.startsWith('//')) return 'https:' + raw;
  return site + '/' + raw.replace(/^\//, '');
}
function mediaID(series) { return 'chaoliu:' + encodeURIComponent(series); }
function parseMediaID(id) {
  const parts = text(id).split(':');
  if (parts[0] !== 'chaoliu' || !validSeries(decodeURIValue(parts[1]))) return null;
  return { series: decodeURIValue(parts[1]), key: parts[2] || 'auto' };
}

function parseCards(html, site) {
  const items = [], seen = new Set();
  const cardRe = /<div[^>]+class=(['"])([^'"]*\bpost\b[^'"]*)\1[^>]*>([\s\S]*?)(?=<div[^>]+class=(['"])([^'"]*\bpost\b[^'"]*)\4|$)/gi;
  let card;
  while ((card = cardRe.exec(html))) {
    const block = card[3];
    let series = '';
    for (const match of block.matchAll(/<a[^>]+href=["']([^"']+)["'][^>]*>/gi)) {
      const found = /([A-Za-z0-9-]+_content\/\d+\/[A-Za-z0-9._~%-]{1,128})\.html(?:[?#]|$)/i.exec(unescapeHTML(match[1]));
      if (found && validSeries(found[1])) { series = found[1]; break; }
    }
    if (!series || seen.has(series)) continue;
    const title = stripTags(/<h3[^>]*>([\s\S]{1,400}?)<\/h3>/i.exec(block)?.[1] || '');
    if (!title) continue;
    const image = /<img[^>]*>/i.exec(block)?.[0] || '';
    const cover = absoluteURL(/\b(?:data-original|data-src|src)=["']([^"']+)["']/i.exec(image)?.[1] || '', site);
    seen.add(series);
    items.push({ id: mediaID(series), title: truncate(title, 256), type: 'video', category: '视频', description: '', cover: cover ? { url: cover, headers: { Referer: site + '/' } } : undefined });
  }
  return items;
}

function lastPage(html) {
  let max = 1;
  for (const match of html.matchAll(/(\d+)\.html/g)) {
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

function metaField(html, label) {
  const match = new RegExp(label + '[\\s\\S]{0,80}?<\/[^>]+>[\\s\\S]{0,80}?([^<>]{1,120})<', 'i').exec(html);
  return match ? stripTags(match[1]) : '';
}

function parseConsts(html) {
  const out = { key: '0123456789abcdef', iv: '0123456789abcdef', base: 11, xor: 18 };
  const key = /argdeqweqweqwe\s*=\s*['"]([0-9a-f]{16})['"]/i.exec(html) || /hdddedd252\s*=\s*['"]([0-9a-f]{16})['"]/i.exec(html);
  const iv = /hdddedg252\s*=\s*['"]([0-9a-f]{16})['"]/i.exec(html) || /argdeqweqweqww\s*=\s*['"]([0-9a-f]{16})['"]/i.exec(html);
  const base = /hcdeedg252\s*=\s*(\d+)/i.exec(html);
  const xor = /hadeedg252\s*=\s*(\d+)/i.exec(html);
  if (key) out.key = key[1];
  if (iv) out.iv = iv[1];
  if (base) out.base = Number(base[1]) % 25;
  if (xor) out.xor = Number(xor[1]);
  if (out.base < 2) out.base = 11;
  return out;
}

function parseMvarr(html) {
  const out = [], seen = new Set();
  const reArr = /mvarr\[['"]?([\w.]+)['"]?\]\s*=\s*\[([\s\S]*?)\];/gi;
  let match;
  while ((match = reArr.exec(html))) {
    const enc = /['"]([0-9A-Za-z+/=]{16,})['"]/.exec(match[2])?.[1];
    if (!enc || seen.has(enc)) continue;
    seen.add(enc);
    const res = /numresolution=(\d+)/.exec(match[2])?.[1];
    out.push({ key: match[1], enc, res: Number(res) || 1080 });
  }
  const reObj = /mvarr\[['"]?([\w.]+)['"]?\]\s*=\s*\{([\s\S]*?)\};/gi;
  while ((match = reObj.exec(html))) {
    const enc = /['"]([0-9A-Za-z+/=]{16,})['"]/.exec(match[2])?.[1];
    if (!enc || seen.has(enc)) continue;
    seen.add(enc);
    const res = /numresolution=(\d+)/.exec(match[2])?.[1];
    out.push({ key: match[1], enc, res: Number(res) || 1080 });
  }
  return out;
}

function decrypto(enc, base, xor) {
  const radix = base >= 2 && base <= 25 ? base : 11;
  const sep = String.fromCharCode(radix + 97);
  let out = '';
  for (const part of String(enc).split(sep)) {
    const value = parseInt(part, radix);
    if (!Number.isFinite(value)) return '';
    const ch = (value ^ xor) & 0xff;
    if (ch < 32 || ch > 126) return '';
    out += String.fromCharCode(ch);
  }
  return out;
}

function decodePlayID(hg, enc, consts) {
  const candidates = [];
  const primary = decrypto(enc, consts.base, consts.xor);
  if (primary && /^[A-Za-z0-9+/]+={0,2}$/.test(primary)) candidates.push(primary);
  for (let base = 2; base <= 25 && candidates.length < 12; base++) {
    for (let xor = 0; xor <= 32; xor++) {
      const value = decrypto(enc, base, xor);
      if (value.length >= 16 && /^[A-Za-z0-9+/]+={0,2}$/.test(value) && !candidates.includes(value)) candidates.push(value);
      if (candidates.length >= 12) break;
    }
  }
  for (const candidate of candidates) {
    try {
      const raw = hg.codec.base64Decode(candidate);
      const plain = hg.crypto.aesDecrypt({ mode: 'cbc', key: hg.codec.utf8Encode(consts.key), iv: hg.codec.utf8Encode(consts.iv), padding: 'none' }, raw);
      const id = hg.codec.utf8Decode(plain).replace(/[^A-Za-z0-9\-_.]/g, '');
      if (id.length >= 12) return id;
    } catch {}
  }
  pluginError(hg, 'UPSTREAM_CHANGED', '潮流AV 播放密文无法解密');
}

function parseSources(html, site) {
  const sources = [], seen = new Set();
  for (const match of html.matchAll(/src:\s*['"]([^'"]+?\.(?:m3u8|mp4)[^'"]*)['"]\s*(?:,\s*type:\s*['"][^'"]*['"]\s*)?(?:,\s*size:\s*(\d+))?/gi)) {
    if (seen.has(match[1])) continue;
    seen.add(match[1]);
    sources.push({ url: absoluteURL(match[1], site), size: Number(match[2]) || 0 });
  }
  if (!sources.length) {
    for (const match of html.matchAll(/(https?:\/\/[^'"\s<>]+?\.(?:m3u8|mp4)[^'"\s<>]*)/gi)) {
      if (seen.has(match[1])) continue;
      seen.add(match[1]);
      sources.push({ url: match[1], size: 0 });
    }
  }
  return sources.sort((a, b) => b.size - a.size);
}

export default function createPlugin(hg) {
  async function loadState() {
    const saved = await hg.storage.get('guoapp.chaoliu.state');
    const row = object(saved);
    const index = Number.isInteger(row.index) && row.index >= 0 && row.index < SITES.length ? row.index : 0;
    return { index, cookie: firstText(row.cookie, AGE_COOKIE) };
  }
  async function saveState(state) { await hg.storage.set('guoapp.chaoliu.state', { index: state.index, cookie: state.cookie }); }

  async function fetchHTML(path, ctx, referer) {
    cancelled(hg, ctx);
    const state = await loadState();
    let last = null;
    for (let attempt = 0; attempt < SITES.length; attempt++) {
      const site = SITES[(state.index + attempt) % SITES.length];
      const url = site + path;
      const response = await hg.http.fetch({
        url, headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml', Referer: referer || site + '/', Cookie: state.cookie },
        responseType: 'text', signal: ctx && ctx.signal, timeoutMs: 20000, maxBytes: 8 * 1024 * 1024, retry: 1
      });
      const body = text(response.data);
      const cookies = response.setCookies || [];
      if (cookies.length) {
        for (const cookie of cookies) {
          const pair = text(typeof cookie === 'string' ? cookie : cookie.value).split(';')[0];
          if (!pair.includes('=')) continue;
          const jar = Object.fromEntries(state.cookie.split(';').map(part => part.trim().split(/=(.*)/s).slice(0, 2)));
          jar[pair.split('=')[0].trim()] = pair.split('=').slice(1).join('=').trim();
          state.cookie = Object.entries(jar).map(([key, value]) => key + '=' + value).join('; ');
        }
        await saveState(state);
      }
      if (!response.ok) { last = new Error('HTTP ' + response.status); continue; }
      if (!body || /scale_content|IamOverEighteenYearsOld|Eighteen_declaration/.test(body.slice(0, 8000))) {
        last = new Error('年龄验证页');
        continue;
      }
      state.index = (state.index + attempt) % SITES.length;
      await saveState(state);
      return { body, site, url };
    }
    pluginError(hg, 'UPSTREAM_ERROR', '潮流AV 站台暂不可用', { details: { message: String(last && last.message || '') } });
  }

  async function catalog(page, category, keyword, ctx) {
    const path = keyword
      ? '/zh/fc_search/all/' + encodeURIComponent(keyword).replace(/%20/g, '+') + '/' + page + '.html'
      : '/zh/' + (category || 'chinese') + '_list/all/' + page + '.html';
    const result = await fetchHTML(path, ctx);
    const items = parseCards(result.body, result.site);
    return { items, hasMore: page < lastPage(result.body) };
  }

  async function detailPage(series, ctx) {
    if (!validSeries(series)) pluginError(hg, 'INVALID_ARGUMENT', '潮流AV 影片 ID 无效');
    const path = '/zh/' + series + '.html';
    const result = await fetchHTML(path, ctx);
    const ld = ldInfo(result.body);
    const title = firstText(unescapeHTML(ld.name), stripTags(/<h1[^>]*>([\s\S]{1,300}?)<\/h1>/i.exec(result.body)?.[1]), series.split('/').pop());
    if (!title) pluginError(hg, 'UPSTREAM_CHANGED', '潮流AV 详情缺少标题');
    const hasSource = parseMvarr(result.body).some(line => line.enc);
    const item = {
      id: mediaID(series), title: truncate(title, 256), type: 'video', category: '视频',
      description: truncate(unescapeHTML(ld.description), 12000),
      cover: absoluteURL(firstText(ld.thumbnailUrl, ld.image), result.site)
    };
    if (item.cover) item.cover = { url: item.cover, headers: { Referer: result.site + '/' } };
    const code = metaField(result.body, '番號');
    const maker = metaField(result.body, '發行商');
    const studio = metaField(result.body, '製作商');
    const extras = [code && ('番號：' + code), maker && maker !== '未知' && ('發行商：' + maker), studio && studio !== '未知' && ('製作商：' + studio)].filter(Boolean);
    if (extras.length) item.description = truncate((item.description ? item.description + ' ' : '') + extras.join(' · '), 12000);
    return { item, result, hasSource };
  }

  async function detail(series, ctx) {
    const { item, hasSource } = await detailPage(series, ctx);
    return {
      ...item,
      playlists: [{ id: 'main', episodes: [{ id: mediaID(series) + ':1', index: 1, title: '正片', label: hasSource ? '自动线路' : '暂无片源' }] }]
    };
  }

  async function playback(series, key, ctx) {
    if (key === 'nosource') pluginError(hg, 'UPSTREAM_CHANGED', '潮流AV 该条目没有可用片源');
    const { result } = await detailPage(series, ctx);
    const lines = parseMvarr(result.body).filter(line => line.enc);
    if (!lines.length) pluginError(hg, 'UPSTREAM_CHANGED', '潮流AV 详情页无播放密文');
    let line = key && key !== 'auto' ? lines.find(item => item.key === key) : null;
    if (!line) line = lines.slice().sort((a, b) => b.res - a.res)[0];
    const consts = parseConsts(result.body);
    const playID = decodePlayID(hg, line.enc, consts);
    const playerPath = '/js/player/play.php?numresolution=' + (line.res || 720) + '&id=' + encodeURIComponent(playID);
    const referer = result.site + '/zh/' + series + '.html';
    const response = await hg.http.fetch({
      url: result.site + playerPath, headers: { 'User-Agent': UA, Referer: referer, Accept: 'text/html' },
      responseType: 'text', signal: ctx && ctx.signal, timeoutMs: 20000, maxBytes: 4 * 1024 * 1024, retry: 1,
      credentials: 'omit', cache: { ttlSec: 300, staleIfErrorSec: 86400 }
    });
    if (!response.ok) pluginError(hg, 'UPSTREAM_ERROR', '潮流AV 播放页不可用', { details: { status: response.status } });
    const sources = parseSources(text(response.data), result.site);
    if (!sources.length) pluginError(hg, 'UPSTREAM_CHANGED', '潮流AV 播放页没有解析到地址');
    return {
      streams: sources.map(source => ({ url: source.url, format: /\.m3u8(?:[?#]|$)/i.test(source.url) ? 'hls' : 'progressive', headers: { Referer: referer, 'User-Agent': UA } })),
      servers: sources.map((source, index) => ({ id: 'line-' + (index + 1), label: '线路 ' + (index + 1) }))
    };
  }

  return {
    home: {
      async getSections(params, ctx) {
        const sections = [];
        for (const category of CATS.slice(0, 3)) sections.push({ id: category.id, title: category.label, layout: 'row', imageAspect: 'landscape', items: (await catalog(1, category.id, '', ctx)).items });
        return { items: sections, next: null };
      }
    },
    catalog: {
      getCategories() { return CATS.map(category => ({ ...category })); },
      async list({ categoryId, cursor }, ctx) {
        let state = {};
        if (cursor) { try { state = JSON.parse(cursor); } catch { pluginError(hg, 'INVALID_ARGUMENT', '分頁游標無效'); } }
        const page = Number.isInteger(state.page) && state.page > 0 ? state.page : 1;
        const category = CATS.some(item => item.id === categoryId) ? categoryId : 'chinese';
        const result = await catalog(page, category, '', ctx);
        return { items: result.items, next: result.hasMore ? JSON.stringify({ page: page + 1, categoryId: category }) : null, total: result.items.length };
      }
    },
    search: {
      async search({ query }, ctx) {
        const keyword = truncate(query, 80);
        if (!keyword) return { items: [], next: null, total: 0 };
        const result = await catalog(1, '', keyword, ctx);
        return { items: result.items, next: null, total: result.items.length };
      }
    },
    media: {
      async getDetail({ id }, ctx) {
        const parsed = parseMediaID(id);
        if (!parsed) pluginError(hg, 'INVALID_ARGUMENT', '潮流AV ID 无效');
        return detail(parsed.series, ctx);
      },
      async resolvePlayback({ episodeId }, ctx) {
        const parsed = parseMediaID(episodeId);
        if (!parsed) pluginError(hg, 'INVALID_ARGUMENT', '潮流AV 分集 ID 无效');
        return playback(parsed.series, parsed.key, ctx);
      },
      matchUrl({ url }) {
        try {
          const parsed = new URL(url);
          if (!SITES.some(site => new URL(site).hostname === parsed.hostname.replace(/^www\./, ''))) return null;
          const match = /^\/zh\/([A-Za-z0-9-]+_content\/\d+\/[^"?#]+?)\.html\/?$/i.exec(parsed.pathname);
          return match && validSeries(match[1]) ? { mediaId: mediaID(match[1]) } : null;
        } catch { return null; }
      }
    }
  };
}
