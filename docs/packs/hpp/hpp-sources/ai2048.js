// HPP 插件：麻豆传媒AI（2048ai2.com/media）
// 站点是 Vue SPA，数据全部走自建 REST API（mdaiapi.2346dv1m.work/api/v1）。
// 关键链路（均从站点已发布的前端 bundle 中还原，并经真实请求核对）：
//   首页：GET /short-dramas/home?productId=1
//         → data.banner（推荐短剧轮播）/ data.chaseRank（追剧榜 Top10）/ data.featured（精选短剧）
//   最近更新：GET /short-dramas/latest?productId=1&page=N&size=M
//         → data.items[] / data.total / data.totalPages；每部只给最新一集
//   原创精选：GET /categories?productId=1&menuId=1&type=video 取真实子分类，
//         再 GET /videos?productId=1&categoryId=<id>&page=N&size=M
//   作品详情：GET /short-dramas/<id>?productId=1 → data.episodes[].videoUrl
//   单视频详情：GET /videos/<id>
//   搜索：GET /search?q=<词>&productId=1&page=N（注意是 q；用 keyword 会被忽略并返回全库）
// 封面：CDN 原图是加密的，但前 100 字节用 ASCII key `2020-zq3-888` 循环异或即可还原（已实测
//   hr-ai/images 还原为 JPEG、jhimage 还原为 WEBP）；已经是合法图片的字节不再异或。
//   这是纯计算，不联网，所以用宿主原生 transformResource 实现，避免二次请求代理。
// 播放：原始 m3u8 直链返回 403，必须走 /api/v1/m3u8/proxy?path=<CDN 相对路径>，
//   返回合法 #EXTM3U（AES-128，分片为绝对地址，可直接播放）。
export const meta = {
  id: 'ai2048',
  name: '麻豆传媒AI',
  version: '0.1.1',
  protocol: 1,
  description: '麻豆传媒AI（2048ai2.com/media）：AI 短剧首页三区、最近更新、原创精选分类，支持搜索、详情与 HLS 播放。',
  author: 'community',
  kind: 'source',
  mature: true,
  linkDomains: ['2048ai2.com', 'mdaiapi.2346dv1m.work'],
  defaultHeaders: {
    Referer: 'https://2048ai2.com/media/',
    Origin: 'https://2048ai2.com',
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  },
  timeouts: { read: 20, playback: 30 },
};

const SITE = 'https://2048ai2.com/media/';
const API = 'https://mdaiapi.2346dv1m.work/api/v1';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const PRODUCT = 1;
// 「原创精选」是菜单 menuId=1。站点的 /videos 会忽略 menuId，只有 categoryId 真正生效。
const MENU_ORIGINAL = 1;
const ORIGINAL_LABEL = '原创精选';
const HOME_SECTIONS = [
  { id: 'banner', title: '推荐短剧', key: 'banner' },
  { id: 'chaseRank', title: '追剧榜', key: 'chaseRank' },
  { id: 'featured', title: '精选短剧', key: 'featured' },
];
// 站点前端 image.js 里的封面密钥：只异或前 100 字节。
const IMAGE_TRANSFORM = 'ai2048-cover';
const IMG_XOR_KEY = '2020-zq3-888';

export default function (hg) {
  // hg.endpoint.current.url 是纯 origin（协议要求），API 路径必须单独拼，
  // 否则会把 "/api/v1" 丢掉、请求变成 https://host/short-dramas/home 而 404。
  const ORIGIN = (() => {
    const cur = hg.endpoint && hg.endpoint.current;
    const url = cur && typeof cur.url === 'string' ? cur.url.trim() : '';
    if (!url) return 'https://mdaiapi.2346dv1m.work';
    try {
      const u = new URL(url);
      if (u.protocol === 'https:' || u.protocol === 'http:') return u.origin;
    } catch (e) { /* 非法线路退回内置 */ }
    return 'https://mdaiapi.2346dv1m.work';
  })();
  const API_PATH = '/api/v1';

  function fail(code, message) {
    throw new hg.PluginError(code, message);
  }

  function headers(extra) {
    return Object.assign({
      Accept: 'application/json, text/plain, */*',
      'User-Agent': UA,
      Referer: SITE,
      Origin: 'https://2048ai2.com',
    }, extra || {});
  }

  function num(value) {
    const n = Number(value);
    return Number.isFinite(n) ? n : undefined;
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

  // 站点的封面和播放地址都是 CDN 相对路径；代理接口要求 path 不带 origin。
  function cdnPath(url) {
    const raw = String(url || '');
    if (!raw) return '';
    return raw.replace(/^https?:\/\/[^/]+\//i, '').replace(/^\/+/, '');
  }

  function coverOf(row) {
    const raw = row && (row.coverUrl || row.cover);
    if (!raw) return undefined;
    return { url: String(raw), headers: headers(), transform: { type: 'plugin', name: IMAGE_TRANSFORM } };
  }

  function streamOf(url) {
    const path = cdnPath(url);
    if (!path) return null;
    return { url: ORIGIN + API_PATH + '/m3u8/proxy?path=' + encodeURIComponent(path), headers: headers(), format: 'hls', kind: 'media' };
  }

  function toItem(row) {
    if (!row || row.id == null || !row.title) return null;
    const episodeCount = num(row.episodeCount);
    const item = { id: String(row.id), title: String(row.title), type: episodeCount != null && episodeCount > 1 ? 'series' : 'movie' };
    const cover = coverOf(row);
    if (cover) item.cover = cover;
    const badge = episodeCount != null && episodeCount > 1 ? episodeCount + ' 集' : '';
    if (badge) item.badge = badge;
    const published = row.publishedAt || row.updatedAt;
    if (published) {
      const at = Date.parse(String(published).replace(' ', 'T'));
      if (Number.isFinite(at)) item.publishedAt = at;
    }
    return item;
  }

  function itemsOf(rows) {
    const out = [];
    const seen = {};
    for (const row of rows || []) {
      const item = toItem(row);
      if (!item || seen[item.id]) continue;
      seen[item.id] = 1;
      out.push(item);
    }
    return out;
  }

  function pageResult(data, paging) {
    const rows = data && Array.isArray(data.items) ? data.items : [];
    const total = num(data && data.total) || 0;
    const totalPages = num(data && data.totalPages);
    const items = itemsOf(rows);
    let next = null;
    if (rows.length) {
      if (totalPages != null) { if (paging.page < totalPages) next = String(paging.page + 1); }
      else if (total) { if (paging.page * paging.size < total) next = String(paging.page + 1); }
    }
    return { items: items, next: next };
  }

  async function api(path, opts, ctx) {
    const o = opts || {};
    const query = o.query ? '?' + Object.keys(o.query).map(function (k) {
      return encodeURIComponent(k) + '=' + encodeURIComponent(String(o.query[k]));
    }).join('&') : '';
    const res = await hg.http.fetch({
      url: ORIGIN + API_PATH + path + query,
      method: 'GET',
      headers: headers(),
      responseType: 'text',
      timeoutMs: o.timeoutMs || 18000,
      retry: 1,
      credentials: 'omit',
      signal: ctx && ctx.signal,
    });
    if (res.status === 401 || res.status === 403) fail('AUTH_REQUIRED', '站点拒绝访问（HTTP ' + res.status + '）');
    if (res.status === 404) fail('NOT_FOUND', '内容不存在或已下架');
    if (res.status === 429) fail('RATE_LIMITED', '站点繁忙，请稍后重试');
    if (!res.ok) fail('UPSTREAM_ERROR', '接口返回 ' + res.status);
    let body;
    try { body = JSON.parse(res.data); } catch (e) { fail('UPSTREAM_CHANGED', '接口返回的不是 JSON'); }
    if (!body || num(body.code) !== 200) fail('UPSTREAM_ERROR', (body && body.message) || '接口返回错误');
    return body.data;
  }

  let categoryCache = null;

  function isImageMagic(data) {
    if (!data || data.length < 4) return false;
    return (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff)
      || (data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47)
      || (data[0] === 0x47 && data[1] === 0x49 && data[2] === 0x46 && data[3] === 0x38)
      || (data[0] === 0x52 && data[1] === 0x49 && data[2] === 0x46 && data[3] === 0x46)
      || (data[0] === 0x42 && data[1] === 0x4d);
  }

  function imageMime(data) {
    if (!data || data.length < 4) return 'application/octet-stream';
    if (data[0] === 0xff && data[1] === 0xd8) return 'image/jpeg';
    if (data[0] === 0x89 && data[1] === 0x50) return 'image/png';
    if (data[0] === 0x47 && data[1] === 0x49) return 'image/gif';
    if (data[0] === 0x52 && data[1] === 0x49) return 'image/webp';
    if (data[0] === 0x42 && data[1] === 0x4d) return 'image/bmp';
    return 'application/octet-stream';
  }

  // 封面走 { type: 'plugin' }，在这里做「只异或前 100 字节」的还原。
  // 纯计算、不联网；已经是合法图片就直接原样返回，避免二次破坏。
  function transformImage(params) {
    const data = params && params.data;
    if (!data || typeof data.length !== 'number' || !data.length) return { data: data };
    if (isImageMagic(data)) return { data: data, contentType: imageMime(data) };
    const out = new Uint8Array(data.length);
    out.set(data);
    const limit = Math.min(100, out.length);
    for (let i = 0; i < limit; i += 1) out[i] ^= IMG_XOR_KEY.charCodeAt(i % IMG_XOR_KEY.length);
    if (!isImageMagic(out)) return { data: data };
    return { data: out, contentType: imageMime(out) };
  }

  async function originalCategories(ctx) {
    if (categoryCache) return categoryCache;
    const rows = await api('/categories', { query: { productId: PRODUCT, menuId: MENU_ORIGINAL, type: 'video' }, timeoutMs: 15000 }, ctx);
    const out = [];
    for (const row of Array.isArray(rows) ? rows : []) {
      if (!row || row.id == null || !row.name) continue;
      if (row.enabled === false) continue;
      if (row.type && row.type !== 'video') continue;
      out.push({ id: 'c:' + row.id, label: String(row.name) });
    }
    if (!out.length) fail('UPSTREAM_CHANGED', '原创精选没有取到子分类');
    categoryCache = out;
    return out;
  }

  return {
    // 协议要求 Endpoint.url 是纯 origin；带路径会被宿主当作 origin 使用并丢掉 API 前缀。
    endpoints: { list() { return [{ id: 'main', label: '主站', url: 'https://mdaiapi.2346dv1m.work' }]; } },

    home: {
      async getSections(params, ctx) {
        if (params && params.cursor) return { items: [], next: null };
        const data = await api('/short-dramas/home', { query: { productId: PRODUCT } }, ctx);
        const sections = [];
        for (const section of HOME_SECTIONS) {
          const items = itemsOf(data && data[section.key]);
          if (!items.length) continue;
          sections.push({ id: section.id, title: section.title, layout: 'grid', imageAspect: 'portrait', items: items, more: section.id !== 'banner' });
        }
        if (!sections.length) fail('UPSTREAM_CHANGED', '首页没有取到内容');
        return { items: sections, next: null };
      },

      async listSection(params, ctx) {
        const sectionId = String((params && params.sectionId) || '');
        const section = HOME_SECTIONS.find(function (s) { return s.id === sectionId; });
        if (!section || !section.key) fail('INVALID_ARGUMENT', '分区 ID 不合法');
        if (section.id === 'banner') fail('INVALID_ARGUMENT', '该分区不支持翻页');
        const paging = { page: pageOf(params && params.cursor), size: sizeOf(params && params.limit) };
        // 追剧榜与精选短剧是首页一次性下发的 Top 列表，站点没有独立分页路由。
        // 这里返回首页同源数据的完整列表，并明确不再给出 next，避免伪造翻页。
        const data = await api('/short-dramas/home', { query: { productId: PRODUCT } }, ctx);
        const full = itemsOf(data && data[section.key]);
        if (paging.page > 1) return { items: [], next: null };
        return { items: full, next: null };
      },
    },

    catalog: {
      async getCategories(params, ctx) {
        const out = [
          { id: 'menu:latest', label: '最近更新' },
          { id: 'menu:original', label: ORIGINAL_LABEL },
        ];
        const kids = await originalCategories(ctx);
        // 宿主每层最多 100 项、最多两层：子分类以目录形式挂在「原创精选」下。
        out[1].children = kids.slice(0, 100);
        return out;
      },

      async list(params, ctx) {
        const raw = String((params && params.categoryId) || '');
        const paging = { page: pageOf(params && params.cursor), size: sizeOf(params && params.limit) };
        if (raw === 'menu:latest') {
          const data = await api('/short-dramas/latest', { query: { productId: PRODUCT, page: paging.page, size: paging.size } }, ctx);
          return pageResult(data, paging);
        }
        if (/^c:\d+$/.test(raw)) {
          const data = await api('/videos', { query: { productId: PRODUCT, categoryId: raw.slice(2), page: paging.page, size: paging.size } }, ctx);
          return pageResult(data, paging);
        }
        if (raw === 'menu:original') {
          // 目录节点本身没有聚合列表：真实站点是展开子分类，不冒充第一个子类。
          return { items: [], next: null };
        }
        fail('INVALID_ARGUMENT', '分类 ID 不合法');
      },
    },

    search: {
      async search(params, ctx) {
        const q = params && params.query ? String(params.query).trim() : '';
        if (!q) return { items: [], next: null };
        const paging = { page: pageOf(params && params.cursor), size: sizeOf(params && params.limit) };
        const data = await api('/search', { query: { q: q, productId: PRODUCT, page: paging.page, size: paging.size } }, ctx);
        return pageResult(data, paging);
      },
    },

    media: {
      async getDetail(params, ctx) {
        const id = params && params.id ? String(params.id) : '';
        if (!id) fail('INVALID_ARGUMENT', '缺少作品 ID');
        if (!/^\d+$/.test(id)) fail('INVALID_ARGUMENT', '作品 ID 不合法');
        const drama = await api('/short-dramas/' + id, { query: { productId: PRODUCT } }, ctx);
        if (!drama) fail('NOT_FOUND', '作品不存在');
        const rows = Array.isArray(drama.episodes) ? drama.episodes.slice() : [];
        if (!rows.length) fail('UPSTREAM_CHANGED', '没有解析到分集');
        rows.sort(function (a, b) { return (num(a.episodeNo) || 0) - (num(b.episodeNo) || 0); });
        const episodes = [];
        const seen = {};
        for (let i = 0; i < rows.length; i++) {
          const row = rows[i];
          if (!row || row.videoId == null) continue;
          const epId = String(row.videoId);
          if (seen[epId]) continue;
          seen[epId] = 1;
          const title = String(row.titleOverride || row.title || '').trim();
          const episode = { id: epId, index: episodes.length + 1, title: title || ('第 ' + (num(row.episodeNo) || episodes.length + 1) + ' 集') };
          const duration = num(row.durationSec);
          if (duration) episode.durationSec = duration;
          const cover = coverOf(drama);
          if (cover) episode.thumbnail = cover;
          episodes.push(episode);
        }
        if (!episodes.length) fail('UPSTREAM_CHANGED', '没有解析到可用分集');
        const detail = {
          id: String(drama.id || id),
          title: String(drama.title || ('麻豆传媒AI ' + id)),
          type: episodes.length > 1 ? 'series' : 'movie',
          playlists: [{ id: 'main', label: '默认线路', episodes: episodes }],
        };
        const cover = coverOf(drama);
        if (cover) detail.cover = cover;
        if (drama.description) detail.description = String(drama.description);
        const rating = num(drama.rating);
        if (rating) detail.rating = rating;
        const published = drama.publishedAt;
        if (published) {
          const at = Date.parse(String(published).replace(' ', 'T'));
          if (Number.isFinite(at)) detail.publishedAt = at;
        }
        return detail;
      },

      async resolvePlayback(params, ctx) {
        const mediaId = params && params.mediaId ? String(params.mediaId) : '';
        const episodeId = params && params.episodeId ? String(params.episodeId) : '';
        if (!/^\d+$/.test(mediaId)) fail('INVALID_ARGUMENT', '作品 ID 不合法');
        if (!/^\d+$/.test(episodeId)) fail('INVALID_ARGUMENT', '分集 ID 不合法');
        const drama = await api('/short-dramas/' + mediaId, { query: { productId: PRODUCT } }, ctx);
        const rows = Array.isArray(drama && drama.episodes) ? drama.episodes : [];
        let target = null;
        for (const row of rows) if (row && String(row.videoId) === episodeId) target = row;
        if (!target) {
          // 分集 ID 也可能是视频库里的单条视频，按其自身地址取流。
          const video = await api('/videos/' + episodeId, { query: { productId: PRODUCT } }, ctx);
          if (video && video.videoUrl) target = { videoUrl: video.videoUrl };
        }
        if (!target || !target.videoUrl) fail('NOT_FOUND', '分集不存在或已下架');
        const stream = streamOf(target.videoUrl);
        if (!stream) fail('UPSTREAM_CHANGED', '没有可用的播放地址');
        return { streams: [stream] };
      },
    },

    transformResource: transformImage,
  };
}
