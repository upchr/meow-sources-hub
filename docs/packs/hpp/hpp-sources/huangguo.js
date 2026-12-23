export const meta = {
  id: 'huangguo',
  name: '黄果短剧',
  version: '1.1.5',
  protocol: 1,
  description: '黄果短剧：首页与分类按网站的黄果原创、精选推荐、最近上新、热播短剧、专题推荐排列；支持原创子分类与专题作品、搜索、详情和 HLS 播放，保留 AES 封面与分集缩略图。',
  author: 'community',
  kind: 'source',
  mature: true,
  linkDomains: ['huangguoai.com', 'www.huangguoai.com'],
  defaultHeaders: {
    Referer: 'https://huangguoai.com/',
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  },
  timeouts: { read: 15, playback: 20 },
};

const SITE = 'https://huangguoai.com';
const PUBLISHER = 'https://huangguoai.ai';
// 2026-12-01 从官方发布页重新取得并核验的内容线路；发布页不可达时仍能启动。
// 仅作引导，失效后重新发现；使用前须通过五分区页面和作品 API 双重校验。
const BOOTSTRAP_ROUTES = ['https://2837a.qxeylvrkf.cc', 'https://19b9.qdzsjtzsb.cc'];
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

// 站点 /static/web/js/plugins/crypto-image-protocol.js 下发的图床协议：
// AES-128-CBC + PKCS7 填充，key/iv 为 16 字节 ASCII，接口要的是 Base64（宿主自行解码）。
// 注意：padding 必须写 pkcs7。写 none 会把填充字节留在 JPEG 尾部（如 0f0f0f0f），
// 宿主可能因此判定图片不完整而不渲染。
const IMAGE_KEY_ASCII = 'f5d965df75336270';
const IMAGE_IV_ASCII = '97b60394abc2fbe1';
// 图床换过域名，按前缀识别比硬编码域名稳；已知历史域名一并列出。
const IMAGE_HOSTS = ['pic.qnlycc.cn', 'pic.drleao.cn', 'pic.eanfog.cn', 'pic.zdmhyg.cn', 'pic.tuafjz.cn'];

const SORTS = [
  { id: 'latest', label: '最近更新' },
  { id: 'hot', label: '当前热播' },
  { id: 'random', label: '精选推荐' },
];

const RANKS = [
  { id: 'rank:hot', label: '热播榜' },
  { id: 'rank:recommend', label: '推荐榜' },
  { id: 'rank:potential', label: '飙升榜' },
];

const HOME_SECTIONS = [
  { id: 'original', label: '黄果原创' },
  { id: 'featured', label: '精选推荐' },
  { id: 'latest', label: '最近上新' },
  { id: 'rank:hot', label: '热播短剧' },
  { id: 'topics', label: '专题推荐' },
];

function cardCount(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+$/.test(value.trim()))) return 0;
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

function countBadge(prefix, n) {
  if (!n) return '';
  const full = prefix + ' ' + n + ' 集';
  const compact = prefix + n + '集';
  return full.length <= 8 ? full : compact.length <= 8 ? compact : '';
}

function clockBadge(seconds) {
  if (!Number.isSafeInteger(seconds) || seconds <= 0) return '';
  const h = Math.floor(seconds / 3600);
  if (h > 99) return seconds <= 9999999 ? seconds + '秒' : '';
  const mm = String(Math.floor(seconds / 60) % 60).padStart(2, '0');
  return (h ? h + ':' : '') + mm + ':' + String(seconds % 60).padStart(2, '0');
}

function setCardBadge(item, label) {
  if (!label) return;
  if (item.badge && item.badge !== label && !(item.tags || []).includes(item.badge)) {
    item.tags = [item.badge].concat(item.tags || []).slice(0, 20);
  }
  item.badge = label;
}

export default function (hg) {
  let imageCrypto = null;
  // 只缓存完成后的值；每次调用独立使用自己的 ctx.signal，绝不共享在途 Promise。
  let routeCache = null;
  let discovered = null;
  let knownOfficial = [];
  let officialRoutesRestored = false;

  function selectedOrigin() {
    const cur = hg.endpoint && hg.endpoint.current;
    if (!cur || !cur.url) return BOOTSTRAP_ROUTES[0];
    const o = cleanOrigin(cur.url);
    if (!o) fail('INVALID_ARGUMENT', '站点线路必须是 HTTPS origin');
    return o;
  }

  function origin() {
    const selected = selectedOrigin();
    return routeCache && routeCache.selected === selected ? routeCache.url : selected;
  }

  function headers(base) {
    const o = base || origin();
    return {
      Accept: 'application/json, text/plain, */*',
      'User-Agent': UA,
      Referer: o + '/',
      Origin: o,
    };
  }

  function fail(code, message, extra) {
    throw new hg.PluginError(code, message, extra);
  }

  function num(value) {
    const n = Number(value);
    return Number.isFinite(n) ? n : undefined;
  }

  function toMs(value) {
    if (value == null || value === '') return undefined;
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value > 1e12 ? Math.round(value) : Math.round(value * 1000);
    }
    const ms = Date.parse(String(value).trim().replace(' ', 'T'));
    return Number.isFinite(ms) ? ms : undefined;
  }

  function pageOf(cursor) {
    const n = parseInt(cursor || '1', 10);
    return Number.isFinite(n) && n > 0 ? n : 1;
  }

  function sizeOf(limit) {
    const n = parseInt(limit, 10);
    if (!Number.isFinite(n) || n <= 0) return 20;
    return Math.min(n, 50);
  }

  function nextOf(pagination, page) {
    if (!pagination || typeof pagination !== 'object') return null;
    const pages = num(pagination.pages);
    if (pages != null && pages > 0) return page < pages ? String(page + 1) : null;
    const total = num(pagination.total);
    const size = num(pagination.size) || 20;
    if (total != null) return page * size < total ? String(page + 1) : null;
    return null;
  }

  // ---- 网络 ----------------------------------------------------------------

  function cleanOrigin(value) {
    try {
      const u = new URL(String(value || ''));
      if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash || u.pathname !== '/') return '';
      return u.origin;
    } catch (err) { return ''; }
  }

  function checkCancelled(ctx) {
    if (ctx && ctx.signal && ctx.signal.aborted) fail('CANCELLED', '请求已取消');
  }

  function recoverable(err, ctx) {
    checkCancelled(ctx);
    return err && ['NETWORK', 'TIMEOUT', 'UPSTREAM_ERROR', 'UPSTREAM_CHANGED'].indexOf(err.code) >= 0;
  }

  function mergeOfficialRoutes(urls) {
    const merged = [];
    for (const value of urls.concat(knownOfficial)) {
      const url = cleanOrigin(value);
      if (url && url !== PUBLISHER && merged.indexOf(url) < 0) merged.push(url);
      if (merged.length >= 24) break;
    }
    knownOfficial = merged;
  }

  async function restoreOfficialRoutes(ctx) {
    checkCancelled(ctx);
    if (officialRoutesRestored) return;
    let saved;
    try { saved = await hg.storage.get('official-routes:v1'); }
    catch (err) { checkCancelled(ctx); return; }
    checkCancelled(ctx);
    if (saved && saved.version === 1 && Array.isArray(saved.urls)) mergeOfficialRoutes(saved.urls.slice(0, 24));
    officialRoutesRestored = true;
  }

  function officialOrigin(url) {
    return url === SITE || url === 'https://www.huangguoai.com' || BOOTSTRAP_ROUTES.indexOf(url) >= 0 || knownOfficial.indexOf(url) >= 0 ||
      !!(discovered && discovered.urls.indexOf(url) >= 0);
  }

  async function requestAt(base, path, opts, ctx) {
    checkCancelled(ctx);
    const o = opts || {};
    const req = {
      url: base + path,
      method: o.method || 'GET',
      headers: Object.assign({}, headers(base), o.responseType === 'text' ? { Accept: 'text/html' } : {}),
      responseType: o.responseType || 'json',
      credentials: 'omit',
      timeoutMs: o.timeoutMs || 8000,
      retry: 0,
      signal: ctx && ctx.signal,
    };
    if (o.query) req.query = o.query;
    if (o.body !== undefined) req.body = { json: o.body };
    const res = await hg.http.fetch(req);
    checkCancelled(ctx);
    if (res.status === 429 || res.status === 503) fail('RATE_LIMITED', '站点繁忙，请稍后重试');
    if (res.status === 404) fail('NOT_FOUND', '内容不存在');
    if (!res.ok) fail('UPSTREAM_ERROR', '站点暂时不可用（HTTP ' + res.status + '）');
    // 不把跳到发布页或其他站点的 HTTP 200 当成同一内容站。
    if (!res.url || new URL(res.url).origin !== base) fail('UPSTREAM_CHANGED', '站点线路发生跨站跳转');
    if (req.responseType === 'json') {
      if (!res.data || typeof res.data !== 'object' || typeof res.data.status !== 'number') {
        fail('UPSTREAM_CHANGED', '站点返回结构已变化');
      }
      return res.data;
    }
    const doc = hg.html.parse(res.data);
    if (!doc.first('.hg-card-grid') && !doc.first('section.hg-section')) fail('UPSTREAM_CHANGED', '不是黄果内容页面');
    return doc;
  }

  async function discoverRoutes(ctx, refresh) {
    checkCancelled(ctx);
    await restoreOfficialRoutes(ctx);
    if (!refresh && discovered && discovered.until > Date.now()) return discovered.urls.slice();
    try {
      const res = await hg.http.fetch({
        url: PUBLISHER + '/', headers: { 'User-Agent': UA, Accept: 'text/html' },
        responseType: 'text', credentials: 'omit', timeoutMs: 2500, retry: 0, signal: ctx && ctx.signal,
      });
      checkCancelled(ctx);
      if (!res.ok || !res.url || new URL(res.url).origin !== PUBLISHER) fail('UPSTREAM_CHANGED', '官方发布页不可用');
      const doc = hg.html.parse(res.data);
      if (doc.first('.hg-drama-card') || !/黄果/.test(nodeText(doc, 'title'))) fail('UPSTREAM_CHANGED', '官方发布页结构已变化');
      const nodes = doc.select('[data-go-home-route][data-url]');
      const urls = [];
      for (let i = 0; i < nodes.length && urls.length < 6; i++) {
        const url = cleanOrigin(nodes[i].attr('data-url'));
        if (url && url !== PUBLISHER && urls.indexOf(url) < 0) urls.push(url);
      }
      if (!urls.length) fail('UPSTREAM_CHANGED', '官方发布页没有内容线路');
      discovered = { urls: urls, until: Date.now() + 30 * 60 * 1000 };
      // 只持久保存官方发布页确认过的 origin，线路切换重建上下文后仍可回退。
      mergeOfficialRoutes(urls);
      try { await hg.storage.set('official-routes:v1', { version: 1, urls: knownOfficial.slice() }); }
      catch (err) { checkCancelled(ctx); }
      checkCancelled(ctx);
      return urls.slice();
    } catch (err) {
      if (!recoverable(err, ctx) && (!err || err.code !== 'NOT_FOUND')) throw err;
      return discovered ? discovered.urls.slice() : [];
    }
  }

  async function verifyRoute(base, ctx) {
    const doc = await requestAt(base, '/', { responseType: 'text', timeoutMs: 2500 }, ctx);
    const titles = doc.select('section.hg-section h2').map(function (node) { return node.text().trim(); });
    if (!doc.first('.hg-drama-card') || HOME_SECTIONS.some(function (s) { return titles.indexOf(s.label) < 0; })) {
      fail('UPSTREAM_CHANGED', '线路缺少黄果五分区内容');
    }
    const body = await requestAt(base, '/api/home/latest', { query: { page: 1, size: 1 }, timeoutMs: 2500 }, ctx);
    const rows = body.data && body.data.items;
    if (body.status !== 1 || !Array.isArray(rows) || !rows.length || !rows.every(function (row) {
      return row && /^\d+$/.test(String(row.id)) && typeof row.title === 'string' && row.title.trim();
    })) fail('UPSTREAM_CHANGED', '线路作品 API 校验失败');
    // 公共列表的 cover 可能是 /upload 路径，图床 origin 以通过校验的页面配置为准。
    const scripts = doc.select('script');
    for (let i = 0; i < scripts.length; i++) {
      const match = scripts[i].text().match(/window\.__cloudfrontCompat\s*=\s*\{[^<]*?"imageOrigin"\s*:\s*"(https:\/\/[^"\s]+)"/);
      const imageBase = match && cleanOrigin(match[1]);
      if (imageBase && imageHost(new URL(imageBase).hostname)) return imageBase;
    }
    return '';
  }

  async function routeOrigin(ctx, skip) {
    checkCancelled(ctx);
    await restoreOfficialRoutes(ctx);
    const selected = selectedOrigin();
    if (!skip && routeCache && routeCache.selected === selected && routeCache.until > Date.now()) return routeCache.url;
    // 用户自定义的非官方 endpoint 只使用其自身，不暗中改用另一个站点。
    if (!officialOrigin(selected)) {
      if (skip) fail('NETWORK', '自定义站点线路不可用');
      const imageBase = await verifyRoute(selected, ctx);
      routeCache = { selected: selected, url: selected, imageBase: imageBase, until: Date.now() + 5 * 60 * 1000 };
      return selected;
    }
    const tried = {};
    if (skip) tried[skip] = true;
    let candidates = [selected].concat(discovered ? discovered.urls : [], knownOfficial, BOOTSTRAP_ROUTES, [SITE]);
    let lastError;
    for (let pass = 0; pass < 2; pass++) {
      for (let i = 0; i < candidates.length; i++) {
        const base = candidates[i];
        if (tried[base]) continue;
        tried[base] = true;
        try {
          const imageBase = await verifyRoute(base, ctx);
          checkCancelled(ctx);
          routeCache = { selected: selected, url: base, imageBase: imageBase, until: Date.now() + 5 * 60 * 1000 };
          return base;
        } catch (err) {
          if (!recoverable(err, ctx) && (!err || err.code !== 'NOT_FOUND')) throw err;
          lastError = err;
        }
      }
      if (pass === 0) candidates = await discoverRoutes(ctx, true);
    }
    throw lastError || new hg.PluginError('NETWORK', '没有通过校验的黄果官方内容线路');
  }

  async function routed(path, opts, ctx) {
    const base = await routeOrigin(ctx);
    try { return await requestAt(base, path, opts, ctx); }
    catch (err) {
      if (!recoverable(err, ctx) || !officialOrigin(selectedOrigin())) throw err;
      if (routeCache && routeCache.url === base) routeCache = null;
      const fallback = await routeOrigin(ctx, base);
      return requestAt(fallback, path, opts, ctx);
    }
  }

  async function api(path, opts) {
    const o = opts || {};
    const body = await routed(path, o, o.ctx);
    const label = o.label || '站点';
    if (body.status !== 1) {
      const msg = typeof body.msg === 'string' ? body.msg : '';
      if (msg.indexOf('不存在') >= 0) fail('NOT_FOUND', msg || '内容不存在');
      if (msg.indexOf('播放参数') >= 0) fail('INVALID_ARGUMENT', msg);
      fail('UPSTREAM_ERROR', msg || label + '返回失败');
    }
    const data = body.data;
    return data === undefined ? null : data;
  }

  // ---- 图片与封面 ----------------------------------------------------------

  function imageHost(host) {
    const h = String(host || '').toLowerCase();
    if (h.indexOf('pic.') === 0) return true;
    for (let i = 0; i < IMAGE_HOSTS.length; i++) if (IMAGE_HOSTS[i] === h) return true;
    return false;
  }

  function imageCryptoParams() {
    if (!imageCrypto) {
      imageCrypto = {
        key: hg.codec.base64Encode(IMAGE_KEY_ASCII),
        iv: hg.codec.base64Encode(IMAGE_IV_ASCII),
      };
    }
    return imageCrypto;
  }

  function coverRef(url) {
    if (typeof url !== 'string' || !url) return undefined;
    let host = '';
    try {
      const imageBase = url.indexOf('/upload') === 0 && routeCache && routeCache.imageBase;
      const parsed = new URL(url, imageBase || origin());
      url = parsed.href;
      host = parsed.hostname;
    } catch (err) {
      return url;
    }
    if (!imageHost(host)) return { url: url, headers: headers() };
    const c = imageCryptoParams();
    return { url, headers: headers(), transform: { type: 'aes-cbc', key: c.key, iv: c.iv, padding: 'pkcs7' } };
  }

  // ---- 数据映射 ------------------------------------------------------------

  function tagsOf(raw) {
    if (!Array.isArray(raw)) return undefined;
    const out = [];
    for (let i = 0; i < raw.length && out.length < 20; i++) {
      const t = raw[i];
      const name = typeof t === 'string' ? t : t && (t.name || t.title);
      if (!name) continue;
      out.push(String(name).slice(0, 30));
    }
    return out.length ? out : undefined;
  }

  function authorOf(raw) {
    if (!raw || typeof raw !== 'object' || !raw.name) return undefined;
    const id = raw.id != null ? String(raw.id) : String(raw.name);
    const a = { id, name: String(raw.name) };
    const avatar = coverRef(raw.avatar);
    if (avatar) a.avatar = avatar;
    const followers = num(raw.followers);
    if (followers != null) a.followers = followers;
    return a;
  }

  function mediaItem(raw) {
    if (!raw || typeof raw !== 'object') return null;
    // 列表用 id，榜单条目用 video_id 指代同一部作品。
    const rawId = raw.id != null ? raw.id : raw.video_id;
    const id = rawId != null ? String(rawId) : '';
    const title = String(raw.title || '').trim();
    if (!id || !title) return null;

    const item = { id, title, type: 'short', entryEpisodeId: '1' };

    const cover = coverRef(raw.cover);
    if (cover) item.cover = cover;
    if (raw.description) item.description = String(raw.description);

    const tags = tagsOf(raw.tags);
    if (tags) item.tags = tags;

    const score = num(raw.score);
    if (score != null && score > 0) item.score = score;

    const created = toMs(raw.created_at);
    if (created != null) {
      item.publishedAt = created;
      item.year = new Date(created).getFullYear();
    }

    if (raw.is_finished === true) item.status = 'finished';
    else if (raw.is_finished === false) item.status = 'ongoing';

    const episodeCount = cardCount(raw.episode_count);
    if (episodeCount != null && episodeCount > 0) item.episodeCount = episodeCount;
    const totalEpisodes = cardCount(raw.total_episodes);
    if (totalEpisodes && totalEpisodes >= episodeCount) item.totalEpisodes = totalEpisodes;

    const duration = num(raw.duration);
    if (duration != null && duration > 0) item.durationSec = duration;

    const stats = {};
    const plays = num(raw.hot);
    if (plays != null) {
      stats.plays = plays;
      stats.hot = plays;
    }
    const likes = num(raw.like_count);
    if (likes != null) stats.likes = likes;
    const favorites = num(raw.collect_count);
    if (favorites != null) stats.favorites = favorites;
    const comments = num(raw.comment_count);
    if (comments != null) stats.comments = comments;

    // 榜单条目把计数放在 metrics 里。
    const metrics = raw.metrics && typeof raw.metrics === 'object' ? raw.metrics : null;
    if (metrics) {
      const mPlay = num(metrics.play);
      if (mPlay != null) {
        stats.plays = mPlay;
        if (stats.hot == null) stats.hot = mPlay;
      }
      const mLike = num(metrics.like);
      if (mLike != null) stats.likes = mLike;
      const mCollect = num(metrics.collect);
      if (mCollect != null) stats.favorites = mCollect;
      const mComment = num(metrics.comment);
      if (mComment != null) stats.comments = mComment;
    }

    if (Object.keys(stats).length) item.stats = stats;

    const author = authorOf(raw.author);
    if (author) item.author = author;

    if (raw.is_original === 1 || raw.is_original === true) item.badge = '原创';
    else if (raw.is_hot === 1 || raw.is_hot === true) item.badge = '热播';
    else if (num(raw.rank) != null && num(raw.rank) > 0) item.badge = '#' + num(raw.rank);

    const total = item.totalEpisodes || (item.status === 'finished' ? episodeCount : 0);
    if (total > 1) setCardBadge(item, countBadge('共', total));
    else if (total === 1) setCardBadge(item, clockBadge(item.durationSec));
    else if (episodeCount) setCardBadge(item, countBadge('更至', episodeCount));

    return item;
  }

  function mapItems(data) {
    let rows = [];
    if (Array.isArray(data)) rows = data;
    else if (data && Array.isArray(data.items)) rows = data.items;
    else if (data && Array.isArray(data.list)) rows = data.list;
    const out = [];
    const seen = {};
    for (let i = 0; i < rows.length && out.length < 100; i++) {
      const item = mediaItem(rows[i]);
      if (!item || seen[item.id]) continue;
      seen[item.id] = true;
      out.push(item);
    }
    return out;
  }

  function pageResult(data, page) {
    return { items: mapItems(data), next: nextOf(data && (data.pagination || data), page) };
  }

  // 分集缩略图：站点的 episodes[] 只有 duration/ep_num/status/title，没有每集图。
  // 用作品封面兜底，避免分集列表出现空白格。
  function episodesOf(detail, coverRef) {
    const rows = detail && Array.isArray(detail.episodes) ? detail.episodes : [];
    const list = [];
    for (let i = 0; i < rows.length; i++) {
      const ep = rows[i];
      if (!ep || typeof ep !== 'object') continue;
      const no = num(ep.ep_num);
      if (no == null || no <= 0) continue;
      const e = { id: String(no), index: 0, episodeNumber: no, label: String(no) };
      if (ep.title) e.title = String(ep.title);
      if (coverRef) e.thumbnail = coverRef;
      const dur = num(ep.duration);
      if (dur != null && dur > 0) e.durationSec = dur;
      if (ep.status === 0) {
        e.locked = true;
        e.lockReason = '暂不可播';
      }
      list.push(e);
    }
    list.sort(function (a, b) { return a.episodeNumber - b.episodeNumber; });
    for (let i = 0; i < list.length; i++) list[i].index = i + 1;

    if (list.length) return list;

    const count = num(detail && detail.episode_count) || 1;
    const fallback = [];
    for (let n = 1; n <= count && n <= 5000; n++) {
      const fb = { id: String(n), index: n, episodeNumber: n, label: String(n) };
      if (coverRef) fb.thumbnail = coverRef;
      fallback.push(fb);
    }
    return fallback;
  }

  // ---- 网站分区 ------------------------------------------------------------

  // 首页以网页实际区块为准：旧 categories/video 和 /api/home 与当前页面不一致。
  async function documentAt(route, ctx) {
    return routed(route, { responseType: 'text' }, ctx);
  }

  function nodeText(root, selector) {
    const node = root.first(selector);
    return node ? node.text().trim() : '';
  }

  function cardItems(root) {
    const cards = root.select('.hg-drama-card');
    const items = [];
    const seen = {};
    for (let i = 0; i < cards.length; i++) {
      const card = cards[i];
      const link = card.first('a[href*="/video/"]');
      const href = card.attr('href') || (link && link.attr('href')) || '';
      const match = href.match(/\/video\/(\d+)/);
      if (!match || seen[match[1]]) continue;
      const image = card.first('.hg-drama-card__cover img');
      const raw = {
        id: match[1],
        title: nodeText(card, '.hg-drama-card__title') || (image && image.attr('alt')) || '',
        tags: card.select('.hg-tag').map(function (tag) { return tag.text().trim(); }),
      };
      const imageUrl = image && (image.attr('data-src') || image.attr('src'));
      if (imageUrl && imageUrl.indexOf('cover-placeholder') < 0) raw.cover = new URL(imageUrl, origin()).href;
      const score = parseFloat(nodeText(card, '.hg-drama-card__score'));
      if (Number.isFinite(score)) raw.score = score;
      const episode = nodeText(card, '.hg-drama-card__episode');
      const count = /^(全|共|更新至|更至)\s*([1-9]\d{0,4})\s*集$/.exec(episode);
      if (count) {
        if (count[1] !== '共') raw.episode_count = Number(count[2]);
        if (count[1] === '全' || count[1] === '共') raw.total_episodes = Number(count[2]);
        if (count[1] !== '共') raw.is_finished = count[1] === '全';
      }
      const badges = nodeText(card, '.hg-drama-card__badges');
      if (badges.indexOf('原创') >= 0) raw.is_original = 1;
      if (badges.indexOf('热播') >= 0) raw.is_hot = 1;
      const item = mediaItem(raw);
      if (!item) continue;
      seen[item.id] = true;
      items.push(item);
    }
    return items;
  }

  function recommendedTopics(root) {
    const out = [];
    const cards = root.select('.hg-topic-card');
    for (let i = 0; i < cards.length; i++) {
      const match = String(cards[i].attr('href') || '').match(/\/topics\/([^/?#]+)\/?/);
      const label = nodeText(cards[i], 'h3');
      if (match && label) out.push({ slug: decodeURIComponent(match[1]), label: label });
    }
    return out;
  }

  async function topicList(ctx) {
    const out = [];
    const seen = {};
    let page = 1;
    while (true) {
      const data = await api('/api/topics', { query: { page: page, size: 50 }, ctx: ctx, label: '专题' });
      if (!data || !Array.isArray(data.items)) fail('UPSTREAM_CHANGED', '专题列表结构已变化');
      for (let i = 0; i < data.items.length; i++) {
        const topic = data.items[i];
        if (!topic || !topic.slug || !topic.title || seen[topic.slug]) continue;
        seen[topic.slug] = true;
        out.push({ slug: String(topic.slug), label: String(topic.title) });
      }
      const next = nextOf(data.pagination, page);
      if (!next) return out;
      page = pageOf(next);
    }
  }

  async function listTopic(slug, page, size, ctx) {
    const data = await api('/api/topics/' + encodeURIComponent(slug), {
      query: { page: page, size: size }, ctx: ctx, label: '专题作品',
    });
    if (!data || !data.videos || !Array.isArray(data.videos.items)) fail('UPSTREAM_CHANGED', '专题作品结构已变化');
    const result = pageResult(data.videos, page);
    const label = data.topic && data.topic.title;
    if (label) {
      for (let i = 0; i < result.items.length; i++) {
        const item = result.items[i];
        item.tags = [String(label)].concat(item.tags || []).slice(0, 20);
      }
    }
    return result;
  }

  async function listTopics(params, ctx) {
    let state;
    if (params && params.cursor) {
      try { state = JSON.parse(params.cursor); } catch (err) { fail('INVALID_ARGUMENT', '专题游标无效'); }
      if (!state || !Array.isArray(state.slugs) || !Number.isInteger(state.at) || state.at < 0 ||
          state.at >= state.slugs.length || !Number.isInteger(state.page) || state.page < 1 ||
          state.slugs.some(function (slug) { return typeof slug !== 'string' || !slug || slug.length > 200; })) {
        fail('INVALID_ARGUMENT', '专题游标无效');
      }
    } else {
      const topics = await topicList(ctx);
      state = { slugs: topics.map(function (topic) { return topic.slug; }), at: 0, page: 1 };
    }
    if (!state.slugs.length) return { items: [], next: null };
    const result = await listTopic(state.slugs[state.at], state.page, sizeOf(params && params.limit), ctx);
    if (result.next) state.page = pageOf(result.next);
    else { state.at++; state.page = 1; }
    result.next = state.at < state.slugs.length ? JSON.stringify(state) : null;
    return result;
  }

  async function listWebPage(route, page, ctx) {
    const doc = await documentAt(page > 1 ? route.replace(/\/$/, '') + '/' + page + '/' : route, ctx);
    const grid = doc.first('.hg-card-grid');
    if (!grid) fail('UPSTREAM_CHANGED', '作品列表结构已变化');
    const next = doc.first('.hg-pager a[title="下一页"]');
    // 使用网页本身的页大小；不截断原生页，避免跳页漏作品。
    return { items: cardItems(grid), next: next ? String(page + 1) : null };
  }

  function sortQuery(query, sort) {
    if (sort === 'hot') query.sort = 'hot_window';
    else if (sort === 'random') query.sort = 'random';
    else if (sort === 'original') {
      query.sort = 'hot_window';
      query.is_original = 1;
    }
    return query;
  }

  async function listVideos(query, ctx, label) {
    return api('/api/videos', { query: query, ctx: ctx, label: label || '列表' });
  }

  async function listSection(id, params, ctx) {
    const page = pageOf(params && params.cursor);
    const size = sizeOf(params && params.limit);
    if (id === 'original' || id === 'original:all') return listWebPage('/original/', page, ctx);
    if (id === 'original:manju') return listWebPage('/original/manju/', page, ctx);
    if (id === 'original:duanju') return listWebPage('/original/duanju/', page, ctx);
    if (id === 'featured') return listWebPage('/recommend', page, ctx);
    if (id === 'latest') {
      const data = await api('/api/home/latest', { query: { page: page, size: size }, ctx: ctx, label: '最近上新' });
      return pageResult(data, page);
    }
    if (id === 'topics') return listTopics(params, ctx);
    if (id.indexOf('topic:') === 0) return listTopic(id.slice(6), page, size, ctx);
    if (id === 'ranks' || id.indexOf('rank:') === 0) {
      const type = id === 'ranks' ? 'hot' : id.slice(5);
      const data = await api('/api/ranks/' + encodeURIComponent(type), { ctx: ctx, label: '榜单' });
      return { items: mapItems(data), next: null };
    }
    // 兼容旧版已打开的分类，不再把旧 API 分类当作当前首页分区。
    const legacy = id.indexOf('cate:') === 0 ? id.slice(5) : id;
    if (legacy === 'all' || /^\d+$/.test(legacy)) {
      const query = sortQuery({ page: page, size: size }, params && params.sort);
      if (legacy !== 'all') query.cate_id = legacy;
      return pageResult(await listVideos(query, ctx, '分类'), page);
    }
    fail('INVALID_ARGUMENT', '未知分区');
  }

  // ---- 插件对象 ------------------------------------------------------------

  return {
    endpoints: {
      async list(params, ctx) {
        const urls = await discoverRoutes(ctx, !!(params && params.refresh));
        const routes = urls.concat(BOOTSTRAP_ROUTES, [SITE]).filter(function (url, i, all) { return all.indexOf(url) === i; });
        const selected = hg.endpoint && hg.endpoint.current;
        const custom = selected && cleanOrigin(selected.url);
        if (custom && routes.indexOf(custom) < 0) routes.push(custom);
        return routes.map(function (url) {
          return { id: url === SITE ? 'main' : 'route:' + new URL(url).hostname,
            label: url === SITE ? '原主站（不可用时自动回退）' : '内容线路 · ' + new URL(url).hostname, url: url };
        });
      },
    },

    home: {
      async getSections(params, ctx) {
        const doc = await documentAt('/', ctx);
        const blocks = doc.select('section.hg-section');
        const byTitle = {};
        for (let i = 0; i < blocks.length; i++) byTitle[nodeText(blocks[i], 'h2')] = blocks[i];
        const sections = [];
        for (let i = 0; i < HOME_SECTIONS.length; i++) {
          const config = HOME_SECTIONS[i];
          const block = byTitle[config.label];
          if (!block) fail('UPSTREAM_CHANGED', '首页分区已变化：' + config.label);
          let items;
          if (config.id === 'topics') {
            // HPP 首页卡片只接受作品：从首页实际推荐的专题取作品，专题名保留在 tags。
            const topics = recommendedTopics(block);
            if (!topics.length) fail('UPSTREAM_CHANGED', '首页推荐专题结构已变化');
            const pages = await Promise.all(topics.map(function (topic) { return listTopic(topic.slug, 1, 4, ctx); }));
            items = [];
            const seen = {};
            for (let t = 0; t < pages.length; t++) {
              for (let j = 0; j < pages[t].items.length; j++) {
                const item = pages[t].items[j];
                if (!seen[item.id]) { seen[item.id] = true; items.push(item); }
              }
            }
          } else items = cardItems(block);
          sections.push({
            id: config.id, title: config.label,
            layout: config.id === 'latest' ? 'grid' : 'row',
            imageAspect: 'portrait', items: items, more: true,
          });
        }
        return { items: sections, next: null };
      },

      async listSection(params, ctx) {
        return listSection(String((params && params.sectionId) || ''), params, ctx);
      },
    },

    feed: {
      async list(params, ctx) {
        const page = pageOf(params && params.cursor);
        const size = sizeOf(params && params.limit);
        const data = await listVideos({ page: page, size: size }, ctx, '推荐');
        return pageResult(data, page);
      },
    },

    catalog: {
      async getCategories(params, ctx) {
        const topics = await topicList(ctx);
        return [
          { id: 'original', label: '黄果原创', children: [
            { id: 'original:all', label: '全部原创' },
            { id: 'original:manju', label: '原创漫剧' },
            { id: 'original:duanju', label: '原创短剧' },
          ] },
          { id: 'featured', label: '精选推荐' },
          { id: 'latest', label: '最近上新' },
          { id: 'ranks', label: '热播短剧', children: RANKS },
          { id: 'topics', label: '专题推荐', children: topics.map(function (topic) {
            return { id: 'topic:' + topic.slug, label: topic.label };
          }) },
        ];
      },

      getFilters(params) {
        const id = String((params && params.categoryId) || 'original');
        if (id === 'all' || /^\d+$/.test(id)) return { sorts: SORTS };
        return {};
      },

      async list(params, ctx) {
        return listSection(String((params && params.categoryId) || 'original'), params, ctx);
      },
    },

    search: {
      async search(params, ctx) {
        const q = String((params && params.query) || '').trim();
        if (!q) return { items: [], next: null };
        const page = pageOf(params && params.cursor);
        const size = sizeOf(params && params.limit);
        const data = await api('/api/search', { query: { q: q, page: page, size: size }, ctx: ctx, label: '搜索' });
        return pageResult(data, page);
      },

      async trending(params, ctx) {
        try {
          const data = await api('/api/search/hot', { ctx: ctx, label: '热搜' });
          const rows = data && Array.isArray(data.items) ? data.items : [];
          const words = [];
          for (let i = 0; i < rows.length; i++) {
            const word = typeof rows[i] === 'string' ? rows[i] : rows[i] && rows[i].word;
            if (word) words.push(String(word));
          }
          return words;
        } catch (err) {
          if (err && err.code === 'CANCELLED') throw err;
          return [];
        }
      },
    },

    media: {
      async getDetail(params, ctx) {
        const id = String((params && params.id) || '').trim();
        if (!id) fail('INVALID_ARGUMENT', '缺少作品 ID');

        const data = await api('/api/videos/' + encodeURIComponent(id), { ctx: ctx, label: '详情' });
        if (!data || typeof data !== 'object') fail('UPSTREAM_CHANGED', '详情结构已变化');

        const item = mediaItem(Object.assign({}, data, { id: data.id != null ? data.id : id }));
        if (!item) fail('UPSTREAM_CHANGED', '详情结构已变化');

        const counts = data.counts;
        if (counts && typeof counts === 'object') {
          item.stats = item.stats || {};
          const hot = num(counts.hot);
          if (hot != null) {
            item.stats.hot = hot;
            item.stats.plays = hot;
          }
          const like = num(counts.like);
          if (like != null) item.stats.likes = like;
          const collect = num(counts.collect);
          if (collect != null) item.stats.favorites = collect;
          const comment = num(counts.comment);
          if (comment != null) item.stats.comments = comment;
        }

        const interaction = data.interaction;
        if (interaction && typeof interaction === 'object') {
          item.interaction = {
            liked: interaction.liked === true,
            favorited: interaction.collected === true,
          };
        }

        const detailCover = item.cover;
        const detail = Object.assign({}, item, {
          playlists: [{ id: 'main', label: '正片', kind: 'main', episodes: episodesOf(data, detailCover) }],
        });

        const people = [];
        const actors = Array.isArray(data.actors) ? data.actors : [];
        for (let i = 0; i < actors.length && people.length < 20; i++) {
          const a = actors[i];
          const name = typeof a === 'string' ? a : a && (a.name || a.actor_name);
          if (name) people.push({ name: String(name), role: '演员' });
        }
        if (people.length) detail.people = people;

        return detail;
      },

      async resolvePlayback(params, ctx) {
        const mediaId = String((params && params.mediaId) || '').trim();
        if (!mediaId) fail('INVALID_ARGUMENT', '缺少作品 ID');

        const epNum = parseInt((params && params.episodeId) || '1', 10);
        if (!Number.isFinite(epNum) || epNum <= 0) fail('INVALID_ARGUMENT', '分集无效');

        // 请求体必须是空 JSON：带上 id/ep 会被上游判为"播放参数无效"。
        const data = await api(
          '/api/videos/' + encodeURIComponent(mediaId) + '/episodes/' + epNum + '/playback',
          { method: 'POST', body: {}, ctx: ctx, label: '播放', timeoutMs: 15000 }
        );

        const raw = data && data.streams;
        if (!raw || typeof raw !== 'object') fail('UPSTREAM_CHANGED', '播放结构已变化');

        const codecs = Array.isArray(params && params.codecs) ? params.codecs : [];
        const order = codecs.indexOf('hevc') >= 0 ? ['hevc', 'main', 'preview'] : ['main', 'hevc', 'preview'];

        const streams = [];
        const seen = {};
        for (let i = 0; i < order.length; i++) {
          const key = order[i];
          const url = raw[key];
          if (typeof url !== 'string' || !url || seen[url]) continue;
          seen[url] = true;
          const stream = {
            url: url,
            kind: 'media',
            format: /\.m3u8(\?|$)/i.test(url) ? 'hls' : 'progressive',
            label: key === 'hevc' ? 'HEVC' : key === 'preview' ? '预览' : '正片',
            headers: headers(),
          };
          if (key === 'hevc') stream.codec = 'hevc';
          streams.push(stream);
        }

        if (!streams.length) fail('CONTENT_LOCKED', '没拿到播放地址，可能尚未更新');

        const out = { streams: streams };
        const expiresAt = num(data.timestamp);
        if (expiresAt != null && expiresAt * 1000 > Date.now()) out.expiresAt = expiresAt * 1000;
        return out;
      },

      matchUrl(params) {
        let u;
        try {
          u = new URL(String((params && params.url) || ''));
        } catch (err) {
          return null;
        }
        const host = u.hostname.toLowerCase().replace(/^www\./, '');
        if (host !== 'huangguoai.com') return null;
        const m = u.pathname.match(/\/video\/(\d+)/);
        if (!m) return null;
        const out = { mediaId: m[1] };
        const ep = u.searchParams.get('ep') || u.searchParams.get('episode') || '';
        if (/^\d+$/.test(ep)) out.episodeId = ep;
        return out;
      },
    },

    articles: {
      async list(params, ctx) {
        const page = pageOf(params && params.cursor);
        const size = sizeOf(params && params.limit);
        const data = await api('/api/posts', { query: { page: page, size: size }, ctx: ctx, label: '图文' });
        const rows = data && Array.isArray(data.items) ? data.items : [];
        const items = [];
        for (let i = 0; i < rows.length && items.length < 100; i++) {
          const row = rows[i];
          if (!row || row.id == null) continue;
          const item = { id: String(row.id), title: String(row.title || '图文') };
          const cover = coverRef(row.cover);
          if (cover) item.cover = cover;
          if (row.desc) item.summary = String(row.desc).slice(0, 500);
          const tags = tagsOf(row.tags);
          if (tags) item.tags = tags;
          const published = toMs(row.publish_time || row.created_at);
          if (published != null) item.publishedAt = published;
          const hot = num(row.hot);
          if (hot != null) item.stats = { hot: hot };
          items.push(item);
        }
        return { items: items, next: nextOf(data && data.pagination, page) };
      },

      async getDetail(params, ctx) {
        const id = String((params && params.id) || '').trim();
        if (!id) fail('INVALID_ARGUMENT', '缺少图文 ID');

        const data = await api('/api/posts/' + encodeURIComponent(id), { ctx: ctx, label: '图文详情' });
        if (!data || typeof data !== 'object') fail('NOT_FOUND', '图文不存在');

        const detail = { id: id, title: String(data.title || '图文') };
        const cover = coverRef(data.cover);
        if (cover) detail.cover = cover;

        const body = typeof data.content === 'string' ? data.content : '';
        if (body) {
          if (/<\/?(p|div|br|img|h[1-6]|ul|ol|li|blockquote)\b/i.test(body)) detail.contentHtml = body;
          else detail.contentText = body;
        } else if (data.desc) {
          detail.contentText = String(data.desc);
        }

        const tags = tagsOf(data.tags);
        if (tags) detail.tags = tags;

        const author = authorOf(data.author);
        if (author) detail.author = author;

        const published = toMs(data.publish_time || data.created_at);
        if (published != null) detail.publishedAt = published;

        const counts = data.counts;
        if (counts && typeof counts === 'object') {
          const stats = {};
          const hot = num(counts.hot);
          if (hot != null) stats.hot = hot;
          const like = num(counts.like);
          if (like != null) stats.likes = like;
          if (Object.keys(stats).length) detail.stats = stats;
        }

        return detail;
      },
    },
  };
}