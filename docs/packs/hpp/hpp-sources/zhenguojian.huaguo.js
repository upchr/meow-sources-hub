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

// HPP source plugin: 花果 (maccms-type duanju source).
// Base URL / category tokens / path styles are upstream public site constants,
// not user credentials. No user credential, signed URL or API key is stored.
export const meta = {
  category: 'drama',
  updateUrl: 'https://raw.githubusercontent.com/davncl-star/hghub-hongguo-plugins/main/dist/huaguo.js',
  id: 'zhenguojian.huaguo',
  title: '花果',
  name: '花果',
  version: '0.6.22',
  protocol: 1,
  kind: 'source',
  description: '花果：短劇 maccms 網頁站源',
  homepage: 'https://www.zywest263.com/',
  defaultHeaders: { Referer: 'https://www.zywest263.com/' },
  timeouts: { read: 30, detail: 30, playback: 30 }
};

const PROFILE = {
  source: 'huaguo',
  name: '花果',
  base: 'https://www.zywest263.com',
  hosts: ["www.zywest263.com","zywest263.com"],
  categories: [
    {"id":"27","label":"短剧"},
    {"id":"s:向晚","label":"向晚"},
    {"id":"s:孙樾","label":"孙樾"},
    {"id":"s:傅廷修","label":"傅廷修"},
    {"id":"s:孟宁","label":"孟宁"},
    {"id":"s:秦云上","label":"秦云上"},
    {"id":"s:顾铭修","label":"顾铭修"},
    {"id":"s:夏沫染","label":"夏沫染"},
    {"id":"s:叶景淮","label":"叶景淮"}
  ],
  defaultCategory: '27',
  catalogURL(category, page) {
      const c = category || '27';
      if (page <= 1 && !category) return SITE + '/';
      if (c.startsWith('s:')) return SITE + '/search.html?page=' + page + '&searchtype=1&searchword=' + encodeURIComponent(c.slice(2));
      return SITE + '/search.html?page=' + page + '&searchtype=5&tid=' + encodeURIComponent(c) + '&year=';
    },
  searchURL(keyword) { return SITE + '/search.html?searchword=' + encodeURIComponent(keyword); },
  detailPaths: ["/zywview/{id}.html","/zywdetail/{id}.html","/detail/{id}.html"]
};
const SITE = PROFILE.base;
// 上游公開頁面使用的通用瀏覽器 UA，不是使用者憑證。
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const CARD_CLASSES = ['col-lg-2', 'col-xl-2', 'module-item', 'module-poster-item', 'public-list-box', 'videoBox', 'detail-list-item', 'col-md-6', 'col-6', 'listItem', 'FeaturedList_featuredItem', 'BrowseList_listItem', 'SecondList_secondListItem', 'vodlist__item', 'v_list', 'entry-wrapper', 'TagBookList_tagItem'];
const PLAYLIST_CLASSES = ['content__playlist', 'playlink', 'pcDrama_catalogItem', 'catalogItem', 'playlist', 'tab-pane', 'playList'];
const REMARK_CLASSES = ['meta-post-type2', 'imagelabel', 'module-item-note', 'pic-text', 'lastChapter', 'SecondList_totalChapterNum', 'SecondList_bookType'];
const DETAIL_LINK = /(?:voddetail|zywdetail|zywview|xzyxvd|xzyxvt|detail|vod|show|drama|movie|tv|p\/66\/d)\//i;
const PLAY_LINK = /(?:^|\/)(?:vod\/)?play\/|\/vodplay\/|\/drama-play|episode_id=|\/zyw?play\//i;

function object(value) { return value && typeof value === 'object' && !Array.isArray(value) ? value : {}; }
function list(value) { return Array.isArray(value) ? value : []; }
function text(value) { return value == null ? '' : String(value).trim(); }
function firstText(...values) { for (const value of values) { const out = text(value); if (out) return out; } return ''; }
function integer(value) { const n = Number(value); return Number.isSafeInteger(n) && n > 0 ? n : 0; }
function pluginError(hg, code, message, options) { throw new hg.PluginError(code, message, options); }
function cancelled(hg, ctx) { if (ctx && ctx.signal && ctx.signal.aborted) pluginError(hg, 'CANCELLED', '操作已取消'); }
function truncate(value, limit) { const chars = [...text(value)]; return chars.length > limit ? chars.slice(0, limit).join('') : chars.join(''); }
function regexExec(pattern, input) { const match = pattern.exec(input); return match ? match.slice(1) : null; }
function numericID(value) { const raw = text(value); return /^[0-9]{1,64}$/.test(raw) && integer(raw) > 0; }
const SHA256_K = [
  0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2
];
// Xcdn 人機驗證：init 取得 challenge/difficulty（票據由宿主 Cookie 罐保存），
// 以 SHA-256(challenge + 十進位 nonce) 前導零搜尋，再帶 nonce/結果標頭呼叫 verify。
// 搜尋分塊執行：純 JS 每 6 秒讓出一次（宿主 12 秒 slice 看門狗），進度寫入 storage 供下次續算；
// 首次會比較原生摘要與純 JS 的速度，選較快的一個。
const XCDN_STATE_KEY = 'xcdn.pow';
const XCDN_STATE_TTL_MS = 30 * 60 * 1000;
const XCDN_YIELD_MS = 6000;

function jsChunk(seedBytes, difficulty, start, deadline, limit) {
  const seedLen = seedBytes.length;
  const w = new Uint32Array(64);
  const fullWords = Math.floor(difficulty / 8), rem = difficulty % 8, remShift = 32 - 4 * rem;
  const fullBytes = Math.floor(difficulty / 2), oddNibble = difficulty % 2;
  const hex = '0123456789abcdef';
  let pad = null, digitCount = 0, total = 0;
  let counter = start;
  for (let done = 0; done < limit; done++, counter++) {
    const digits = String(counter);
    if (digits.length !== digitCount) {
      digitCount = digits.length;
      const msgLen = seedLen + digitCount;
      if (msgLen + 9 > 128) return { nonce: 0, hash: '', counter };
      total = msgLen + 9 <= 64 ? 64 : 128;
      pad = new Uint8Array(total);
      pad.set(seedBytes);
      pad[msgLen] = 0x80;
      const bits = msgLen * 8;
      pad[total - 4] = (bits >>> 24) & 0xff; pad[total - 3] = (bits >>> 16) & 0xff;
      pad[total - 2] = (bits >>> 8) & 0xff; pad[total - 1] = bits & 0xff;
    }
    for (let i = 0; i < digitCount; i++) pad[seedLen + i] = digits.charCodeAt(i);
    let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
    let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
    for (let offset = 0; offset < total; offset += 64) {
      for (let i = 0; i < 16; i++) {
        const at = offset + i * 4;
        w[i] = ((pad[at] << 24) | (pad[at + 1] << 16) | (pad[at + 2] << 8) | pad[at + 3]) >>> 0;
      }
      for (let i = 16; i < 64; i++) {
        const x = w[i - 15], y = w[i - 2];
        const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
        const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
      }
      let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, hh = h7;
      for (let i = 0; i < 64; i++) {
        const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
        const ch = (e & f) ^ (~e & g);
        const t1 = (hh + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
        const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
        const maj = (a & b) ^ (a & c) ^ (b & c);
        const t2 = (S0 + maj) >>> 0;
        hh = g; g = f; f = e; e = (d + t1) >>> 0;
        d = c; c = b; b = a; a = (t1 + t2) >>> 0;
      }
      h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
      h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + hh) >>> 0;
    }
    let ok = true;
    if (fullWords > 0 && h0 !== 0) ok = false;
    if (ok && fullWords > 1 && h1 !== 0) ok = false;
    if (ok && rem && (((fullWords > 0 ? h1 : h0) >>> remShift) !== 0)) ok = false;
    if (ok) {
      let hash = '';
      for (const v of [h0, h1, h2, h3, h4, h5, h6, h7]) for (let shift = 28; shift >= 0; shift -= 4) hash += hex[(v >>> shift) & 15];
      return { nonce: counter, hash };
    }
    if ((done & 255) === 255 && Date.now() > deadline) return { nonce: 0, hash: '', counter: counter + 1 };
  }
  return { nonce: 0, hash: '', counter };
}

function nativeChunk(hg, seedBytes, difficulty, start, deadline, limit) {
  const seedLen = seedBytes.length;
  const fullWords = Math.floor(difficulty / 4), rem = difficulty % 4, remShift = 32 - 4 * rem;
  const fullBytes = Math.floor(difficulty / 2), oddNibble = difficulty % 2;
  let bytes = null, digitCount = 0, counter = start;
  for (let done = 0; done < limit; done++, counter++) {
    const digits = String(counter);
    if (digits.length !== digitCount) { digitCount = digits.length; bytes = new Uint8Array(seedLen + digitCount); bytes.set(seedBytes); }
    for (let i = 0; i < digitCount; i++) bytes[seedLen + i] = digits.charCodeAt(i);
    const digest = hg.crypto.digest('sha256', bytes);
    let ok = true;
    for (let i = 0; i < fullBytes; i++) if (digest[i] !== 0) { ok = false; break; }
    if (ok && oddNibble && (digest[fullBytes] >>> 4) !== 0) ok = false;
    if (ok) return { nonce: counter, hash: hg.codec.hexEncode(digest) };
    if ((done & 63) === 63 && Date.now() > deadline) return { nonce: 0, hash: '', counter: counter + 1 };
  }
  return { nonce: 0, hash: '', counter };
}

async function powSolve(hg, state, deadline) {
  const seedBytes = hg.codec.utf8Encode(text(state.challenge));
  const difficulty = integer(state.difficulty) || 4;
  let engine = state.engine === 'native' || state.engine === 'js' ? state.engine : '';
  if (!engine) {
    let t = Date.now(); jsChunk(seedBytes, difficulty, 1, Number.MAX_SAFE_INTEGER, 64); const jsMs = Math.max(1, Date.now() - t);
    t = Date.now(); nativeChunk(hg, seedBytes, difficulty, 1, Number.MAX_SAFE_INTEGER, 64); const nativeMs = Math.max(1, Date.now() - t);
    engine = nativeMs <= jsMs ? 'native' : 'js';
    try { hg.log.debug('xcdn-engine', engine, jsMs, nativeMs); } catch {}
  }
  let counter = integer(state.counter) || 1;
  let nextYield = Date.now() + XCDN_YIELD_MS;
  for (;;) {
    const stop = Math.min(deadline, nextYield);
    const result = engine === 'native'
      ? nativeChunk(hg, seedBytes, difficulty, counter, stop, Number.MAX_SAFE_INTEGER)
      : jsChunk(seedBytes, difficulty, counter, stop, Number.MAX_SAFE_INTEGER);
    if (result.nonce) return result;
    counter = result.counter;
    await writePowState(hg, { ...state, engine, counter, savedAt: Date.now() });
    if (Date.now() >= deadline) return null;
    nextYield = Date.now() + XCDN_YIELD_MS;
  }
}

async function readPowState(hg) {
  try { const value = await hg.storage.get(XCDN_STATE_KEY); return value && typeof value === 'object' ? value : null; } catch { return null; }
}
async function writePowState(hg, state) {
  try { await hg.storage.set(XCDN_STATE_KEY, state); } catch {}
}

// 上游 Xcdn 機器人挑戰：向公開端點取 challenge，算 SHA-256 nonce 換 Cookie，再由宿主 Cookie 罐重試。
async function passXcdnChallenge(hg, ctx, timeoutMs) {
  try {
    const now = Date.now();
    let state = await readPowState(hg);
    const resumable = state && text(state.challenge) && integer(state.counter) > 0 && now - Number(state.savedAt || 0) < XCDN_STATE_TTL_MS;
    if (!resumable) {
      const init = await hg.http.fetch({
        url: SITE + '/__xcdn/captcha/api/init',
        headers: { 'User-Agent': UA, Accept: 'application/json', Referer: SITE + '/' },
        responseType: 'json', signal: ctx ? ctx.signal : undefined, timeoutMs: Math.min(timeoutMs || 15000, 15000), retry: 0,
        credentials: 'include'
      });
      if (!init.ok) return false;
      const initObj = typeof init.data === 'string' ? JSON.parse(init.data) : object(init.data);
      const challenge = text(initObj.challenge);
      if (!challenge) return false;
      state = { challenge, difficulty: Math.min(integer(initObj.difficulty) || 4, 8), counter: 1, savedAt: now };
    }
    const budget = Math.max(4000, Math.min(Number(timeoutMs) || 30000, 30000) - 2500);
    const result = await powSolve(hg, state, Date.now() + budget);
    if (!result) return 'pending';
    await writePowState(hg, { challenge: '', counter: 0, savedAt: 0 });
    const verify = await hg.http.fetch({
      url: SITE + '/__xcdn/captcha/api/verify',
      headers: {
        'User-Agent': UA, Accept: 'application/json', Referer: SITE + '/',
        'X-CDN-VERIFY-NONCE': String(result.nonce), 'X-CDN-VERIFY-RESULT': result.hash
      },
      responseType: 'text', signal: ctx ? ctx.signal : undefined, timeoutMs: Math.min(timeoutMs || 15000, 15000), retry: 0,
      credentials: 'include'
    });
    return verify.ok || verify.status === 302 || verify.status === 303;
  } catch { return false; }
}

function decodeEntities(value) {
  return text(value)
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)));
}
function stripTags(value) { return decodeEntities(text(value).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ')); }
function attr(tag, name) {
  const match = new RegExp('\\b' + name + '\\s*=\\s*([\\"\'])([\\s\\S]*?)\\1', 'i').exec(tag);
  return match ? decodeEntities(match[2]) : '';
}
function tagText(tag) { return stripTags(tag.replace(/^<[^>]*>/, '').replace(/<\/[^>]*>$/, '')); }
function absoluteURL(value, base) {
  const raw = decodeEntities(value);
  if (!raw || /^(?:javascript|data|#)/i.test(raw)) return '';
  try { return new URL(raw, base || SITE + '/').href; } catch { return ''; }
}
function cleanTitle(raw) {
  let out = stripTags(raw);
  const cut = /^([\s\S]*?)\s+(?:-\s|_ )/.exec(out);
  if (cut) out = cut[1].trim();
  for (const suffix of ['在线观看', '免费观看', '高清完整版', '完整版', '全集', '在线播放', '高清', '免费']) {
    while (out.length > suffix.length && out.endsWith(suffix)) out = out.slice(0, -suffix.length).trim();
  }
  out = out.replace(/^[-_|·—\s]+|[-_|·—\s]+$/g, '');
  return out || stripTags(raw);
}
function episodeNumber(raw, fallback) {
  const match = /(?:第\s*0*(\d+)\s*[集话期])|(?:更新至|共|全)\s*0*(\d+)\s*[集话期]|(?:episode|ep)\s*#?\s*0*(\d+)/i.exec(text(raw));
  if (match) for (const group of match.slice(1)) if (group && integer(group) > 0) return integer(group);
  return integer(raw) || fallback || 1;
}
// 卡片角標只認真的集數（「已完結」之類的備註不該變成 1 集）。
function episodeCount(raw) {
  const match = /(?:第\s*0*(\d+)\s*[集话期])|(?:(?:更新至|更|共|全)\s*0*(\d+)\s*[集话期])|(?:episode|ep)\s*#?\s*0*(\d+)/i.exec(text(raw));
  if (match) for (const group of match.slice(1)) if (group && integer(group) > 0) return integer(group);
  return integer(raw);
}
function sourceIDFromURL(link) {
  const raw = decodeEntities(link);
  let path = raw, queryID = '';
  try {
    const parsed = new URL(raw, SITE + '/');
    path = parsed.pathname;
    queryID = parsed.searchParams.get('id') || '';
  } catch {}
  if (numericID(queryID)) return queryID;
  const parts = path.replace(/\.html$/i, '').split('/').filter(Boolean);
  for (let index = parts.length - 1; index >= 0; index--) {
    if (numericID(parts[index])) return parts[index];
    const tail = parts[index].split('-').pop();
    if (numericID(tail)) return tail;
  }
  return '';
}
function anchors(html) {
  const out = [];
  const pattern = /<a\b[^>]*href\s*=\s*(["'])([\s\S]*?)\1[^>]*>[\s\S]*?<\/a>/gi;
  let match;
  while ((match = pattern.exec(html))) out.push({ tag: match[0], href: decodeEntities(match[2]), index: match.index });
  return out;
}
function blockAround(html, index) {
  const back = Math.max(0, index - 4000), prefix = html.slice(back, index);
  const opens = [...prefix.matchAll(/<(li|div)\b[^>]*>/gi)];
  const start = opens.length ? back + opens[opens.length - 1].index : Math.max(0, index - 500);
  const after = html.slice(index, index + 4000);
  const close = /<\/(li|div)>/i.exec(after);
  const end = close ? index + close.index + close[0].length : Math.min(html.length, index + 1500);
  return html.slice(start, end);
}
function containerBlocks(html, classes) {
  const escaped = classes.map(name => name.replace(/[.*+?^$()|[\]\\]/g, '\\$&')).join('|');
  const pattern = new RegExp('<(li|div)\\b[^>]*class="[^"]*(?:' + escaped + ')[^"]*"[^>]*>[\\s\\S]*?<\\/\\1>', 'gi');
  const out = [];
  let match;
  while ((match = pattern.exec(html))) out.push(match[0]);
  return out;
}
function classText(block, classes) {
  const escaped = classes.map(name => name.replace(/[.*+?^$()|[\]\\]/g, '\\$&')).join('|');
  const pattern = new RegExp('class="[^"]*(?:' + escaped + ')[^"]*"[^>]*>([\\s\\S]*?)<\\/', 'i');
  return stripTags(regexExec(pattern, block)?.[0]);
}
function mapCard(block) {
  const links = anchors(block);
  const target = links.find(row => DETAIL_LINK.test(row.href) && numericID(sourceIDFromURL(row.href)));
  if (!target) return null;
  const seriesID = sourceIDFromURL(target.href);
  const title = cleanTitle(firstText(attr(target.tag, 'title'), attr(target.tag, 'alt'), tagText(target.tag), classText(block, ['vodlist__title', 'module-item-title', 'post-title', 'title'])));
  if (!title) return null;
  const detailURL = absoluteURL(target.href, SITE + '/');
  let cover = '';
  for (const image of block.matchAll(/<img\b[^>]*>/gi)) {
    cover = absoluteURL(firstText(attr(image[0], 'data-original'), attr(image[0], 'data-src'), attr(image[0], 'src')), detailURL);
    if (cover) break;
  }
  if (!cover) cover = absoluteURL(firstText(attr(target.tag, 'data-original'), attr(target.tag, 'data-src')), detailURL);
  const remark = classText(block, REMARK_CLASSES);
  const count = episodeCount(remark);
  const item = {
    id: PROFILE.source + ':' + seriesID,
    title: truncate(title, 256),
    type: 'series',
    description: '',
    category: '短剧'
  };
  if (count > 0) item.episodeCount = count;
  if (remark) item.tags = [truncate(remark, 48)];
  if (cover) item.cover = { url: cover, headers: { Referer: SITE + '/' } };
  return item;
}
function cardsFrom(html) {
  const blocks = containerBlocks(html, CARD_CLASSES);
  const source = !blocks.length ? anchors(html).filter(row => DETAIL_LINK.test(row.href)).map(row => blockAround(html, row.index)) : blocks;
  const items = [], seen = new Set();
  for (const block of source) {
    const item = mapCard(block);
    if (item && !seen.has(item.id)) { seen.add(item.id); items.push(item); }
  }
  return items;
}
function episodeFromHref(href) {
  const match = /\/zyw?play\/\d+-\d+-(\d+)(?:-\d+)?\.html/i.exec(text(href));
  return match ? integer(match[1]) + 1 : 0;
}
function episodeLinks(html, pageURL) {
  const blocks = containerBlocks(html, PLAYLIST_CLASSES);
  const source = blocks.length ? blocks.flatMap(block => anchors(block)) : anchors(html).filter(row => PLAY_LINK.test(row.href));
  const episodes = [], seen = new Set(), numbers = new Set();
  for (const row of source) {
    if (!PLAY_LINK.test(row.href)) continue;
    const title = cleanTitle(tagText(row.tag));
    if (!title || /APP|下载/i.test(title)) continue;
    const href = absoluteURL(row.href, pageURL);
    if (!href || seen.has(href)) continue;
    seen.add(href);
    const number = episodeFromHref(href) || episodeNumber(title, episodes.length + 1);
    if (numbers.has(number)) continue;
    numbers.add(number);
    episodes.push({ index: episodes.length + 1, number, title: truncate(title, 256), url: href });
  }
  return episodes;
}
function decodeUnicode(value) {
  return text(value).replace(/\\?u([0-9a-fA-F]{4})/g, (_, hex) => {
    const code = parseInt(hex, 16);
    return Number.isFinite(code) ? String.fromCodePoint(code) : hex;
  });
}
function playerURL(body) {
  const data = /player_aaaa\s*=\s*(\{[\s\S]*?\})\s*<\/script>/i.exec(body);
  const fields = [
    data && /"url"\s*:\s*"([^"]+)"/i.exec(data[1]),
    /\$\.url\s*=\s*"([^"]+)"/i.exec(body),
    /"url"\s*:\s*"([^"]+\.(?:m3u8|mp4)[^"]*)"/i.exec(body),
    /(https?:\/\/[^\s"'<>]+\.(?:m3u8|mp4)[^\s"'<>]*)/i.exec(body)
  ];
  for (const match of fields) {
    if (match && match[1]) return match[1].replace(/\\\//g, '/');
  }
  return '';
}
function normalizePlaybackURL(raw) {
  let out = text(raw).replace(/\\\//g, '/').replace(/^[,，;；]+|[,，;；]+$/g, '').trim();
  if (!out) return '';
  if (out.includes('p.') || out.includes('c1.')) {
    const parts = out.split('/');
    if (parts.length >= 3) {
      const folder = parts[parts.length - 2], decoded = decodeUnicode(folder);
      if (decoded !== folder) return parts.slice(0, parts.length - 2).join('/') + '/' + encodeURIComponent(decoded) + '/index.m3u8';
    }
  }
  return out;
}

export default function createPlugin(hg) {
  async function fetchText(url, ctx, timeoutMs = 30000) {
    cancelled(hg, ctx);
    const requestOnce = () => hg.http.fetch({
      url,
      headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml,*/*', 'Accept-Language': 'zh-CN,zh;q=0.9', Referer: SITE + '/' },
      responseType: 'text', signal: ctx ? ctx.signal : undefined, timeoutMs,
      maxBytes: 8 * 1024 * 1024, retry: 1,
      credentials: 'include'
    });
    let response = await requestOnce();
    let body = text(response.data);
    if (response.status === 408 || /__xcdn_pow_config|__xcdn_captcha|Bot detection/i.test(body)) {
      if (await hasVerifiedCookie()) {
        for (const delay of [500, 1200, 2200]) {
          await new Promise(resolve => setTimeout(resolve, delay));
          response = await requestOnce();
          body = text(response.data);
          if (response.ok && !/__xcdn_pow_config|__xcdn_captcha|Bot detection/i.test(body)) break;
        }
      }
      if (response.status === 408 || /__xcdn_pow_config|__xcdn_captcha|Bot detection/i.test(body)) {
        const passed = await passXcdnChallenge(hg, ctx, timeoutMs);
        if (passed === 'pending') challengePending();
        if (passed) { response = await requestOnce(); body = text(response.data); }
      }
    }
    if (!response.ok) pluginError(hg, 'UPSTREAM_ERROR', PROFILE.name + '暫時不可用', { retryable: response.status >= 500, details: { status: response.status } });
    return text(response.data);
  }

  function challengePending() {
    pluginError(hg, 'UPSTREAM_ERROR', PROFILE.name + '需要完成一次瀏覽器驗證，請再試一次', { retryable: true, details: { status: 408 } });
  }
  // Xcdn 對未完成人機驗證的請求有時不是 408，而是把非首頁請求導回站點首頁外殼。
  async function hasVerifiedCookie() {
    try {
      const rows = await hg.cookies.get({ url: SITE });
      return Array.isArray(rows) && rows.some(row => text(row.name) === '__xcdn_captcha_verified');
    } catch { return false; }
  }
  async function passSoftBlock(html, ctx) {
    if (!/最近热播/.test(html) || /播放地址/.test(html)) return false;
    if (await hasVerifiedCookie()) return false;
    return passXcdnChallenge(hg, ctx, 30000);
  }

  async function catalog(page, category, ctx) {
    const html = await fetchText(PROFILE.catalogURL(category, page), ctx);
    const items = cardsFrom(html);
    if (!items.length) pluginError(hg, 'UPSTREAM_CHANGED', PROFILE.name + '目錄格式無效或為空');
    return items;
  }

  async function loadDetail(seriesID, ctx) {
    let lastError = null;
    for (const path of PROFILE.detailPaths) {
      const url = SITE + path.replace('{id}', seriesID);
      let html;
      try { html = await fetchText(url, ctx); }
      catch (error) {
        if (error && error.code === 'CANCELLED') throw error;
        lastError = error;
        continue;
      }
      const soft = await passSoftBlock(html, ctx);
      if (soft === 'pending') { lastError = new Error('瀏覽器驗證未完成'); break; }
      if (soft) html = await fetchText(url, ctx);
      const episodes = episodeLinks(html, url);
      if (!episodes.length) { lastError = new Error('未解析到分集列表'); continue; }
      const metaTag = regexExec(/<meta\b[^>]*name\s*=\s*["']description["'][^>]*>/i, html)?.[0];
      const title = cleanTitle(firstText(
        regexExec(/<h1\b[^>]*class\s*=\s*["'][^"']*\btitle\b[^"']*["'][^>]*>([\s\S]*?)<\/h1>/i, html)?.[1],
        classText(html, ['module-info-heading', 'detail-title', 'video-info-title', 'page-title']),
        regexExec(/<title\b[^>]*>([\s\S]*?)<\/title>/i, html)?.[0]
      ));
      if (!title) { lastError = new Error('未解析到標題'); continue; }
      const description = truncate(firstText(
        classText(html, ['module-info-introduction-content', 'detail-content', 'video-info-content', 'introduction_introEllipsis']),
        metaTag ? attr(metaTag, 'content') : ''
      ), 2000);
      let cover = '';
      const pic = containerBlocks(html, ['module-item-pic', 'detail-pic', 'video-info-pic', 'content__thumb', 'pic']);
      for (const block of pic.length ? pic : [html]) {
        for (const image of block.matchAll(/<img\b[^>]*>/gi)) {
          cover = absoluteURL(firstText(attr(image[0], 'data-original'), attr(image[0], 'data-src'), attr(image[0], 'src')), url);
          if (cover) break;
        }
        if (cover) break;
      }
      const category = truncate(firstText(
        classText(html, ['module-info-tag-link', 'detail-tag', 'video-info-actor']),
        stripTags(regexExec(/<a\b[^>]*href="\/zywtype\/\d+\.html"[^>]*>([\s\S]*?)<\/a>/i, html)?.[1])
      ), 256);
      const item = { id: PROFILE.source + ':' + seriesID, title: truncate(title, 256), type: 'series', description, category: category || '短剧' };
      if (cover) item.cover = { url: cover, headers: { Referer: SITE + '/' } };
      return { item, episodes };
    }
    if (lastError && lastError.message === '瀏覽器驗證未完成') challengePending();
    pluginError(hg, 'UPSTREAM_CHANGED', PROFILE.name + '詳情無法解析' + (lastError ? '：' + text(lastError.message).slice(0, 120) : ''));
  }

  function parseSeries(id) {
    const parts = text(id).split(':');
    const raw = parts[0] === PROFILE.source ? parts[1] : parts[0];
    return numericID(raw) ? raw : '';
  }
  function parseEpisode(id) {
    const parts = text(id).split(':');
    const raw = parts[0] === PROFILE.source ? parts[1] : parts[0];
    if (parts.length < 3 || !numericID(raw) || !integer(parts[2])) return null;
    return { seriesID: raw, number: integer(parts[2]) };
  }
  function normalizeCategory(categoryId) {
    const value = text(categoryId);
    return value === 'default' ? '' : value;
  }

  const plugin = {
    home: {
      async getSections(params, ctx) {
        const sections = [];
        for (const category of PROFILE.categories.filter(row => /^\d+$/.test(row.id)).slice(0, 3)) {
          const items = await catalog(1, normalizeCategory(category.id), ctx);
          sections.push({ id: category.id, title: category.label, layout: 'row', imageAspect: 'landscape', items });
        }
        return { items: sections, next: null };
      }
    },
    catalog: {
      getCategories() { return PROFILE.categories.map(category => ({ ...category })); },
      async list({ categoryId, cursor }, ctx) {
        const category = normalizeCategory(categoryId);
        let state = {};
        if (cursor) { try { state = JSON.parse(cursor); } catch { pluginError(hg, 'INVALID_ARGUMENT', '分頁游標無效'); } }
        if (!state || typeof state !== 'object' || Array.isArray(state)) pluginError(hg, 'INVALID_ARGUMENT', '分頁游標無效');
        const page = integer(state.page) || 1;
        const items = await catalog(page, category, ctx);
        return { items, next: JSON.stringify({ page: page + 1, categoryId: text(categoryId) }), total: items.length };
      }
    },
    search: {
      async search({ query }, ctx) {
        const keyword = truncate(query, 80);
        if (!keyword) return { items: [], next: null, total: 0 };
        const html = await fetchText(PROFILE.searchURL(keyword), ctx);
        const items = cardsFrom(html);
        return { items, next: null, total: items.length };
      }
    },
    media: {
      async getDetail({ id }, ctx) {
        const seriesID = parseSeries(id);
        if (!seriesID) pluginError(hg, 'INVALID_ARGUMENT', PROFILE.name + ' ID 無效');
        const { item, episodes } = await loadDetail(seriesID, ctx);
        return {
          ...item,
          playlists: [{ id: 'main', episodes: episodes.map(episode => ({
            id: PROFILE.source + ':' + seriesID + ':' + episode.number,
            index: episode.index,
            title: episode.title,
            label: '第' + episode.number + '集'
          })) }]
        };
      },
      async resolvePlayback({ episodeId }, ctx) {
        const parsed = parseEpisode(episodeId);
        if (!parsed) pluginError(hg, 'INVALID_ARGUMENT', PROFILE.name + ' 分集 ID 無效');
        const { episodes } = await loadDetail(parsed.seriesID, ctx);
        const episode = episodes.find(row => row.number === parsed.number);
        if (!episode) pluginError(hg, 'UPSTREAM_CHANGED', PROFILE.name + ' 找不到指定分集');
        let body = await fetchText(episode.url, ctx);
        let address = normalizePlaybackURL(playerURL(body));
        // 花果 iframe 播放器把 m3u8 交給 tv.juzi11.com 公開 API 換成帶 sign/t 的播放 URL。
        // 部分網路環境下 cdn.yddsha2.com 的 DNS 被劫持到 127.0.0.1；改走播放器橋接頁由其腳本重新簽名。
        if (/^https?:\/\//i.test(address)) {
          try {
            const bridge = 'https://tv.juzi11.com/api/publicApi.php?&code=vip&next=&url=' + encodeURIComponent(address);
            const bridged = await fetchText(bridge, ctx, 15000);
            const signed = normalizePlaybackURL(playerURL(bridged));
            if (/^https?:\/\//i.test(signed) && /[?&]sign=/.test(signed)) address = signed;
          } catch { /* 橋接失敗保留原始 m3u8 */ }
        }
        if (!/^https?:\/\//i.test(address)) pluginError(hg, 'UPSTREAM_CHANGED', PROFILE.name + ' 未返回播放位址');
        // 上游對部分片只給 VIP 佔位：單集「全集」指向同一支廣告影片（路徑 share/<id>/0/…），
        // 例：四段婚姻同一个秘密、红印风波我触发全局封锁 都是 share/4094267/0/…。
        // 寧可明確報錯，也不要讓使用者以為在看正片結果是廣告。
        if (/\/share\/\d+\/0\//.test(address)) pluginError(hg, 'UPSTREAM_ERROR', PROFILE.name + '上游僅提供廣告，無法播放', { retryable: false });
        return {
          streams: [{ url: address, format: /\.m3u8(?:[?#]|$)/i.test(address) ? 'hls' : 'progressive', headers: { Referer: 'https://tv.juzi11.com/', 'User-Agent': UA }, proxy: true }],
          servers: [{ id: 'main', label: '主線路' }]
        };
      },
      matchUrl({ url }) {
        try {
          const parsed = new URL(url);
          if (!PROFILE.hosts.includes(parsed.hostname)) return null;
          const seriesID = sourceIDFromURL(parsed.pathname);
          return numericID(seriesID) ? { mediaId: PROFILE.source + ':' + seriesID } : null;
        } catch { return null; }
      }
    }
  };
  plugin.matchUrl = plugin.media.matchUrl;
  return plugin;
}