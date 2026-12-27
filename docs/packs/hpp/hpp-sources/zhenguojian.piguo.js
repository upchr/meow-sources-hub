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

// HPP source plugin: 皮果 (maccms-type duanju source).
// Base URL / category tokens / path styles are upstream public site constants,
// not user credentials. No user credential, signed URL or API key is stored.
export const meta = {
  category: 'drama',
  updateUrl: 'https://raw.githubusercontent.com/davncl-star/hghub-hongguo-plugins/main/dist/piguo.js',
  id: 'zhenguojian.piguo',
  title: '皮果',
  name: '皮果',
  version: '0.6.22',
  protocol: 1,
  kind: 'source',
  description: '皮果：短劇 maccms 網頁站源',
  homepage: 'https://ptt.red/',
  defaultHeaders: { Referer: 'https://ptt.red/' },
  timeouts: { read: 30, playback: 60 }
};

const PROFILE = {
  source: 'piguo',
  name: '皮果',
  base: 'https://ptt.red',
  hosts: ["ptt.red","www.ptt.red"],
  categories: [{"id":"67","label":"爽剧"},{"id":"68","label":"言情"},{"id":"70","label":"穿越"},{"id":"71","label":"悬疑"},{"id":"73","label":"古装"},{"id":"80","label":"都市"},{"id":"84","label":"甜宠"},{"id":"85","label":"恋爱"},{"id":"74","label":"其他"}],
  defaultCategory: '67',
  catalogURL(category, page) {
      const c = category || '67';
      return SITE + '/p/66/c/' + encodeURIComponent(c) + (page <= 1 ? '' : '?year=&page=' + page);
    },
  searchURL(keyword) { return SITE + '/q/' + encodeURIComponent(keyword) + '?page=1'; },
  detailPaths: ["/{id}","/p/66/d/{id}","/movie/{id}"]
};
const SITE = PROFILE.base;
// 上游公開頁面使用的通用瀏覽器 UA，不是使用者憑證。
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const CARD_CLASSES = ['card', 'col-lg-2', 'col-xl-2', 'module-item', 'module-poster-item', 'public-list-box', 'videoBox', 'detail-list-item', 'col-md-6', 'col-6', 'listItem', 'FeaturedList_featuredItem', 'BrowseList_listItem', 'SecondList_secondListItem', 'vodlist__item', 'v_list', 'entry-wrapper', 'TagBookList_tagItem'];
const PLAYLIST_CLASSES = ['content__playlist', 'playlink', 'pcDrama_catalogItem', 'catalogItem', 'playlist', 'tab-pane', 'playList'];
const REMARK_CLASSES = ['meta-post-type2', 'imagelabel', 'module-item-note', 'pic-text', 'lastChapter', 'SecondList_totalChapterNum', 'SecondList_bookType'];
const DETAIL_LINK = /(?:voddetail|zywdetail|zywview|xzyxvd|xzyxvt|detail|vod|show|drama|movie|tv|p\/66\/d)\//i;
const PLAY_LINK = /(?:^|\/)(?:vod\/)?play\/|\/vodplay\/|\/drama-play|episode_id=/i;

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
// CDNLah 挑戰需要大量 SHA-256。以下為完全展開（unrolled）的單輪壓縮實作：
// 只算第二個 block 並沿用第一個 block 的 midstate，實測（MI 8 / QuickJS）約 0.40ms 一次，
// 比逐次 host IPC 的 hg.crypto.digest 或泛用 sha256 快一個數量級。
const HEXC_=0;
const HEXC=[48,49,50,51,52,53,54,55,56,57,97,98,99,100,101,102];
const K=[1116352408,1899447441,3049323471,3921009573,961987163,1508970993,2453635748,2870763221,3624381080,310598401,607225278,1426881987,1925078388,2162078206,2614888103,3248222580,3835390401,4022224774,264347078,604807628,770255983,1249150122,1555081692,1996064986,2554220882,2821834349,2952996808,3210313671,3336571891,3584528711,113926993,338241895,666307205,773529912,1294757372,1396182291,1695183700,1986661051,2177026350,2456956037,2730485921,2820302411,3259730800,3345764771,3516065817,3600352804,4094571909,275423344,430227734,506948616,659060556,883997877,958139571,1322822218,1537002063,1747873779,1955562222,2024104815,2227730452,2361852424,2428436474,2756734187,3204031479,3329325298];
function powMid(seed){
 const w=new Int32Array(64);
 for(let i=0;i<16;i++){const o=i*4;w[i]=(seed.charCodeAt(o)<<24)|(seed.charCodeAt(o+1)<<16)|(seed.charCodeAt(o+2)<<8)|seed.charCodeAt(o+3);}
 for(let i=16;i<64;i++){const x=w[i-15],y=w[i-2];w[i]=(w[i-16]+(((x>>>7)|(x<<25))^((x>>>18)|(x<<14))^(x>>>3))+w[i-7]+(((y>>>17)|(y<<15))^((y>>>19)|(y<<13))^(y>>>10)))|0;}
 const h=Int32Array.from([0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19]);
 let a=h[0],b=h[1],c=h[2],d=h[3],e=h[4],f=h[5],g=h[6],hh=h[7];
 for(let i=0;i<64;i++){const S1=((e>>>6)|(e<<26))^((e>>>11)|(e<<21))^((e>>>25)|(e<<7));const t1=(hh+S1+((e&f)^((~e)&g))+K[i]+w[i])|0;const S0=((a>>>2)|(a<<30))^((a>>>13)|(a<<19))^((a>>>22)|(a<<10));const t2=(S0+((a&b)^(a&c)^(b&c)))|0;hh=g;g=f;f=e;e=(d+t1)|0;d=c;c=b;b=a;a=(t1+t2)|0;}
 h[0]=(h[0]+a)|0;h[1]=(h[1]+b)|0;h[2]=(h[2]+c)|0;h[3]=(h[3]+d)|0;h[4]=(h[4]+e)|0;h[5]=(h[5]+f)|0;h[6]=(h[6]+g)|0;h[7]=(h[7]+hh)|0;
 return h;
}

function powSolve(seed,start,deadline,now,thresh){
 const W=new Int32Array(64);
 for(let i=0;i<16;i++){const o=64+i*4;W[i]=(seed.charCodeAt(o)<<24)|(seed.charCodeAt(o+1)<<16)|(seed.charCodeAt(o+2)<<8)|seed.charCodeAt(o+3);}
 W[6]=((seed.charCodeAt(88)<<24)|(seed.charCodeAt(89)<<16)|0x3030)|0;
 W[7]=0x30303030;W[11]=0;W[12]=0;W[13]=0;W[14]=0;W[15]=848;
 const m=powMid(seed);
 const m0=m[0],m1=m[1],m2=m[2],m3=m[3],m4=m[4],m5=m[5],m6=m[6],m7=m[7];
 for(let v=start;v<0x7fffffff;v++){
  if((v&2047)===0&&now()>=deadline) return {nonce:-1,cursor:v};
  const q0=(v>>>28)&15,q1=(v>>>24)&15,q2=(v>>>20)&15,q3=(v>>>16)&15,q4=(v>>>12)&15,q5=(v>>>8)&15,q6=(v>>>4)&15,q7=v&15;
  W[8]=((48<<24)|(48<<16)|(HEXC[q0]<<8)|HEXC[q1])|0;
  W[9]=((HEXC[q2]<<24)|(HEXC[q3]<<16)|(HEXC[q4]<<8)|HEXC[q5])|0;
  W[10]=((HEXC[q6]<<24)|(HEXC[q7]<<16)|(0x80<<8))|0;
  let A=m0,B=m1,C=m2,D=m3,E=m4,F=m5,G=m6,H=m7,t1=0,t2=0,S0=0,S1=0,ch=0,mj=0,xs=0,ys=0;
  S1=(((E>>>6)|(E<<26))^((E>>>11)|(E<<21))^((E>>>25)|(E<<7)));
  ch=((E&F)^((~E)&G));
  t1=(H+S1+ch+1116352408+W[0])|0;
  S0=(((A>>>2)|(A<<30))^((A>>>13)|(A<<19))^((A>>>22)|(A<<10)));
  mj=((A&B)^(A&C)^(B&C));
  t2=(S0+mj)|0;
  D=(D+t1)|0;H=(t1+t2)|0;
  S1=(((D>>>6)|(D<<26))^((D>>>11)|(D<<21))^((D>>>25)|(D<<7)));
  ch=((D&E)^((~D)&F));
  t1=(G+S1+ch+1899447441+W[1])|0;
  S0=(((H>>>2)|(H<<30))^((H>>>13)|(H<<19))^((H>>>22)|(H<<10)));
  mj=((H&A)^(H&B)^(A&B));
  t2=(S0+mj)|0;
  C=(C+t1)|0;G=(t1+t2)|0;
  S1=(((C>>>6)|(C<<26))^((C>>>11)|(C<<21))^((C>>>25)|(C<<7)));
  ch=((C&D)^((~C)&E));
  t1=(F+S1+ch+(-1245643825)+W[2])|0;
  S0=(((G>>>2)|(G<<30))^((G>>>13)|(G<<19))^((G>>>22)|(G<<10)));
  mj=((G&H)^(G&A)^(H&A));
  t2=(S0+mj)|0;
  B=(B+t1)|0;F=(t1+t2)|0;
  S1=(((B>>>6)|(B<<26))^((B>>>11)|(B<<21))^((B>>>25)|(B<<7)));
  ch=((B&C)^((~B)&D));
  t1=(E+S1+ch+(-373957723)+W[3])|0;
  S0=(((F>>>2)|(F<<30))^((F>>>13)|(F<<19))^((F>>>22)|(F<<10)));
  mj=((F&G)^(F&H)^(G&H));
  t2=(S0+mj)|0;
  A=(A+t1)|0;E=(t1+t2)|0;
  S1=(((A>>>6)|(A<<26))^((A>>>11)|(A<<21))^((A>>>25)|(A<<7)));
  ch=((A&B)^((~A)&C));
  t1=(D+S1+ch+961987163+W[4])|0;
  S0=(((E>>>2)|(E<<30))^((E>>>13)|(E<<19))^((E>>>22)|(E<<10)));
  mj=((E&F)^(E&G)^(F&G));
  t2=(S0+mj)|0;
  H=(H+t1)|0;D=(t1+t2)|0;
  S1=(((H>>>6)|(H<<26))^((H>>>11)|(H<<21))^((H>>>25)|(H<<7)));
  ch=((H&A)^((~H)&B));
  t1=(C+S1+ch+1508970993+W[5])|0;
  S0=(((D>>>2)|(D<<30))^((D>>>13)|(D<<19))^((D>>>22)|(D<<10)));
  mj=((D&E)^(D&F)^(E&F));
  t2=(S0+mj)|0;
  G=(G+t1)|0;C=(t1+t2)|0;
  S1=(((G>>>6)|(G<<26))^((G>>>11)|(G<<21))^((G>>>25)|(G<<7)));
  ch=((G&H)^((~G)&A));
  t1=(B+S1+ch+(-1841331548)+W[6])|0;
  S0=(((C>>>2)|(C<<30))^((C>>>13)|(C<<19))^((C>>>22)|(C<<10)));
  mj=((C&D)^(C&E)^(D&E));
  t2=(S0+mj)|0;
  F=(F+t1)|0;B=(t1+t2)|0;
  S1=(((F>>>6)|(F<<26))^((F>>>11)|(F<<21))^((F>>>25)|(F<<7)));
  ch=((F&G)^((~F)&H));
  t1=(A+S1+ch+(-1424204075)+W[7])|0;
  S0=(((B>>>2)|(B<<30))^((B>>>13)|(B<<19))^((B>>>22)|(B<<10)));
  mj=((B&C)^(B&D)^(C&D));
  t2=(S0+mj)|0;
  E=(E+t1)|0;A=(t1+t2)|0;
  S1=(((E>>>6)|(E<<26))^((E>>>11)|(E<<21))^((E>>>25)|(E<<7)));
  ch=((E&F)^((~E)&G));
  t1=(H+S1+ch+(-670586216)+W[8])|0;
  S0=(((A>>>2)|(A<<30))^((A>>>13)|(A<<19))^((A>>>22)|(A<<10)));
  mj=((A&B)^(A&C)^(B&C));
  t2=(S0+mj)|0;
  D=(D+t1)|0;H=(t1+t2)|0;
  S1=(((D>>>6)|(D<<26))^((D>>>11)|(D<<21))^((D>>>25)|(D<<7)));
  ch=((D&E)^((~D)&F));
  t1=(G+S1+ch+310598401+W[9])|0;
  S0=(((H>>>2)|(H<<30))^((H>>>13)|(H<<19))^((H>>>22)|(H<<10)));
  mj=((H&A)^(H&B)^(A&B));
  t2=(S0+mj)|0;
  C=(C+t1)|0;G=(t1+t2)|0;
  S1=(((C>>>6)|(C<<26))^((C>>>11)|(C<<21))^((C>>>25)|(C<<7)));
  ch=((C&D)^((~C)&E));
  t1=(F+S1+ch+607225278+W[10])|0;
  S0=(((G>>>2)|(G<<30))^((G>>>13)|(G<<19))^((G>>>22)|(G<<10)));
  mj=((G&H)^(G&A)^(H&A));
  t2=(S0+mj)|0;
  B=(B+t1)|0;F=(t1+t2)|0;
  S1=(((B>>>6)|(B<<26))^((B>>>11)|(B<<21))^((B>>>25)|(B<<7)));
  ch=((B&C)^((~B)&D));
  t1=(E+S1+ch+1426881987+W[11])|0;
  S0=(((F>>>2)|(F<<30))^((F>>>13)|(F<<19))^((F>>>22)|(F<<10)));
  mj=((F&G)^(F&H)^(G&H));
  t2=(S0+mj)|0;
  A=(A+t1)|0;E=(t1+t2)|0;
  S1=(((A>>>6)|(A<<26))^((A>>>11)|(A<<21))^((A>>>25)|(A<<7)));
  ch=((A&B)^((~A)&C));
  t1=(D+S1+ch+1925078388+W[12])|0;
  S0=(((E>>>2)|(E<<30))^((E>>>13)|(E<<19))^((E>>>22)|(E<<10)));
  mj=((E&F)^(E&G)^(F&G));
  t2=(S0+mj)|0;
  H=(H+t1)|0;D=(t1+t2)|0;
  S1=(((H>>>6)|(H<<26))^((H>>>11)|(H<<21))^((H>>>25)|(H<<7)));
  ch=((H&A)^((~H)&B));
  t1=(C+S1+ch+(-2132889090)+W[13])|0;
  S0=(((D>>>2)|(D<<30))^((D>>>13)|(D<<19))^((D>>>22)|(D<<10)));
  mj=((D&E)^(D&F)^(E&F));
  t2=(S0+mj)|0;
  G=(G+t1)|0;C=(t1+t2)|0;
  S1=(((G>>>6)|(G<<26))^((G>>>11)|(G<<21))^((G>>>25)|(G<<7)));
  ch=((G&H)^((~G)&A));
  t1=(B+S1+ch+(-1680079193)+W[14])|0;
  S0=(((C>>>2)|(C<<30))^((C>>>13)|(C<<19))^((C>>>22)|(C<<10)));
  mj=((C&D)^(C&E)^(D&E));
  t2=(S0+mj)|0;
  F=(F+t1)|0;B=(t1+t2)|0;
  S1=(((F>>>6)|(F<<26))^((F>>>11)|(F<<21))^((F>>>25)|(F<<7)));
  ch=((F&G)^((~F)&H));
  t1=(A+S1+ch+(-1046744716)+W[15])|0;
  S0=(((B>>>2)|(B<<30))^((B>>>13)|(B<<19))^((B>>>22)|(B<<10)));
  mj=((B&C)^(B&D)^(C&D));
  t2=(S0+mj)|0;
  E=(E+t1)|0;A=(t1+t2)|0;
  xs=W[1];ys=W[14];
  W[16]=(W[0]+((((xs>>>7)|(xs<<25))^((xs>>>18)|(xs<<14))^(xs>>>3)))+W[9]+((((ys>>>17)|(ys<<15))^((ys>>>19)|(ys<<13))^(ys>>>10))))|0;
  S1=(((E>>>6)|(E<<26))^((E>>>11)|(E<<21))^((E>>>25)|(E<<7)));
  ch=((E&F)^((~E)&G));
  t1=(H+S1+ch+(-459576895)+W[16])|0;
  S0=(((A>>>2)|(A<<30))^((A>>>13)|(A<<19))^((A>>>22)|(A<<10)));
  mj=((A&B)^(A&C)^(B&C));
  t2=(S0+mj)|0;
  D=(D+t1)|0;H=(t1+t2)|0;
  xs=W[2];ys=W[15];
  W[17]=(W[1]+((((xs>>>7)|(xs<<25))^((xs>>>18)|(xs<<14))^(xs>>>3)))+W[10]+((((ys>>>17)|(ys<<15))^((ys>>>19)|(ys<<13))^(ys>>>10))))|0;
  S1=(((D>>>6)|(D<<26))^((D>>>11)|(D<<21))^((D>>>25)|(D<<7)));
  ch=((D&E)^((~D)&F));
  t1=(G+S1+ch+(-272742522)+W[17])|0;
  S0=(((H>>>2)|(H<<30))^((H>>>13)|(H<<19))^((H>>>22)|(H<<10)));
  mj=((H&A)^(H&B)^(A&B));
  t2=(S0+mj)|0;
  C=(C+t1)|0;G=(t1+t2)|0;
  xs=W[3];ys=W[16];
  W[18]=(W[2]+((((xs>>>7)|(xs<<25))^((xs>>>18)|(xs<<14))^(xs>>>3)))+W[11]+((((ys>>>17)|(ys<<15))^((ys>>>19)|(ys<<13))^(ys>>>10))))|0;
  S1=(((C>>>6)|(C<<26))^((C>>>11)|(C<<21))^((C>>>25)|(C<<7)));
  ch=((C&D)^((~C)&E));
  t1=(F+S1+ch+264347078+W[18])|0;
  S0=(((G>>>2)|(G<<30))^((G>>>13)|(G<<19))^((G>>>22)|(G<<10)));
  mj=((G&H)^(G&A)^(H&A));
  t2=(S0+mj)|0;
  B=(B+t1)|0;F=(t1+t2)|0;
  xs=W[4];ys=W[17];
  W[19]=(W[3]+((((xs>>>7)|(xs<<25))^((xs>>>18)|(xs<<14))^(xs>>>3)))+W[12]+((((ys>>>17)|(ys<<15))^((ys>>>19)|(ys<<13))^(ys>>>10))))|0;
  S1=(((B>>>6)|(B<<26))^((B>>>11)|(B<<21))^((B>>>25)|(B<<7)));
  ch=((B&C)^((~B)&D));
  t1=(E+S1+ch+604807628+W[19])|0;
  S0=(((F>>>2)|(F<<30))^((F>>>13)|(F<<19))^((F>>>22)|(F<<10)));
  mj=((F&G)^(F&H)^(G&H));
  t2=(S0+mj)|0;
  A=(A+t1)|0;E=(t1+t2)|0;
  xs=W[5];ys=W[18];
  W[20]=(W[4]+((((xs>>>7)|(xs<<25))^((xs>>>18)|(xs<<14))^(xs>>>3)))+W[13]+((((ys>>>17)|(ys<<15))^((ys>>>19)|(ys<<13))^(ys>>>10))))|0;
  S1=(((A>>>6)|(A<<26))^((A>>>11)|(A<<21))^((A>>>25)|(A<<7)));
  ch=((A&B)^((~A)&C));
  t1=(D+S1+ch+770255983+W[20])|0;
  S0=(((E>>>2)|(E<<30))^((E>>>13)|(E<<19))^((E>>>22)|(E<<10)));
  mj=((E&F)^(E&G)^(F&G));
  t2=(S0+mj)|0;
  H=(H+t1)|0;D=(t1+t2)|0;
  xs=W[6];ys=W[19];
  W[21]=(W[5]+((((xs>>>7)|(xs<<25))^((xs>>>18)|(xs<<14))^(xs>>>3)))+W[14]+((((ys>>>17)|(ys<<15))^((ys>>>19)|(ys<<13))^(ys>>>10))))|0;
  S1=(((H>>>6)|(H<<26))^((H>>>11)|(H<<21))^((H>>>25)|(H<<7)));
  ch=((H&A)^((~H)&B));
  t1=(C+S1+ch+1249150122+W[21])|0;
  S0=(((D>>>2)|(D<<30))^((D>>>13)|(D<<19))^((D>>>22)|(D<<10)));
  mj=((D&E)^(D&F)^(E&F));
  t2=(S0+mj)|0;
  G=(G+t1)|0;C=(t1+t2)|0;
  xs=W[7];ys=W[20];
  W[22]=(W[6]+((((xs>>>7)|(xs<<25))^((xs>>>18)|(xs<<14))^(xs>>>3)))+W[15]+((((ys>>>17)|(ys<<15))^((ys>>>19)|(ys<<13))^(ys>>>10))))|0;
  S1=(((G>>>6)|(G<<26))^((G>>>11)|(G<<21))^((G>>>25)|(G<<7)));
  ch=((G&H)^((~G)&A));
  t1=(B+S1+ch+1555081692+W[22])|0;
  S0=(((C>>>2)|(C<<30))^((C>>>13)|(C<<19))^((C>>>22)|(C<<10)));
  mj=((C&D)^(C&E)^(D&E));
  t2=(S0+mj)|0;
  F=(F+t1)|0;B=(t1+t2)|0;
  xs=W[8];ys=W[21];
  W[23]=(W[7]+((((xs>>>7)|(xs<<25))^((xs>>>18)|(xs<<14))^(xs>>>3)))+W[16]+((((ys>>>17)|(ys<<15))^((ys>>>19)|(ys<<13))^(ys>>>10))))|0;
  S1=(((F>>>6)|(F<<26))^((F>>>11)|(F<<21))^((F>>>25)|(F<<7)));
  ch=((F&G)^((~F)&H));
  t1=(A+S1+ch+1996064986+W[23])|0;
  S0=(((B>>>2)|(B<<30))^((B>>>13)|(B<<19))^((B>>>22)|(B<<10)));
  mj=((B&C)^(B&D)^(C&D));
  t2=(S0+mj)|0;
  E=(E+t1)|0;A=(t1+t2)|0;
  xs=W[9];ys=W[22];
  W[24]=(W[8]+((((xs>>>7)|(xs<<25))^((xs>>>18)|(xs<<14))^(xs>>>3)))+W[17]+((((ys>>>17)|(ys<<15))^((ys>>>19)|(ys<<13))^(ys>>>10))))|0;
  S1=(((E>>>6)|(E<<26))^((E>>>11)|(E<<21))^((E>>>25)|(E<<7)));
  ch=((E&F)^((~E)&G));
  t1=(H+S1+ch+(-1740746414)+W[24])|0;
  S0=(((A>>>2)|(A<<30))^((A>>>13)|(A<<19))^((A>>>22)|(A<<10)));
  mj=((A&B)^(A&C)^(B&C));
  t2=(S0+mj)|0;
  D=(D+t1)|0;H=(t1+t2)|0;
  xs=W[10];ys=W[23];
  W[25]=(W[9]+((((xs>>>7)|(xs<<25))^((xs>>>18)|(xs<<14))^(xs>>>3)))+W[18]+((((ys>>>17)|(ys<<15))^((ys>>>19)|(ys<<13))^(ys>>>10))))|0;
  S1=(((D>>>6)|(D<<26))^((D>>>11)|(D<<21))^((D>>>25)|(D<<7)));
  ch=((D&E)^((~D)&F));
  t1=(G+S1+ch+(-1473132947)+W[25])|0;
  S0=(((H>>>2)|(H<<30))^((H>>>13)|(H<<19))^((H>>>22)|(H<<10)));
  mj=((H&A)^(H&B)^(A&B));
  t2=(S0+mj)|0;
  C=(C+t1)|0;G=(t1+t2)|0;
  xs=W[11];ys=W[24];
  W[26]=(W[10]+((((xs>>>7)|(xs<<25))^((xs>>>18)|(xs<<14))^(xs>>>3)))+W[19]+((((ys>>>17)|(ys<<15))^((ys>>>19)|(ys<<13))^(ys>>>10))))|0;
  S1=(((C>>>6)|(C<<26))^((C>>>11)|(C<<21))^((C>>>25)|(C<<7)));
  ch=((C&D)^((~C)&E));
  t1=(F+S1+ch+(-1341970488)+W[26])|0;
  S0=(((G>>>2)|(G<<30))^((G>>>13)|(G<<19))^((G>>>22)|(G<<10)));
  mj=((G&H)^(G&A)^(H&A));
  t2=(S0+mj)|0;
  B=(B+t1)|0;F=(t1+t2)|0;
  xs=W[12];ys=W[25];
  W[27]=(W[11]+((((xs>>>7)|(xs<<25))^((xs>>>18)|(xs<<14))^(xs>>>3)))+W[20]+((((ys>>>17)|(ys<<15))^((ys>>>19)|(ys<<13))^(ys>>>10))))|0;
  S1=(((B>>>6)|(B<<26))^((B>>>11)|(B<<21))^((B>>>25)|(B<<7)));
  ch=((B&C)^((~B)&D));
  t1=(E+S1+ch+(-1084653625)+W[27])|0;
  S0=(((F>>>2)|(F<<30))^((F>>>13)|(F<<19))^((F>>>22)|(F<<10)));
  mj=((F&G)^(F&H)^(G&H));
  t2=(S0+mj)|0;
  A=(A+t1)|0;E=(t1+t2)|0;
  xs=W[13];ys=W[26];
  W[28]=(W[12]+((((xs>>>7)|(xs<<25))^((xs>>>18)|(xs<<14))^(xs>>>3)))+W[21]+((((ys>>>17)|(ys<<15))^((ys>>>19)|(ys<<13))^(ys>>>10))))|0;
  S1=(((A>>>6)|(A<<26))^((A>>>11)|(A<<21))^((A>>>25)|(A<<7)));
  ch=((A&B)^((~A)&C));
  t1=(D+S1+ch+(-958395405)+W[28])|0;
  S0=(((E>>>2)|(E<<30))^((E>>>13)|(E<<19))^((E>>>22)|(E<<10)));
  mj=((E&F)^(E&G)^(F&G));
  t2=(S0+mj)|0;
  H=(H+t1)|0;D=(t1+t2)|0;
  xs=W[14];ys=W[27];
  W[29]=(W[13]+((((xs>>>7)|(xs<<25))^((xs>>>18)|(xs<<14))^(xs>>>3)))+W[22]+((((ys>>>17)|(ys<<15))^((ys>>>19)|(ys<<13))^(ys>>>10))))|0;
  S1=(((H>>>6)|(H<<26))^((H>>>11)|(H<<21))^((H>>>25)|(H<<7)));
  ch=((H&A)^((~H)&B));
  t1=(C+S1+ch+(-710438585)+W[29])|0;
  S0=(((D>>>2)|(D<<30))^((D>>>13)|(D<<19))^((D>>>22)|(D<<10)));
  mj=((D&E)^(D&F)^(E&F));
  t2=(S0+mj)|0;
  G=(G+t1)|0;C=(t1+t2)|0;
  xs=W[15];ys=W[28];
  W[30]=(W[14]+((((xs>>>7)|(xs<<25))^((xs>>>18)|(xs<<14))^(xs>>>3)))+W[23]+((((ys>>>17)|(ys<<15))^((ys>>>19)|(ys<<13))^(ys>>>10))))|0;
  S1=(((G>>>6)|(G<<26))^((G>>>11)|(G<<21))^((G>>>25)|(G<<7)));
  ch=((G&H)^((~G)&A));
  t1=(B+S1+ch+113926993+W[30])|0;
  S0=(((C>>>2)|(C<<30))^((C>>>13)|(C<<19))^((C>>>22)|(C<<10)));
  mj=((C&D)^(C&E)^(D&E));
  t2=(S0+mj)|0;
  F=(F+t1)|0;B=(t1+t2)|0;
  xs=W[16];ys=W[29];
  W[31]=(W[15]+((((xs>>>7)|(xs<<25))^((xs>>>18)|(xs<<14))^(xs>>>3)))+W[24]+((((ys>>>17)|(ys<<15))^((ys>>>19)|(ys<<13))^(ys>>>10))))|0;
  S1=(((F>>>6)|(F<<26))^((F>>>11)|(F<<21))^((F>>>25)|(F<<7)));
  ch=((F&G)^((~F)&H));
  t1=(A+S1+ch+338241895+W[31])|0;
  S0=(((B>>>2)|(B<<30))^((B>>>13)|(B<<19))^((B>>>22)|(B<<10)));
  mj=((B&C)^(B&D)^(C&D));
  t2=(S0+mj)|0;
  E=(E+t1)|0;A=(t1+t2)|0;
  xs=W[17];ys=W[30];
  W[32]=(W[16]+((((xs>>>7)|(xs<<25))^((xs>>>18)|(xs<<14))^(xs>>>3)))+W[25]+((((ys>>>17)|(ys<<15))^((ys>>>19)|(ys<<13))^(ys>>>10))))|0;
  S1=(((E>>>6)|(E<<26))^((E>>>11)|(E<<21))^((E>>>25)|(E<<7)));
  ch=((E&F)^((~E)&G));
  t1=(H+S1+ch+666307205+W[32])|0;
  S0=(((A>>>2)|(A<<30))^((A>>>13)|(A<<19))^((A>>>22)|(A<<10)));
  mj=((A&B)^(A&C)^(B&C));
  t2=(S0+mj)|0;
  D=(D+t1)|0;H=(t1+t2)|0;
  xs=W[18];ys=W[31];
  W[33]=(W[17]+((((xs>>>7)|(xs<<25))^((xs>>>18)|(xs<<14))^(xs>>>3)))+W[26]+((((ys>>>17)|(ys<<15))^((ys>>>19)|(ys<<13))^(ys>>>10))))|0;
  S1=(((D>>>6)|(D<<26))^((D>>>11)|(D<<21))^((D>>>25)|(D<<7)));
  ch=((D&E)^((~D)&F));
  t1=(G+S1+ch+773529912+W[33])|0;
  S0=(((H>>>2)|(H<<30))^((H>>>13)|(H<<19))^((H>>>22)|(H<<10)));
  mj=((H&A)^(H&B)^(A&B));
  t2=(S0+mj)|0;
  C=(C+t1)|0;G=(t1+t2)|0;
  xs=W[19];ys=W[32];
  W[34]=(W[18]+((((xs>>>7)|(xs<<25))^((xs>>>18)|(xs<<14))^(xs>>>3)))+W[27]+((((ys>>>17)|(ys<<15))^((ys>>>19)|(ys<<13))^(ys>>>10))))|0;
  S1=(((C>>>6)|(C<<26))^((C>>>11)|(C<<21))^((C>>>25)|(C<<7)));
  ch=((C&D)^((~C)&E));
  t1=(F+S1+ch+1294757372+W[34])|0;
  S0=(((G>>>2)|(G<<30))^((G>>>13)|(G<<19))^((G>>>22)|(G<<10)));
  mj=((G&H)^(G&A)^(H&A));
  t2=(S0+mj)|0;
  B=(B+t1)|0;F=(t1+t2)|0;
  xs=W[20];ys=W[33];
  W[35]=(W[19]+((((xs>>>7)|(xs<<25))^((xs>>>18)|(xs<<14))^(xs>>>3)))+W[28]+((((ys>>>17)|(ys<<15))^((ys>>>19)|(ys<<13))^(ys>>>10))))|0;
  S1=(((B>>>6)|(B<<26))^((B>>>11)|(B<<21))^((B>>>25)|(B<<7)));
  ch=((B&C)^((~B)&D));
  t1=(E+S1+ch+1396182291+W[35])|0;
  S0=(((F>>>2)|(F<<30))^((F>>>13)|(F<<19))^((F>>>22)|(F<<10)));
  mj=((F&G)^(F&H)^(G&H));
  t2=(S0+mj)|0;
  A=(A+t1)|0;E=(t1+t2)|0;
  xs=W[21];ys=W[34];
  W[36]=(W[20]+((((xs>>>7)|(xs<<25))^((xs>>>18)|(xs<<14))^(xs>>>3)))+W[29]+((((ys>>>17)|(ys<<15))^((ys>>>19)|(ys<<13))^(ys>>>10))))|0;
  S1=(((A>>>6)|(A<<26))^((A>>>11)|(A<<21))^((A>>>25)|(A<<7)));
  ch=((A&B)^((~A)&C));
  t1=(D+S1+ch+1695183700+W[36])|0;
  S0=(((E>>>2)|(E<<30))^((E>>>13)|(E<<19))^((E>>>22)|(E<<10)));
  mj=((E&F)^(E&G)^(F&G));
  t2=(S0+mj)|0;
  H=(H+t1)|0;D=(t1+t2)|0;
  xs=W[22];ys=W[35];
  W[37]=(W[21]+((((xs>>>7)|(xs<<25))^((xs>>>18)|(xs<<14))^(xs>>>3)))+W[30]+((((ys>>>17)|(ys<<15))^((ys>>>19)|(ys<<13))^(ys>>>10))))|0;
  S1=(((H>>>6)|(H<<26))^((H>>>11)|(H<<21))^((H>>>25)|(H<<7)));
  ch=((H&A)^((~H)&B));
  t1=(C+S1+ch+1986661051+W[37])|0;
  S0=(((D>>>2)|(D<<30))^((D>>>13)|(D<<19))^((D>>>22)|(D<<10)));
  mj=((D&E)^(D&F)^(E&F));
  t2=(S0+mj)|0;
  G=(G+t1)|0;C=(t1+t2)|0;
  xs=W[23];ys=W[36];
  W[38]=(W[22]+((((xs>>>7)|(xs<<25))^((xs>>>18)|(xs<<14))^(xs>>>3)))+W[31]+((((ys>>>17)|(ys<<15))^((ys>>>19)|(ys<<13))^(ys>>>10))))|0;
  S1=(((G>>>6)|(G<<26))^((G>>>11)|(G<<21))^((G>>>25)|(G<<7)));
  ch=((G&H)^((~G)&A));
  t1=(B+S1+ch+(-2117940946)+W[38])|0;
  S0=(((C>>>2)|(C<<30))^((C>>>13)|(C<<19))^((C>>>22)|(C<<10)));
  mj=((C&D)^(C&E)^(D&E));
  t2=(S0+mj)|0;
  F=(F+t1)|0;B=(t1+t2)|0;
  xs=W[24];ys=W[37];
  W[39]=(W[23]+((((xs>>>7)|(xs<<25))^((xs>>>18)|(xs<<14))^(xs>>>3)))+W[32]+((((ys>>>17)|(ys<<15))^((ys>>>19)|(ys<<13))^(ys>>>10))))|0;
  S1=(((F>>>6)|(F<<26))^((F>>>11)|(F<<21))^((F>>>25)|(F<<7)));
  ch=((F&G)^((~F)&H));
  t1=(A+S1+ch+(-1838011259)+W[39])|0;
  S0=(((B>>>2)|(B<<30))^((B>>>13)|(B<<19))^((B>>>22)|(B<<10)));
  mj=((B&C)^(B&D)^(C&D));
  t2=(S0+mj)|0;
  E=(E+t1)|0;A=(t1+t2)|0;
  xs=W[25];ys=W[38];
  W[40]=(W[24]+((((xs>>>7)|(xs<<25))^((xs>>>18)|(xs<<14))^(xs>>>3)))+W[33]+((((ys>>>17)|(ys<<15))^((ys>>>19)|(ys<<13))^(ys>>>10))))|0;
  S1=(((E>>>6)|(E<<26))^((E>>>11)|(E<<21))^((E>>>25)|(E<<7)));
  ch=((E&F)^((~E)&G));
  t1=(H+S1+ch+(-1564481375)+W[40])|0;
  S0=(((A>>>2)|(A<<30))^((A>>>13)|(A<<19))^((A>>>22)|(A<<10)));
  mj=((A&B)^(A&C)^(B&C));
  t2=(S0+mj)|0;
  D=(D+t1)|0;H=(t1+t2)|0;
  xs=W[26];ys=W[39];
  W[41]=(W[25]+((((xs>>>7)|(xs<<25))^((xs>>>18)|(xs<<14))^(xs>>>3)))+W[34]+((((ys>>>17)|(ys<<15))^((ys>>>19)|(ys<<13))^(ys>>>10))))|0;
  S1=(((D>>>6)|(D<<26))^((D>>>11)|(D<<21))^((D>>>25)|(D<<7)));
  ch=((D&E)^((~D)&F));
  t1=(G+S1+ch+(-1474664885)+W[41])|0;
  S0=(((H>>>2)|(H<<30))^((H>>>13)|(H<<19))^((H>>>22)|(H<<10)));
  mj=((H&A)^(H&B)^(A&B));
  t2=(S0+mj)|0;
  C=(C+t1)|0;G=(t1+t2)|0;
  xs=W[27];ys=W[40];
  W[42]=(W[26]+((((xs>>>7)|(xs<<25))^((xs>>>18)|(xs<<14))^(xs>>>3)))+W[35]+((((ys>>>17)|(ys<<15))^((ys>>>19)|(ys<<13))^(ys>>>10))))|0;
  S1=(((C>>>6)|(C<<26))^((C>>>11)|(C<<21))^((C>>>25)|(C<<7)));
  ch=((C&D)^((~C)&E));
  t1=(F+S1+ch+(-1035236496)+W[42])|0;
  S0=(((G>>>2)|(G<<30))^((G>>>13)|(G<<19))^((G>>>22)|(G<<10)));
  mj=((G&H)^(G&A)^(H&A));
  t2=(S0+mj)|0;
  B=(B+t1)|0;F=(t1+t2)|0;
  xs=W[28];ys=W[41];
  W[43]=(W[27]+((((xs>>>7)|(xs<<25))^((xs>>>18)|(xs<<14))^(xs>>>3)))+W[36]+((((ys>>>17)|(ys<<15))^((ys>>>19)|(ys<<13))^(ys>>>10))))|0;
  S1=(((B>>>6)|(B<<26))^((B>>>11)|(B<<21))^((B>>>25)|(B<<7)));
  ch=((B&C)^((~B)&D));
  t1=(E+S1+ch+(-949202525)+W[43])|0;
  S0=(((F>>>2)|(F<<30))^((F>>>13)|(F<<19))^((F>>>22)|(F<<10)));
  mj=((F&G)^(F&H)^(G&H));
  t2=(S0+mj)|0;
  A=(A+t1)|0;E=(t1+t2)|0;
  xs=W[29];ys=W[42];
  W[44]=(W[28]+((((xs>>>7)|(xs<<25))^((xs>>>18)|(xs<<14))^(xs>>>3)))+W[37]+((((ys>>>17)|(ys<<15))^((ys>>>19)|(ys<<13))^(ys>>>10))))|0;
  S1=(((A>>>6)|(A<<26))^((A>>>11)|(A<<21))^((A>>>25)|(A<<7)));
  ch=((A&B)^((~A)&C));
  t1=(D+S1+ch+(-778901479)+W[44])|0;
  S0=(((E>>>2)|(E<<30))^((E>>>13)|(E<<19))^((E>>>22)|(E<<10)));
  mj=((E&F)^(E&G)^(F&G));
  t2=(S0+mj)|0;
  H=(H+t1)|0;D=(t1+t2)|0;
  xs=W[30];ys=W[43];
  W[45]=(W[29]+((((xs>>>7)|(xs<<25))^((xs>>>18)|(xs<<14))^(xs>>>3)))+W[38]+((((ys>>>17)|(ys<<15))^((ys>>>19)|(ys<<13))^(ys>>>10))))|0;
  S1=(((H>>>6)|(H<<26))^((H>>>11)|(H<<21))^((H>>>25)|(H<<7)));
  ch=((H&A)^((~H)&B));
  t1=(C+S1+ch+(-694614492)+W[45])|0;
  S0=(((D>>>2)|(D<<30))^((D>>>13)|(D<<19))^((D>>>22)|(D<<10)));
  mj=((D&E)^(D&F)^(E&F));
  t2=(S0+mj)|0;
  G=(G+t1)|0;C=(t1+t2)|0;
  xs=W[31];ys=W[44];
  W[46]=(W[30]+((((xs>>>7)|(xs<<25))^((xs>>>18)|(xs<<14))^(xs>>>3)))+W[39]+((((ys>>>17)|(ys<<15))^((ys>>>19)|(ys<<13))^(ys>>>10))))|0;
  S1=(((G>>>6)|(G<<26))^((G>>>11)|(G<<21))^((G>>>25)|(G<<7)));
  ch=((G&H)^((~G)&A));
  t1=(B+S1+ch+(-200395387)+W[46])|0;
  S0=(((C>>>2)|(C<<30))^((C>>>13)|(C<<19))^((C>>>22)|(C<<10)));
  mj=((C&D)^(C&E)^(D&E));
  t2=(S0+mj)|0;
  F=(F+t1)|0;B=(t1+t2)|0;
  xs=W[32];ys=W[45];
  W[47]=(W[31]+((((xs>>>7)|(xs<<25))^((xs>>>18)|(xs<<14))^(xs>>>3)))+W[40]+((((ys>>>17)|(ys<<15))^((ys>>>19)|(ys<<13))^(ys>>>10))))|0;
  S1=(((F>>>6)|(F<<26))^((F>>>11)|(F<<21))^((F>>>25)|(F<<7)));
  ch=((F&G)^((~F)&H));
  t1=(A+S1+ch+275423344+W[47])|0;
  S0=(((B>>>2)|(B<<30))^((B>>>13)|(B<<19))^((B>>>22)|(B<<10)));
  mj=((B&C)^(B&D)^(C&D));
  t2=(S0+mj)|0;
  E=(E+t1)|0;A=(t1+t2)|0;
  xs=W[33];ys=W[46];
  W[48]=(W[32]+((((xs>>>7)|(xs<<25))^((xs>>>18)|(xs<<14))^(xs>>>3)))+W[41]+((((ys>>>17)|(ys<<15))^((ys>>>19)|(ys<<13))^(ys>>>10))))|0;
  S1=(((E>>>6)|(E<<26))^((E>>>11)|(E<<21))^((E>>>25)|(E<<7)));
  ch=((E&F)^((~E)&G));
  t1=(H+S1+ch+430227734+W[48])|0;
  S0=(((A>>>2)|(A<<30))^((A>>>13)|(A<<19))^((A>>>22)|(A<<10)));
  mj=((A&B)^(A&C)^(B&C));
  t2=(S0+mj)|0;
  D=(D+t1)|0;H=(t1+t2)|0;
  xs=W[34];ys=W[47];
  W[49]=(W[33]+((((xs>>>7)|(xs<<25))^((xs>>>18)|(xs<<14))^(xs>>>3)))+W[42]+((((ys>>>17)|(ys<<15))^((ys>>>19)|(ys<<13))^(ys>>>10))))|0;
  S1=(((D>>>6)|(D<<26))^((D>>>11)|(D<<21))^((D>>>25)|(D<<7)));
  ch=((D&E)^((~D)&F));
  t1=(G+S1+ch+506948616+W[49])|0;
  S0=(((H>>>2)|(H<<30))^((H>>>13)|(H<<19))^((H>>>22)|(H<<10)));
  mj=((H&A)^(H&B)^(A&B));
  t2=(S0+mj)|0;
  C=(C+t1)|0;G=(t1+t2)|0;
  xs=W[35];ys=W[48];
  W[50]=(W[34]+((((xs>>>7)|(xs<<25))^((xs>>>18)|(xs<<14))^(xs>>>3)))+W[43]+((((ys>>>17)|(ys<<15))^((ys>>>19)|(ys<<13))^(ys>>>10))))|0;
  S1=(((C>>>6)|(C<<26))^((C>>>11)|(C<<21))^((C>>>25)|(C<<7)));
  ch=((C&D)^((~C)&E));
  t1=(F+S1+ch+659060556+W[50])|0;
  S0=(((G>>>2)|(G<<30))^((G>>>13)|(G<<19))^((G>>>22)|(G<<10)));
  mj=((G&H)^(G&A)^(H&A));
  t2=(S0+mj)|0;
  B=(B+t1)|0;F=(t1+t2)|0;
  xs=W[36];ys=W[49];
  W[51]=(W[35]+((((xs>>>7)|(xs<<25))^((xs>>>18)|(xs<<14))^(xs>>>3)))+W[44]+((((ys>>>17)|(ys<<15))^((ys>>>19)|(ys<<13))^(ys>>>10))))|0;
  S1=(((B>>>6)|(B<<26))^((B>>>11)|(B<<21))^((B>>>25)|(B<<7)));
  ch=((B&C)^((~B)&D));
  t1=(E+S1+ch+883997877+W[51])|0;
  S0=(((F>>>2)|(F<<30))^((F>>>13)|(F<<19))^((F>>>22)|(F<<10)));
  mj=((F&G)^(F&H)^(G&H));
  t2=(S0+mj)|0;
  A=(A+t1)|0;E=(t1+t2)|0;
  xs=W[37];ys=W[50];
  W[52]=(W[36]+((((xs>>>7)|(xs<<25))^((xs>>>18)|(xs<<14))^(xs>>>3)))+W[45]+((((ys>>>17)|(ys<<15))^((ys>>>19)|(ys<<13))^(ys>>>10))))|0;
  S1=(((A>>>6)|(A<<26))^((A>>>11)|(A<<21))^((A>>>25)|(A<<7)));
  ch=((A&B)^((~A)&C));
  t1=(D+S1+ch+958139571+W[52])|0;
  S0=(((E>>>2)|(E<<30))^((E>>>13)|(E<<19))^((E>>>22)|(E<<10)));
  mj=((E&F)^(E&G)^(F&G));
  t2=(S0+mj)|0;
  H=(H+t1)|0;D=(t1+t2)|0;
  xs=W[38];ys=W[51];
  W[53]=(W[37]+((((xs>>>7)|(xs<<25))^((xs>>>18)|(xs<<14))^(xs>>>3)))+W[46]+((((ys>>>17)|(ys<<15))^((ys>>>19)|(ys<<13))^(ys>>>10))))|0;
  S1=(((H>>>6)|(H<<26))^((H>>>11)|(H<<21))^((H>>>25)|(H<<7)));
  ch=((H&A)^((~H)&B));
  t1=(C+S1+ch+1322822218+W[53])|0;
  S0=(((D>>>2)|(D<<30))^((D>>>13)|(D<<19))^((D>>>22)|(D<<10)));
  mj=((D&E)^(D&F)^(E&F));
  t2=(S0+mj)|0;
  G=(G+t1)|0;C=(t1+t2)|0;
  xs=W[39];ys=W[52];
  W[54]=(W[38]+((((xs>>>7)|(xs<<25))^((xs>>>18)|(xs<<14))^(xs>>>3)))+W[47]+((((ys>>>17)|(ys<<15))^((ys>>>19)|(ys<<13))^(ys>>>10))))|0;
  S1=(((G>>>6)|(G<<26))^((G>>>11)|(G<<21))^((G>>>25)|(G<<7)));
  ch=((G&H)^((~G)&A));
  t1=(B+S1+ch+1537002063+W[54])|0;
  S0=(((C>>>2)|(C<<30))^((C>>>13)|(C<<19))^((C>>>22)|(C<<10)));
  mj=((C&D)^(C&E)^(D&E));
  t2=(S0+mj)|0;
  F=(F+t1)|0;B=(t1+t2)|0;
  xs=W[40];ys=W[53];
  W[55]=(W[39]+((((xs>>>7)|(xs<<25))^((xs>>>18)|(xs<<14))^(xs>>>3)))+W[48]+((((ys>>>17)|(ys<<15))^((ys>>>19)|(ys<<13))^(ys>>>10))))|0;
  S1=(((F>>>6)|(F<<26))^((F>>>11)|(F<<21))^((F>>>25)|(F<<7)));
  ch=((F&G)^((~F)&H));
  t1=(A+S1+ch+1747873779+W[55])|0;
  S0=(((B>>>2)|(B<<30))^((B>>>13)|(B<<19))^((B>>>22)|(B<<10)));
  mj=((B&C)^(B&D)^(C&D));
  t2=(S0+mj)|0;
  E=(E+t1)|0;A=(t1+t2)|0;
  xs=W[41];ys=W[54];
  W[56]=(W[40]+((((xs>>>7)|(xs<<25))^((xs>>>18)|(xs<<14))^(xs>>>3)))+W[49]+((((ys>>>17)|(ys<<15))^((ys>>>19)|(ys<<13))^(ys>>>10))))|0;
  S1=(((E>>>6)|(E<<26))^((E>>>11)|(E<<21))^((E>>>25)|(E<<7)));
  ch=((E&F)^((~E)&G));
  t1=(H+S1+ch+1955562222+W[56])|0;
  S0=(((A>>>2)|(A<<30))^((A>>>13)|(A<<19))^((A>>>22)|(A<<10)));
  mj=((A&B)^(A&C)^(B&C));
  t2=(S0+mj)|0;
  D=(D+t1)|0;H=(t1+t2)|0;
  xs=W[42];ys=W[55];
  W[57]=(W[41]+((((xs>>>7)|(xs<<25))^((xs>>>18)|(xs<<14))^(xs>>>3)))+W[50]+((((ys>>>17)|(ys<<15))^((ys>>>19)|(ys<<13))^(ys>>>10))))|0;
  S1=(((D>>>6)|(D<<26))^((D>>>11)|(D<<21))^((D>>>25)|(D<<7)));
  ch=((D&E)^((~D)&F));
  t1=(G+S1+ch+2024104815+W[57])|0;
  S0=(((H>>>2)|(H<<30))^((H>>>13)|(H<<19))^((H>>>22)|(H<<10)));
  mj=((H&A)^(H&B)^(A&B));
  t2=(S0+mj)|0;
  C=(C+t1)|0;G=(t1+t2)|0;
  xs=W[43];ys=W[56];
  W[58]=(W[42]+((((xs>>>7)|(xs<<25))^((xs>>>18)|(xs<<14))^(xs>>>3)))+W[51]+((((ys>>>17)|(ys<<15))^((ys>>>19)|(ys<<13))^(ys>>>10))))|0;
  S1=(((C>>>6)|(C<<26))^((C>>>11)|(C<<21))^((C>>>25)|(C<<7)));
  ch=((C&D)^((~C)&E));
  t1=(F+S1+ch+(-2067236844)+W[58])|0;
  S0=(((G>>>2)|(G<<30))^((G>>>13)|(G<<19))^((G>>>22)|(G<<10)));
  mj=((G&H)^(G&A)^(H&A));
  t2=(S0+mj)|0;
  B=(B+t1)|0;F=(t1+t2)|0;
  xs=W[44];ys=W[57];
  W[59]=(W[43]+((((xs>>>7)|(xs<<25))^((xs>>>18)|(xs<<14))^(xs>>>3)))+W[52]+((((ys>>>17)|(ys<<15))^((ys>>>19)|(ys<<13))^(ys>>>10))))|0;
  S1=(((B>>>6)|(B<<26))^((B>>>11)|(B<<21))^((B>>>25)|(B<<7)));
  ch=((B&C)^((~B)&D));
  t1=(E+S1+ch+(-1933114872)+W[59])|0;
  S0=(((F>>>2)|(F<<30))^((F>>>13)|(F<<19))^((F>>>22)|(F<<10)));
  mj=((F&G)^(F&H)^(G&H));
  t2=(S0+mj)|0;
  A=(A+t1)|0;E=(t1+t2)|0;
  xs=W[45];ys=W[58];
  W[60]=(W[44]+((((xs>>>7)|(xs<<25))^((xs>>>18)|(xs<<14))^(xs>>>3)))+W[53]+((((ys>>>17)|(ys<<15))^((ys>>>19)|(ys<<13))^(ys>>>10))))|0;
  S1=(((A>>>6)|(A<<26))^((A>>>11)|(A<<21))^((A>>>25)|(A<<7)));
  ch=((A&B)^((~A)&C));
  t1=(D+S1+ch+(-1866530822)+W[60])|0;
  S0=(((E>>>2)|(E<<30))^((E>>>13)|(E<<19))^((E>>>22)|(E<<10)));
  mj=((E&F)^(E&G)^(F&G));
  t2=(S0+mj)|0;
  H=(H+t1)|0;D=(t1+t2)|0;
  xs=W[46];ys=W[59];
  W[61]=(W[45]+((((xs>>>7)|(xs<<25))^((xs>>>18)|(xs<<14))^(xs>>>3)))+W[54]+((((ys>>>17)|(ys<<15))^((ys>>>19)|(ys<<13))^(ys>>>10))))|0;
  S1=(((H>>>6)|(H<<26))^((H>>>11)|(H<<21))^((H>>>25)|(H<<7)));
  ch=((H&A)^((~H)&B));
  t1=(C+S1+ch+(-1538233109)+W[61])|0;
  S0=(((D>>>2)|(D<<30))^((D>>>13)|(D<<19))^((D>>>22)|(D<<10)));
  mj=((D&E)^(D&F)^(E&F));
  t2=(S0+mj)|0;
  G=(G+t1)|0;C=(t1+t2)|0;
  xs=W[47];ys=W[60];
  W[62]=(W[46]+((((xs>>>7)|(xs<<25))^((xs>>>18)|(xs<<14))^(xs>>>3)))+W[55]+((((ys>>>17)|(ys<<15))^((ys>>>19)|(ys<<13))^(ys>>>10))))|0;
  S1=(((G>>>6)|(G<<26))^((G>>>11)|(G<<21))^((G>>>25)|(G<<7)));
  ch=((G&H)^((~G)&A));
  t1=(B+S1+ch+(-1090935817)+W[62])|0;
  S0=(((C>>>2)|(C<<30))^((C>>>13)|(C<<19))^((C>>>22)|(C<<10)));
  mj=((C&D)^(C&E)^(D&E));
  t2=(S0+mj)|0;
  F=(F+t1)|0;B=(t1+t2)|0;
  xs=W[48];ys=W[61];
  W[63]=(W[47]+((((xs>>>7)|(xs<<25))^((xs>>>18)|(xs<<14))^(xs>>>3)))+W[56]+((((ys>>>17)|(ys<<15))^((ys>>>19)|(ys<<13))^(ys>>>10))))|0;
  S1=(((F>>>6)|(F<<26))^((F>>>11)|(F<<21))^((F>>>25)|(F<<7)));
  ch=((F&G)^((~F)&H));
  t1=(A+S1+ch+(-965641998)+W[63])|0;
  S0=(((B>>>2)|(B<<30))^((B>>>13)|(B<<19))^((B>>>22)|(B<<10)));
  mj=((B&C)^(B&D)^(C&D));
  t2=(S0+mj)|0;
  E=(E+t1)|0;A=(t1+t2)|0;
  if((((m0+A)|0)>>>0)<thresh) return {nonce:v,cursor:v+1};
 }
 return {nonce:-1,cursor:0x7fffffff};
}

// difficulty 代表 SHA-256 十六進位字串的前緣零數；換算成首字（32-bit）門檻。
function powThreshold(difficulty) { return difficulty >= 8 ? 1 : Math.pow(16, 8 - difficulty); }

// 通用（任意長度）的純 JS SHA-256，用於驗算展開式求解器的結果，以及種子長度不是 90 字元時的退路。
function sha256HexBytes(src) {
  const srcLength = src.length;
  const total = ((srcLength + 9 + 63) >> 6) << 6;
  const data = new Array(total).fill(0);
  for (let i = 0; i < srcLength; i++) data[i] = src[i] & 255;
  data[srcLength] = 0x80;
  const high = Math.floor((srcLength * 8) / 4294967296);
  const low = (srcLength * 8) >>> 0;
  data[total - 8] = (high >>> 24) & 255; data[total - 7] = (high >>> 16) & 255;
  data[total - 6] = (high >>> 8) & 255; data[total - 5] = high & 255;
  data[total - 4] = (low >>> 24) & 255; data[total - 3] = (low >>> 16) & 255;
  data[total - 2] = (low >>> 8) & 255; data[total - 1] = low & 255;
  const h = [1779033703, 3144134277, 1013904242, 2773480762, 1359893119, 2600822924, 528734635, 1541459225];
  const w = new Array(64);
  for (let offset = 0; offset < total; offset += 64) {
    for (let i = 0; i < 16; i++) {
      const j = offset + i * 4;
      w[i] = ((data[j] << 24) | (data[j + 1] << 16) | (data[j + 2] << 8) | data[j + 3]) | 0;
    }
    for (let i = 16; i < 64; i++) {
      const x = w[i - 15]; const y = w[i - 2];
      const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
      const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }
    let a = h[0], b = h[1], c = h[2], d = h[3], e = h[4], f = h[5], g = h[6], k = h[7];
    for (let i = 0; i < 64; i++) {
      const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (k + s1 + ch + K[i] + w[i]) | 0;
      const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (s0 + maj) | 0;
      k = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
    }
    h[0] = (h[0] + a) | 0; h[1] = (h[1] + b) | 0; h[2] = (h[2] + c) | 0; h[3] = (h[3] + d) | 0;
    h[4] = (h[4] + e) | 0; h[5] = (h[5] + f) | 0; h[6] = (h[6] + g) | 0; h[7] = (h[7] + k) | 0;
  }
  let out = '';
  for (let i = 0; i < 8; i++) out += ('00000000' + (h[i] >>> 0).toString(16)).slice(-8);
  return out;
}

function hexToBytes(value, width) {
  const hex = ('0'.repeat(width) + (value >>> 0).toString(16)).slice(-width);
  const bytes = new Array(hex.length);
  for (let i = 0; i < hex.length; i++) bytes[i] = hex.charCodeAt(i);
  return bytes;
}

function seedBytes(seed) {
  const bytes = new Array(seed.length);
  for (let i = 0; i < seed.length; i++) bytes[i] = seed.charCodeAt(i) & 255;
  return bytes;
}

// 種子長度不是 90 字元時（上游改版）走通用路徑：慢，但不受 block 佈局假設影響。
function powSearchGeneric(seed, start, deadline, now, difficulty) {
  const prefix = seedBytes(seed);
  const zeros = '0'.repeat(difficulty);
  for (let v = start; v < 0x7fffffff; v++) {
    if ((v & 255) === 0 && now() >= deadline) return { nonce: -1, cursor: v };
    const hex = sha256HexBytes(prefix.concat(hexToBytes(v, 16)));
    if (hex.slice(0, difficulty) === zeros) return { nonce: v, cursor: v + 1 };
  }
  return { nonce: -1, cursor: 0x7fffffff };
}

// 統一入口：先用 2-block 展開式求解器，再用通用實作驗算；驗不過就退回通用搜尋。
function powAttempt(seed, start, deadline, now, difficulty) {
  if (seed.length !== 90) return powSearchGeneric(seed, start, deadline, now, difficulty);
  const solved = powSolve(seed, start, deadline, now, powThreshold(difficulty));
  if (solved.nonce < 0) return solved;
  const hex = sha256HexBytes(seedBytes(seed).concat(hexToBytes(solved.nonce, 16)));
  if (hex.slice(0, difficulty) === '0'.repeat(difficulty)) return solved;
  return powSearchGeneric(seed, start, deadline, now, difficulty);
}
// 上游 CDNLah 挑戰：先回報通用瀏覽器指紋，再以公開 SHA-256 nonce 工作量證明換取 Cookie。
// 以下指紋欄位是通用瀏覽器描述，不是任何使用者憑據。
function cdnlahFingerprintPayload(params) {
  const get = key => (params ? params.get(key) || '' : '');
  return {
    ua: UA, platform: 'Win32', language: 'zh-CN', languages: ['zh-CN', 'zh', 'en'],
    hardware_concurrency: 8, device_memory: 8, max_touch_points: 5, webdriver: false, plugins_count: 5,
    screen_width: 1920, screen_height: 1080, color_depth: 24, avail_width: 1920, avail_height: 1040,
    device_pixel_ratio: 1, canvas_hash: '-1234567',
    webgl_renderer: 'ANGLE (NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0)',
    webgl_vendor: 'Google Inc. (NVIDIA)', audio_hash: 'a71846d8', fonts_count: 42,
    cookie_enabled: true, local_storage: true, session_storage: true, collect_ms: 120,
    _n: get('n'), _t: parseInt(get('t'), 10) || 0, _s: get('s')
  };
}
const CDNLAH_STATE_KEY = 'cdnlah.pow';
const CDNLAH_STATE_TTL_MS = 15 * 60 * 1000;
// 挑戰流程照抄上游 fp.js / pow.v1.js，分成兩步：
//   1. 先回報通用瀏覽器指紋換 __cdnlah_fp，很多情況下這一步就放行了。
//   2. 仍被擋才做 SHA-256 工作量證明換 _chg_ab（Set-Cookie 帶一年有效期）。
// difficulty=4 期望 65536 次雜湊，裝置上約 26 秒，超過單次呼叫預算；因此把進度寫進
// storage 跨呼叫續算（實測舊 seed 45 秒後仍可驗），使用者再點一次即可接續。
async function cdnlahFingerprint(hg, html, ctx, timeoutMs) {
  try {
    let fpURL = '';
    for (const match of html.matchAll(/src=["']([^"']+)["']/gi)) {
      if (match[1].indexOf('__cdnlah/fp.js') >= 0) { fpURL = match[1]; break; }
    }
    if (!fpURL) return false;
    const params = new URL(fpURL, SITE + '/').searchParams;
    const response = await hg.http.fetch({
      url: SITE + '/__cdnlah/fp', method: 'POST', body: { json: cdnlahFingerprintPayload(params) },
      headers: { 'User-Agent': UA, 'Content-Type': 'application/json', Origin: SITE, Referer: SITE + '/' },
      responseType: 'text', signal: ctx ? ctx.signal : undefined, timeoutMs, retry: 0, credentials: 'include'
    });
    return response.status === 204 || response.status === 200 || !!response.ok;
  } catch { return false; }
}

async function cdnlahPow(hg, html, ctx, timeoutMs) {
  try {
    const configMatch = /id=["']__cdnlah_pow_config["'][^>]*>([^<]*)</i.exec(html);
    if (!configMatch) return false;
    const config = JSON.parse(configMatch[1]);
    let state = null;
    try { state = await hg.storage.get(CDNLAH_STATE_KEY); } catch { state = null; }
    const resumable = state && typeof state === 'object' && state.cfg && text(state.seed)
      && integer(state.counter) > 0 && Date.now() - (integer(state.savedAt) || 0) < CDNLAH_STATE_TTL_MS;
    const plan = resumable ? state : { cfg: config, seed: text(config.seed), counter: 1 };
    const seed = text(plan.seed);
    if (!seed) return false;
    const difficulty = Math.min(integer(plan.cfg.difficulty) || 4, 6);
    const budget = Math.max(6000, Math.min(Number(timeoutMs) || 30000, 30000) - 6000);
    const solved = powAttempt(seed, Math.max(1, integer(plan.counter) || 1), Date.now() + budget, Date.now, difficulty);
    if (!solved || solved.nonce < 0) {
      try {
        await hg.storage.set(CDNLAH_STATE_KEY, {
          cfg: plan.cfg, seed, counter: solved ? solved.cursor : Math.max(1, integer(plan.counter) || 1), savedAt: Date.now()
        });
      } catch { /* 續算紀錄只是加速手段。 */ }
      return false;
    }
    try { await hg.storage.set(CDNLAH_STATE_KEY, { cfg: plan.cfg, seed, counter: 0, savedAt: Date.now() }); } catch { /* 同上。 */ }
    const nonce = solved.nonce.toString(16);
    const form = {
      seed, nonce: '0'.repeat(Math.max(0, 16 - nonce.length)) + nonce,
      redirect: text(plan.cfg.redirect) || '/', challenge_cookie: text(plan.cfg.challenge_cookie)
    };
    form[text(plan.cfg.metadata_field) || 'challenge_metadata'] = text(plan.cfg.metadata_token);
    const verify = await hg.http.fetch({
      url: new URL(text(plan.cfg.verify_path) || '/__cdnlah/pow/verify', SITE + '/').href,
      method: 'POST', body: { form },
      headers: { 'User-Agent': UA, 'Content-Type': 'application/x-www-form-urlencoded', Origin: SITE, Referer: SITE + '/' },
      responseType: 'text', signal: ctx ? ctx.signal : undefined, timeoutMs, retry: 0, credentials: 'include'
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
function isDetailHref(link) {
  const raw = decodeEntities(link);
  if (DETAIL_LINK.test(raw)) return true;
  try {
    const parsed = new URL(raw, SITE + '/');
    const parts = parsed.pathname.split('/').filter(Boolean);
    return parts.length === 1 && numericID(parts[0].replace(/\.html$/i, ''));
  } catch { return false; }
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
  const target = links.find(row => isDetailHref(row.href) && numericID(sourceIDFromURL(row.href)));
  if (!target) return null;
  const seriesID = sourceIDFromURL(target.href);
  let title = cleanTitle(firstText(attr(target.tag, 'title'), attr(target.tag, 'alt'), tagText(target.tag), classText(block, ['vodlist__title', 'module-item-title', 'post-title', 'title'])));
  if (!title) {
    for (const image of block.matchAll(/<img\b[^>]*>/gi)) {
      const alt = attr(image[0], 'alt');
      if (alt) { title = cleanTitle(alt); break; }
    }
  }
  if (!title) return null;
  const detailURL = absoluteURL(target.href, SITE + '/');
  let cover = '';
  for (const image of block.matchAll(/<img\b[^>]*>/gi)) {
    cover = absoluteURL(firstText(attr(image[0], 'data-original'), attr(image[0], 'data-src'), attr(image[0], 'src')), detailURL);
    if (cover) break;
  }
  if (!cover) cover = absoluteURL(firstText(attr(target.tag, 'data-original'), attr(target.tag, 'data-src')), detailURL);
  const remark = classText(block, REMARK_CLASSES);
  const count = episodeNumber(remark, 0);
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
  const source = !blocks.length ? anchors(html).filter(row => isDetailHref(row.href)).map(row => blockAround(html, row.index)) : blocks;
  const items = [], seen = new Set();
  for (const block of source) {
    const item = mapCard(block);
    if (item && !seen.has(item.id)) { seen.add(item.id); items.push(item); }
  }
  return items;
}
function episodeLinks(html, pageURL, seriesID) {
  // 新版詳情頁的分集是 /{id}/{集數}/{線路} 這種路徑，例如 /644371/2/96；
  // 同一集會有多個線路（96/85/94），只留第一個。
  const episodePath = seriesID ? new RegExp('(?:^|/)' + seriesID + '/(\\d{1,6})(?:/\\d+)?/*$') : null;
  const rows = anchors(html);
  const byNumber = new Map();
  for (const row of rows) {
    const pathMatch = episodePath ? episodePath.exec(row.href) : null;
    if (!pathMatch && !PLAY_LINK.test(row.href)) continue;
    const label = cleanTitle(tagText(row.tag));
    if (!pathMatch && label && /APP|下载/i.test(label)) continue;
    const href = absoluteURL(row.href, pageURL);
    if (!href) continue;
    const number = pathMatch ? integer(pathMatch[1]) : episodeNumber(label, byNumber.size + 1);
    if (!(number > 0) || byNumber.has(number)) continue;
    const title = pathMatch ? (label && /^\d+$/.test(label) ? '第' + number + '集' : label || '第' + number + '集') : label;
    byNumber.set(number, { index: 0, number, title: truncate(title, 256), url: href });
  }
  const episodes = [...byNumber.values()].sort((a, b) => a.number - b.number);
  episodes.forEach((episode, at) => { episode.index = at + 1; });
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
    /<source\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/i.exec(body),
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
    const request = () => hg.http.fetch({
      url,
      headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml,*/*', 'Accept-Language': 'zh-CN,zh;q=0.9', Referer: SITE + '/' },
      responseType: 'text', signal: ctx ? ctx.signal : undefined, timeoutMs,
      maxBytes: 8 * 1024 * 1024, retry: 1,
      // CDNLah 的通行證靠 Set-Cookie（__cdnlah_fp / _chg_ab）傳遞；credentials:'omit' 會丟棄
      // 這些 Cookie，導致解完挑戰後重試仍被 496，畫面永遠只有骨架卡。
      credentials: 'include'
    });
    let response = await request();
    const challenged = () => response.status === 496 || /__cdnlah_pow_config|Fingerprint Verification Required/i.test(text(response.data));
    if (challenged()) {
      const blocked = text(response.data);
      const fingerprinted = await cdnlahFingerprint(hg, blocked, ctx, timeoutMs);
      if (fingerprinted) response = await request();
      // 指紋放行是常態；只有仍被擋時才付 PoW 的代價。
      if (challenged() && await cdnlahPow(hg, text(response.data) || blocked, ctx, timeoutMs)) response = await request();
    }
    if (!response.ok) {
      const message = challenged() ? PROFILE.name + '需要完成瀏覽器驗證，請再試一次' : PROFILE.name + '暫時不可用';
      pluginError(hg, 'UPSTREAM_ERROR', message, { retryable: response.status >= 500 || response.status === 496, details: { status: response.status } });
    }
    return text(response.data);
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
      const episodes = episodeLinks(html, url, seriesID);
      if (!episodes.length) { lastError = new Error('未解析到分集列表'); continue; }
      const metaTag = regexExec(/<meta\b[^>]*name\s*=\s*["']description["'][^>]*>/i, html)?.[0];
      const title = cleanTitle(firstText(
        classText(html, ['module-info-heading', 'detail-title', 'video-info-title', 'page-title']),
        regexExec(/<title\b[^>]*>([\s\S]*?)<\/title>/i, html)?.[0]
      ));
      if (!title) { lastError = new Error('未解析到標題'); continue; }
      const description = truncate(firstText(
        classText(html, ['module-info-introduction-content', 'detail-content', 'video-info-content', 'introduction_introEllipsis']),
        metaTag ? attr(metaTag, 'content') : ''
      ), 2000);
      let cover = '';
      const pic = containerBlocks(html, ['module-item-pic', 'detail-pic', 'video-info-pic', 'pic']);
      for (const block of pic.length ? pic : [html]) {
        for (const image of block.matchAll(/<img\b[^>]*>/gi)) {
          cover = absoluteURL(firstText(attr(image[0], 'data-original'), attr(image[0], 'data-src'), attr(image[0], 'src')), url);
          if (cover) break;
        }
        if (cover) break;
      }
      const category = truncate(classText(html, ['module-info-tag-link', 'detail-tag', 'video-info-actor']), 256);
      const item = { id: PROFILE.source + ':' + seriesID, title: truncate(title, 256), type: 'series', description, category: category || '短剧' };
      if (cover) item.cover = { url: cover, headers: { Referer: SITE + '/' } };
      return { item, episodes };
    }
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
        for (const category of PROFILE.categories.slice(0, 3)) {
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
        const body = await fetchText(episode.url, ctx);
        const address = normalizePlaybackURL(playerURL(body));
        if (!/^https?:\/\//i.test(address)) pluginError(hg, 'UPSTREAM_CHANGED', PROFILE.name + ' 未返回播放位址');
        return {
          streams: [{ url: address, format: /\.m3u8(?:[?#]|$)/i.test(address) ? 'hls' : 'progressive', headers: { Referer: episode.url, 'User-Agent': UA } }],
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