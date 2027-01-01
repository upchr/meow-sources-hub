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

// 帝果 HPP 來源插件（移植自 native/core/provider_dsd_catalog.go 與 provider_dsd_playback.go）
// 全部.endpoint 均為上游公開頁面，未寫入任何使用者憑據。

export const meta = {
  category: 'adult-short',
  mature: true,
  updateUrl: 'https://raw.githubusercontent.com/davncl-star/hghub-hongguo-plugins/main/dist/dsd.js',
  id: 'zhenguojian.dsd',
  name: '帝果',
  version: '0.6.22',
  protocol: 1,
  kind: 'source',
  description: '帝果：線上影片目錄、搜尋與播放來源',
  homepage: 'https://www.dsd.com.se',
  defaultHeaders: { Referer: 'https://www.dsd.com.se/', 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' },
  timeouts: { read: 20, detail: 20, playback: 20 }
};

const SITE = 'https://www.dsd.com.se';
const VPLAYER = SITE + '/addons/vplayer/';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
// 上游公開站台上可見的分類；getCategories 無 ctx 時作為靜態後備。
const STATIC_CATEGORIES = [
  { id: '1', label: '獨家精選' },
  { id: '2', label: '中文字幕' },
  { id: '4', label: '無碼破解' }
];

function object(value) { return value && typeof value === 'object' && !Array.isArray(value) ? value : {}; }
function list(value) { return Array.isArray(value) ? value : []; }
function text(value) { return value == null ? '' : String(value).trim(); }
function firstText(...values) { for (const value of values) { const out = text(value); if (out) return out; } return ''; }
function integer(value) { const n = Number(value); return Number.isSafeInteger(n) ? n : 0; }
function numericID(value) { const raw = text(value); return /^[0-9]{1,18}$/.test(raw) && integer(raw) > 0 ? raw : ''; }
function seriesID(value) { const parts = text(value).split(':'); return numericID(parts[0] === 'dsd' ? parts[1] : parts[0]); }
function truncate(value, limit) { const chars = [...text(value)]; return chars.length > limit ? chars.slice(0, limit).join('') : chars.join(''); }
function query(values) { return Object.keys(values).map(key => encodeURIComponent(key) + '=' + encodeURIComponent(String(values[key]))).join('&'); }
function pluginError(hg, code, message, options) { throw new hg.PluginError(code, message, options); }
function cancelled(hg, ctx) { if (ctx && ctx.signal && ctx.signal.aborted) pluginError(hg, 'CANCELLED', '操作已取消'); }
function decodeEntities(value) {
  return text(value).replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&nbsp;/g, ' ');
}
function stripTags(value) { return decodeEntities(text(value).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ')); }
function absoluteURL(value, base) {
  const raw = decodeEntities(firstText(value));
  if (!raw) return '';
  try { return new URL(raw, base).href; } catch { return ''; }
}
function attr(tag, name) {
  const match = new RegExp('\\b' + name + '\\s*=\\s*([\"\'])([\\s\\S]*?)\\1', 'i').exec(tag);
  return match ? decodeEntities(match[2]) : '';
}
function classText(html, ...classes) {
  for (const cls of classes) {
    const at = text(html).indexOf(cls);
    if (at < 0) continue;
    const start = text(html).lastIndexOf('<', at);
    const end = text(html).indexOf('>', start);
    const close = text(html).indexOf('</', end);
    if (start >= 0 && end > at && close > end) {
      const value = stripTags(text(html).slice(end + 1, close));
      if (value) return value;
    }
  }
  return '';
}
function parseRoute(href, base) {
  try {
    const url = new URL(decodeEntities(href), base);
    const parts = url.pathname.split('/').filter(Boolean);
    const marker = parts.indexOf('index.php');
    const route = marker >= 0 ? parts.slice(marker + 1) : parts;
    if (route[0] !== 'vod' || route.length < 2) return null;
    const values = {};
    for (let index = 2; index + 1 < route.length; index += 2) {
      values[decodeURIComponent(route[index])] = decodeURIComponent(route[index + 1]).replace(/\.html$/i, '');
    }
    for (const [key, value] of url.searchParams) values[key] = value;
    return { action: route[1], values };
  } catch { return null; }
}
function imageAlt(block) {
  const match = /<img\b[^>]*alt=(["'])([\s\S]*?)\1/i.exec(block);
  return match ? decodeEntities(match[2]) : '';
}
function cardCover(block, pageURL) {
  const images = block.match(/<img\b[^>]*>/gi) || [];
  for (const image of images) {
    for (const name of ['data-src', 'data-original']) {
      const address = absoluteURL(attr(image, name), pageURL);
      if (address) return address;
    }
  }
  const style = /\bstyle=(["'])([\s\S]*?)\1/i.exec(block);
  if (style) {
    const match = /url\(\s*["']?([^"')]+)/i.exec(style[2]);
    const address = absoluteURL(match && match[1], pageURL);
    if (address) return address;
  }
  for (const image of images) {
    const raw = attr(image, 'src');
    if (raw.startsWith('/video') || raw.includes('/upload')) {
      const address = absoluteURL(raw, pageURL);
      if (address) return address;
    }
  }
  return '';
}
function parseCategories(html, pageURL) {
  const categories = [], seen = new Set();
  const pattern = /<a\b[^>]*href=(["'])([^"']*\/index\.php\/vod\/(?:type|show)\/id\/([0-9]+)[^"']*)\1[^>]*>([\s\S]*?)<\/a>/gi;
  let match;
  while ((match = pattern.exec(html))) {
    const id = match[3];
    const label = truncate(stripTags(match[4]), 48);
    if (!numericID(id) || !label || seen.has(id)) continue;
    seen.add(id); categories.push({ id, label });
  }
  return categories;
}
function maxPage(html, pageURL, category, keyword) {
  let maximum = 0;
  const pattern = /<a\b[^>]*href=(["'])([^"']+)\1[^>]*>/gi;
  let match;
  while ((match = pattern.exec(html))) {
    const route = parseRoute(match[2], pageURL);
    if (!route) continue;
    const page = integer(route.values.page);
    if (page < 1) continue;
    if (keyword) {
      if (route.action === 'search' && firstText(route.values.wd) === keyword) maximum = Math.max(maximum, page);
    } else if ((route.action === 'type' || route.action === 'show') && firstText(route.values.id) === category) {
      maximum = Math.max(maximum, page);
    }
  }
  return maximum;
}
function parseCards(html, pageURL, category) {
  const items = [], seen = new Set();
  const pattern = /<a\b[^>]*class=(["'])[^"']*(?:video-item|video-surface)[^"']*\1[^>]*>[\s\S]*?<\/a>/gi;
  let match;
  while ((match = pattern.exec(html))) {
    const block = match[0];
    const route = parseRoute(attr(block, 'href'), pageURL);
    if (!route || (route.action !== 'play' && route.action !== 'detail')) continue;
    const id = numericID(route.values.id);
    if (!id || seen.has(id)) continue;
    const title = truncate(firstText(classText(block, 'video-desc', 'surface-title', 'video-title', 'title'), attr(block, 'title'), imageAlt(block)), 256);
    if (!title) continue;
    seen.add(id);
    const item = { id: 'dsd:' + id, title, type: 'video', category: category || '視頻' };
    const cover = cardCover(block, pageURL);
    if (cover) item.cover = { url: cover, headers: { Referer: SITE + '/' } };
    items.push(item);
    if (items.length > 500) break;
  }
  return items;
}
function parsePlayer(html) {
  const assignment = /\bplayer_[A-Za-z0-9_]+\s*=\s*/i.exec(html);
  if (!assignment) return null;
  let index = assignment.index + assignment[0].length;
  while (index < html.length && /\s/.test(html[index])) index += 1;
  if (html[index] !== '{') return null;
  let depth = 0, inString = false, escaped = false, end = -1;
  for (let cursor = index; cursor < html.length; cursor += 1) {
    const char = html[cursor];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') { inString = true; continue; }
    if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) { end = cursor + 1; break; }
    }
  }
  if (end < 0) return null;
  try { return object(JSON.parse(html.slice(index, end))); } catch { return null; }
}
function splitTopLevel(value) {
  const parts = [];
  let depth = 0, start = 0;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (char === '(') depth += 1;
    else if (char === ')') { if (depth > 0) depth -= 1; }
    else if (char === '+' && depth === 0) {
      const part = value.slice(start, index).trim();
      if (part) parts.push(part);
      start = index + 1;
    }
  }
  const tail = value.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}
function evalExpression(input) {
  let index = 0, depth = 0;
  function spaces() { while (index < input.length && /[ \t\r\n]/.test(input[index])) index += 1; }
  function factor() {
    spaces();
    let sign = 1;
    while (index < input.length && (input[index] === '+' || input[index] === '-')) {
      if (input[index] === '-') sign = -sign;
      index += 1; spaces();
    }
    if (index >= input.length) return null;
    if (input[index] === '(') {
      if (depth >= 32) return null;
      depth += 1; index += 1;
      const value = expression();
      depth -= 1; spaces();
      if (value === null || input[index] !== ')') return null;
      index += 1;
      return sign * value;
    }
    const start = index;
    while (index < input.length && /[0-9]/.test(input[index])) index += 1;
    if (start === index) return null;
    return sign * parseInt(input.slice(start, index), 10);
  }
  function term() {
    let value = factor();
    if (value === null) return null;
    for (;;) {
      spaces();
      const operator = input[index];
      if (operator !== '*' && operator !== '/' && operator !== '%') return value;
      index += 1;
      const right = factor();
      if (right === null || ((operator === '/' || operator === '%') && right === 0)) return null;
      if (operator === '*') value *= right;
      else if (operator === '/') { if (value % right !== 0) return null; value /= right; }
      else value %= right;
    }
  }
  function expression() {
    let value = term();
    if (value === null) return null;
    for (;;) {
      spaces();
      const operator = input[index];
      if (operator !== '+' && operator !== '-') return value;
      index += 1;
      const right = term();
      if (right === null) return null;
      value = operator === '+' ? value + right : value - right;
    }
  }
  const result = expression();
  spaces();
  return result !== null && index === input.length ? result : null;
}
function aaDigit(part) {
  const value = text(part);
  if (!value) return '';
  if (value.includes('(oﾟｰﾟo)')) return 'u';
  if (value.includes('(ﾟДﾟ).ﾟΘﾟﾉ')) return 'b';
  const replaced = value.split('(c^_^o)').join('0').split('(ﾟΘﾟ)').join('1')
    .split('(o^_^o)').join('3').split('(ﾟｰﾟ)').join('4');
  if (replaced.length > 4096 || /[^0-9()+\-*/% \t\r\n]/.test(replaced)) return '';
  const result = evalExpression(replaced);
  return result === null ? '' : String(result);
}
function decodeAaencode(raw) {
  const body = text(raw);
  if (body.length > (1 << 20)) return '';
  const start = body.indexOf('(ﾟДﾟ)');
  if (start < 0) return '';
  const tail = body.slice(start);
  const end = tail.lastIndexOf('+ (ﾟДﾟ)[ﾟoﾟ]');
  const tokens = (end >= 0 ? tail.slice(0, end) : tail).split('(ﾟДﾟ)[ﾟεﾟ]+');
  let decoded = '';
  for (const token of tokens.slice(1)) {
    let digits = '';
    for (const part of splitTopLevel(token)) digits += aaDigit(part);
    if (digits.length === 5 && digits[0] === 'u') {
      const code = parseInt(digits.slice(1), 16);
      if (Number.isFinite(code)) decoded += String.fromCodePoint(code);
    } else if (digits && /^[0-7]+$/.test(digits)) {
      const code = parseInt(digits, 8);
      if (Number.isFinite(code)) decoded += String.fromCodePoint(code);
    }
    if (decoded.length > (64 << 10)) break;
  }
  return decoded;
}
function validMedia(address) {
  if (!/^https?:\/\//i.test(address)) return false;
  try {
    const parsed = new URL(address);
    return /\.(?:m3u8|mp4)$/i.test(parsed.pathname);
  } catch { return false; }
}
function mediaFromCover(cover, pageURL) {
  try {
    const address = new URL(cover);
    const page = new URL(pageURL);
    if (address.origin !== page.origin || !/^\/video[0-9]*\//.test(address.pathname)) return '';
    if (!/\/1\.(?:jpg|jpeg|png|webp)$/i.test(address.pathname)) return '';
    return address.origin + address.pathname.replace(/\/1\.(?:jpg|jpeg|png|webp)$/i, '/1000k/index.m3u8');
  } catch { return ''; }
}
function styleURL(tag, pageURL) {
  const style = attr(tag, 'style');
  if (!style) return '';
  const found = /url\(\s*["']?([^"')]+)/i.exec(style);
  return found ? absoluteURL(found[1], pageURL) : '';
}
function videoCoverFromHTML(html, pageURL) {
  const source = text(html);
  const mainClass = /(?:^|\s)(?:video-before-ad|video-box|video-player|player-box|play-box|video-cover)(?:\s|$)/i;
  const tagPattern = /<[^>]*\bclass=(["'])([^"']*)\1[^>]*>/gi;
  let match;
  while ((match = tagPattern.exec(source))) {
    if (!mainClass.test(match[2])) continue;
    const address = styleURL(match[0], pageURL);
    if (mediaFromCover(address, pageURL)) return address;
  }
  return '';
}

export default function createPlugin(hg) {
  async function fetchHTML(url, ctx, referer) {
    cancelled(hg, ctx);
    const response = await hg.http.fetch({
      url,
      headers: { Accept: 'text/html,application/xhtml+xml,*/*', 'Accept-Language': 'zh-CN,zh;q=0.9', 'User-Agent': UA, Referer: referer || SITE + '/' },
      responseType: 'text', signal: ctx && ctx.signal, timeoutMs: 20000,
      maxBytes: 8 * 1024 * 1024, retry: 1,
      credentials: 'omit', cache: { ttlSec: 300, staleIfErrorSec: 86400 }
    });
    if (!response.ok) pluginError(hg, 'UPSTREAM_ERROR', '帝果暫時不可用', { retryable: response.status >= 500, details: { status: response.status } });
    return text(response.data);
  }

  function episodePage(id, line, episode) {
    return SITE + '/index.php/vod/play/id/' + id + '/sid/' + line + '/nid/' + episode + '.html';
  }

  async function catalogPage(page, category, keyword, ctx) {
    const url = keyword
      ? SITE + '/index.php/vod/search.html?' + query({ wd: keyword, page: String(page) })
      : SITE + '/index.php/vod/type/id/' + category + '/page/' + page + '.html';
    const html = await fetchHTML(url, ctx, SITE + '/');
    const items = parseCards(html, url, keyword ? '搜索' : category);
    if (!items.length && page === 1 && !keyword) pluginError(hg, 'UPSTREAM_CHANGED', '帝果目錄格式無效');
    return { items, max: maxPage(html, url, category, keyword) };
  }

  function playerURL(player, pageURL) {
    const raw = firstText(player.url);
    if (!raw) return '';
    const encrypt = firstText(player.encrypt);
    let address = raw;
    try {
      if (encrypt === '1') address = decodeURIComponent(raw);
      else if (encrypt === '2') {
        const bytes = hg.codec.base64Decode(raw);
        address = decodeURIComponent(hg.codec.utf8Decode(bytes));
      } else if (encrypt !== '' && encrypt !== '0') return '';
    } catch { pluginError(hg, 'UPSTREAM_CHANGED', '帝果播放地址編碼無效'); }
    return absoluteURL(address, pageURL);
  }

  async function signMedia(address, pageURL, ctx) {
    if (address.includes('sign=')) return { url: address, signed: false };
    let mediaPath;
    try {
      const parsed = new URL(address);
      mediaPath = parsed.pathname + (parsed.search ? '?' + parsed.search.slice(1) : '');
    } catch { return { url: address, signed: false }; }
    const url = VPLAYER + '?url=' + encodeURIComponent(mediaPath) + '&jump=';
    let html;
    try { html = await fetchHTML(url, ctx, SITE + '/'); }
    catch (error) {
      if (error && error.code === 'CANCELLED') throw error;
      return { url: address, signed: false };
    }
    const pattern = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
    let match;
    while ((match = pattern.exec(html))) {
      if (!match[1].includes('(ﾟДﾟ)')) continue;
      const decoded = decodeAaencode(match[1]);
      const found = /\bvar\s+vPath\s*=\s*["']([^"']+)["']/.exec(decoded);
      if (!found) continue;
      const resolved = absoluteURL(found[1], VPLAYER);
      if (validMedia(resolved)) return { url: resolved, signed: true };
    }
    return { url: address, signed: false };
  }

  async function detail(id, ctx) {
    const pageURL = episodePage(id, '1', '1');
    const html = await fetchHTML(pageURL, ctx, SITE + '/');
    const player = parsePlayer(html) || {};
    const data = object(player.vod_data);
    const line = integer(player.sid) || 1;
    const current = integer(player.nid) || 1;
    const heading = /<h[1-3]\b[^>]*>([\s\S]*?)<\/h[1-3]>/i.exec(html);
    const title = truncate(firstText(data.vod_name, heading && heading[1]), 256);
    if (!title) pluginError(hg, 'UPSTREAM_CHANGED', '帝果詳情缺少影片名稱');
    const cover = absoluteURL(player.poster, pageURL) || videoCoverFromHTML(html, pageURL);
    const description = truncate(classText(html, 'desc'), 12000);
    const tags = [], seenTags = new Set();
    const addTag = value => {
      const tag = truncate(value, 48);
      if (tag && !seenTags.has(tag) && tags.length < 32) { seenTags.add(tag); tags.push(tag); }
    };
    for (const tag of text(data.vod_class).split(/[,，]/)) addTag(tag);
    const labelPattern = /<div\b[^>]*class=["'][^"']*labels[^"']*["'][^>]*>[\s\S]*?<\/div>/i;
    const labels = labelPattern.exec(html);
    if (labels) {
      const anchorPattern = /<a\b[^>]*>([\s\S]*?)<\/a>/gi;
      let anchor;
      while ((anchor = anchorPattern.exec(labels[0]))) addTag(stripTags(anchor[1]));
    }
    const item = {
      id: 'dsd:' + id, title, type: 'video',
      description, category: tags[0] || '視頻', tags
    };
    if (cover) item.cover = { url: cover, headers: { Referer: SITE + '/' } };
    const episodes = [], seen = new Set([current]);
    const addEpisode = (href, episodeTitle) => {
      const route = parseRoute(href, pageURL);
      if (!route || route.action !== 'play') return;
      if (firstText(route.values.id) !== id) return;
      const lineValue = integer(route.values.sid);
      const number = integer(route.values.nid);
      if (lineValue !== line || number < 1 || seen.has(number)) return;
      seen.add(number);
      episodes.push({ id: 'dsd:' + id + ':' + line + '-' + number, index: number, title: truncate(firstText(episodeTitle) || '第' + number + '集', 256), label: '第' + number + '集' });
    };
    const anchorPattern = /<a\b[^>]*href=(["'])([^"']+)\1[^>]*>([\s\S]*?)<\/a>/gi;
    let anchor;
    while ((anchor = anchorPattern.exec(html))) addEpisode(anchor[2], stripTags(anchor[3]));
    addEpisode(data.link_pre, '');
    addEpisode(data.link_next, '');
    episodes.push({ id: 'dsd:' + id + ':' + line + '-' + current, index: current, title: '正片', label: '第' + current + '集' });
    episodes.sort((a, b) => a.index - b.index);
    const unique = episodes.filter((episode, index) => episodes.findIndex(item => item.id === episode.id) === index);
    return { ...item, playlists: [{ id: 'main', episodes: unique }] };
  }

  async function playback(id, line, episode, ctx) {
    const pageURL = episodePage(id, line, episode);
    const html = await fetchHTML(pageURL, ctx, SITE + '/');
    const player = parsePlayer(html) || {};
    if (Object.keys(player).length) {
      const actualLine = integer(player.sid) || line;
      const actualEpisode = integer(player.nid) || episode;
      if (firstText(player.id) === id && (actualLine !== line || actualEpisode !== episode)) {
        pluginError(hg, 'UPSTREAM_CHANGED', '帝果返回的播放地址與請求分集不符');
      }
    }
    const data = object(player.vod_data);
    let address = playerURL(player, pageURL);
    if (!address && line === 1 && episode === 1) {
      const cover = videoCoverFromHTML(html, pageURL);
      address = mediaFromCover(cover, pageURL);
    }
    if (!address) pluginError(hg, 'UPSTREAM_CHANGED', '帝果未提供該集播放地址');
    if (!validMedia(address)) pluginError(hg, 'UPSTREAM_CHANGED', '帝果暫未提供可直接播放的媒體');
    const signed = await signMedia(address, pageURL, ctx);
    const referer = signed.signed || signed.url.includes('sign=') ? VPLAYER : pageURL;
    return {
      streams: [{ url: signed.url, format: /\.m3u8(?:[?#]|$)/i.test(new URL(signed.url).pathname) ? 'hls' : 'progressive', headers: { Referer: referer, 'User-Agent': UA } }],
      servers: [{ id: 'main', label: '主線路' }]
    };
  }

  function parseID(id) {
    const parts = text(id).split(':');
    if (parts[0] !== 'dsd' || !numericID(parts[1])) return null;
    const chapter = /^([0-9]{1,6})-([0-9]{1,6})$/.exec(parts[2] || '');
    if (!chapter || integer(chapter[1]) < 1 || integer(chapter[2]) < 1) return null;
    return { id: parts[1], line: integer(chapter[1]), episode: integer(chapter[2]) };
  }

  const plugin = {
    matchUrl(params) { return plugin.media.matchUrl(params); },
    home: {
      async getSections(params, ctx) {
        const categories = await plugin.catalog.getCategories(ctx);
        const sections = [];
        for (const category of categories.slice(0, 3)) {
          const result = await catalogPage(1, category.id, '', ctx);
          sections.push({ id: category.id, title: category.label, layout: 'row', imageAspect: 'landscape', items: result.items });
        }
        return { items: sections, next: null };
      }
    },
    catalog: {
      async getCategories(ctx) {
        if (ctx && ctx.signal) {
          try {
            const html = await fetchHTML(SITE + '/', ctx, SITE + '/');
            const categories = parseCategories(html, SITE + '/');
            if (categories.length) return categories;
          } catch (error) {
            if (error && error.code === 'CANCELLED') throw error;
          }
        }
        return STATIC_CATEGORIES.map(category => ({ ...category }));
      },
      async list({ categoryId, cursor } = {}, ctx) {
        let state = {};
        if (cursor) { try { state = JSON.parse(cursor); } catch { pluginError(hg, 'INVALID_ARGUMENT', '帝果分頁游標無效'); } }
        const page = integer(firstText(state.page)) || 1;
        const category = numericID(firstText(categoryId, state.categoryId, '1'));
        if (page < 1 || page > 1000000 || !category) pluginError(hg, 'INVALID_ARGUMENT', '帝果目錄參數無效');
        const result = await catalogPage(page, category, '', ctx);
        return {
          items: result.items,
          next: result.max > page ? JSON.stringify({ page: page + 1, categoryId: category }) : null,
          total: result.items.length
        };
      }
    },
    search: {
      async search({ query: keyword } = {}, ctx) {
        const trimmed = truncate(keyword, 80);
        if (!trimmed) return { items: [], next: null, total: 0 };
        const result = await catalogPage(1, '0', trimmed, ctx);
        return { items: result.items, next: null, total: result.items.length };
      }
    },
    media: {
      async getDetail({ id } = {}, ctx) {
        const mediaID = seriesID(id);
        if (!mediaID) pluginError(hg, 'INVALID_ARGUMENT', '帝果影片 ID 無效');
        return detail(mediaID, ctx);
      },
      async resolvePlayback({ episodeId } = {}, ctx) {
        const parsed = parseID(episodeId);
        if (!parsed) pluginError(hg, 'INVALID_ARGUMENT', '帝果播放 ID 無效');
        return playback(parsed.id, parsed.line, parsed.episode, ctx);
      },
      matchUrl({ url } = {}) {
        try {
          const parsed = new URL(text(url));
          const host = parsed.hostname.toLowerCase();
          if (host !== 'dsd.com.se' && host !== 'www.dsd.com.se') return null;
          const route = parseRoute(parsed.pathname, SITE);
          if (!route || route.action !== 'play') return null;
          const id = numericID(route.values.id);
          return id ? { mediaId: 'dsd:' + id } : null;
        } catch { return null; }
      }
    }
  };
  return plugin;
}
