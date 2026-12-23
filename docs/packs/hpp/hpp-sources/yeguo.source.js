export const meta = {
  id: 'yeguo.source',
  name: '野果短剧',
  version: '1.0.0',
  protocol: 1,
  kind: 'source',
  description:
    '野果短剧（yeguodj.com）单文件数据源：Nuxt 站，数据走 /api.php 的 POST JSON 接口；响应是 AES-128-CBC 加密的 JSON，插件用宿主原生 crypto 解密并校验 md5(sha256()) 签名；封面同样 AES 密文，交给宿主原生 transform 解密；首页给推荐轮播与 7 个推荐模块；分类包括探索（主题 / 设定 / 背景 / 时间 / 推荐 五个多维筛选）、排行榜（周榜 / 月榜）与原创；搜索、详情（全部分集与锁定状态）齐全；播放为 HLS，分片 AES-128，播放地址需 /api/playlet/play 换 auth_key（约 30 分钟有效）；主域名 yeguodj.com，备用 ygdj39.com；含成人内容，声明 mature',
  mature: true,
  linkDomains: ['yeguodj.com', 'www.yeguodj.com', 'ygdj39.com'],
  defaultHeaders: {
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  },
  timeouts: { read: 25, playback: 30 },
};

const SITES = ['https://yeguodj.com', 'https://ygdj39.com'];
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const APP_PARAMS = {
  bundleId: 'com.pwa.mater',
  version: '1.3.2',
  oauth_type: 'web',
  language: 'zh',
  via: 'pwa',
  oauth_id: '7d05538c4b8a5e74e82f93c0dab0163c',
  trace_id: '7d05538c4b8a5e74e82f93c0dab0163c',
};
const API_KEY = '2acf7e91e9864673';
const API_IV = '1c29882d3ddfcfd6';
const SIGN_KEY = '5589d41f92a597d016b037ac37db243d';
// 封面密文参数；以 Base64 交给宿主原生 transform 解密
const IMG_KEY_B64 = 'ZjVkOTY1ZGY3NTMzNjI3MA==';
const IMG_IV_B64 = 'OTdiNjAzOTRhYmMyZmJlMQ==';
const FILTER_KEYS = ['theme', 'setting', 'background', 'time', 'recommend'];
const DEFAULT_RANK_SORTS = [
  { id: 'week', label: '周榜' },
  { id: 'month', label: '月榜' },
];
const PAGE_SIZE = 20;

const trim = s => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim() : '');
const clamp = (s, n) => (typeof s === 'string' ? s.slice(0, n) : '');
const toInt = v => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
};
const pageNo = cursor => {
  const n = Number(cursor);
  return Number.isInteger(n) && n > 0 ? n : 1;
};

function coverRef(rawUrl) {
  const url = trim(String(rawUrl || ''));
  if (!/^https?:\/\//i.test(url)) return '';
  return {
    url: url.replace(/^http:\/\//i, 'https://'),
    transform: { type: 'aes-cbc', key: IMG_KEY_B64, iv: IMG_IV_B64, padding: 'pkcs7' },
  };
}

function textOf(raw) {
  if (raw == null) return '';
  return clamp(trim(String(raw)), 5000);
}

function tagsOf(raw) {
  const out = [];
  if (!Array.isArray(raw)) return out;
  for (const entry of raw) {
    let text = '';
    if (typeof entry === 'string') text = trim(entry);
    else if (entry && typeof entry === 'object') {
      text = trim(String(entry.name || entry.title || entry.tag || ''));
    }
    if (!text) continue;
    const one = clamp(text, 30);
    if (out.includes(one)) continue;
    out.push(one);
    if (out.length >= 10) break;
  }
  return out;
}

function badgeOf(row) {
  let badge = '';
  const raw = row && row.badge;
  if (raw && typeof raw === 'object' && typeof raw.text === 'string') {
    const text = trim(raw.text);
    const expiresAt = toInt(raw.expires_at);
    const serverTime = toInt(raw.server_time);
    const expired = raw.type === 'new' && expiresAt > 0 && serverTime > 0 && serverTime >= expiresAt;
    if (text && !expired) badge = clamp(text, 8);
  }
  if (!badge && Number(row && row.original) === 1) badge = '原创';
  return badge;
}

function statusOf(row) {
  const st = toInt(row && row.serialize_status);
  if (st === 2) return 'finished';
  if (st === 1) return 'ongoing';
  if (row && row.show_completed === true) return 'finished';
  return undefined;
}

function episodeCountOf(row) {
  const n = toInt(row && row.episode_count);
  if (n > 0) return n;
  if (row && typeof row.episodes === 'number' && Number.isFinite(row.episodes) && row.episodes > 0) {
    return Math.trunc(row.episodes);
  }
  return 0;
}

function itemOf(row) {
  if (!row || typeof row !== 'object') return null;
  const rawId = row.video_id != null ? row.video_id : row.id;
  const id = trim(String(rawId == null ? '' : rawId));
  const title = clamp(trim(String(row.title == null ? '' : row.title)), 200);
  if (!id || !title) return null;

  const item = { id, title, type: 'short' };
  const cover = coverRef(row.cover || row.social_cover);
  if (cover) item.cover = cover;

  const desc = textOf(row.description || row.intro);
  if (desc) item.description = desc;

  const tags = tagsOf(row.tags);
  if (tags.length) item.tags = tags;

  const score = Number(row.score);
  if (Number.isFinite(score) && score > 0 && score <= 10) {
    item.score = Math.round(score * 10) / 10;
  }

  const status = statusOf(row);
  if (status) item.status = status;

  const count = episodeCountOf(row);
  if (count > 0) item.episodeCount = count;

  const badge = badgeOf(row);
  if (badge) item.badge = badge;

  const stats = {};
  const plays = toInt(row.play_count);
  if (plays > 0) stats.plays = plays;
  const likes = toInt(row.like_count);
  if (likes > 0) stats.likes = likes;
  const favorites = toInt(row.chase_count);
  if (favorites > 0) stats.favorites = favorites;
  const comments = toInt(row.comment_count);
  if (comments > 0) stats.comments = comments;
  if (Object.keys(stats).length) item.stats = stats;

  return item;
}

function itemsOf(rows, limit) {
  const items = [];
  const seen = new Set();
  if (!Array.isArray(rows)) return items;
  for (const row of rows) {
    const item = itemOf(row);
    if (!item || seen.has(item.id)) continue;
    seen.add(item.id);
    items.push(item);
    if (items.length >= limit) break;
  }
  return items;
}

function nextOf(data, page, limit) {
  if (!data || typeof data !== 'object') return null;
  if (data.has_more === true) return String(page + 1);
  if (data.has_more === false) return null;
  const total = toInt(data.total);
  if (total > 0) return total > page * limit ? String(page + 1) : null;
  if (Array.isArray(data.list) && data.list.length >= limit) return String(page + 1);
  return null;
}

function lockReasonOf(access) {
  const acc = access && typeof access === 'object' ? access : {};
  if (acc.is_trial) return '试看';
  const text = `${String(acc.state || '')} ${String(acc.reason || '')} ${String(acc.content_type || '')}`;
  if (/vip/i.test(text)) return 'VIP 专享';
  if (/coin|unlock|purchase/i.test(text)) return '需要解锁';
  return '当前不可播放';
}

export default function (hg) {
  const apiKey = hg.codec.utf8Encode(API_KEY);
  const apiIv = hg.codec.utf8Encode(API_IV);
  const memo = new Map();
  let cateCache = null;
  let cateAt = 0;

  function hosts() {
    const cur = hg.endpoint && hg.endpoint.current;
    const primary =
      cur && typeof cur.url === 'string' && cur.url ? cur.url.replace(/\/+$/, '') : SITES[0];
    const out = [primary];
    for (const site of SITES) if (!out.includes(site)) out.push(site);
    return out;
  }

  function primaryHost() {
    return hosts()[0];
  }

  function signOfBody(body) {
    const keys = Object.keys(body)
      .filter(k => k !== 'sign' && k !== '_ver' && body[k] !== undefined && body[k] !== null)
      .sort();
    const text =
      keys
        .map(k => `${k}=${k === 'data' ? String(body[k]).replace(/ /g, '+') : String(body[k])}`)
        .join('&') + SIGN_KEY;
    const sha = hg.codec.hexEncode(hg.crypto.digest('sha256', text));
    return hg.codec.hexEncode(hg.crypto.digest('md5', sha));
  }

  function decryptPayload(raw) {
    const cipher = hg.codec.base64Decode(String(raw).replace(/ /g, '+'));
    const plain = hg.crypto.aesDecrypt(
      { mode: 'cbc', key: apiKey, iv: apiIv, padding: 'pkcs7' },
      cipher
    );
    return JSON.parse(hg.codec.utf8Decode(plain));
  }

  async function fetchHost(host, path, params, ctx) {
    const form = {};
    for (const [k, v] of Object.entries({ ...APP_PARAMS, ...params })) {
      if (v !== undefined && v !== null) form[k] = String(v);
    }
    const res = await hg.http.fetch({
      url: `${host}/api.php${path}`,
      method: 'POST',
      headers: {
        'User-Agent': UA,
        Accept: 'application/json, text/plain, */*',
      },
      body: { form },
      responseType: 'json',
      retry: 1,
      credentials: 'omit',
      timeoutMs: 22000,
      signal: ctx && ctx.signal,
    });
    if (!res.ok) {
      throw new hg.PluginError('UPSTREAM_ERROR', `接口返回 ${res.status}`);
    }
    const body = res.data;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new hg.PluginError('UPSTREAM_CHANGED', '接口返回不是 JSON 对象');
    }
    const outer = Number(body.errcode);
    if (outer !== 0) {
      throw new hg.PluginError('UPSTREAM_ERROR', trim(String(body.msg || '')) || `接口错误 ${outer}`);
    }
    if (body.sign && signOfBody(body) !== body.sign) {
      throw new hg.PluginError('UPSTREAM_CHANGED', '响应签名校验失败');
    }
    if (typeof body.data !== 'string' || !body.data) {
      throw new hg.PluginError('UPSTREAM_CHANGED', '响应缺少密文数据');
    }
    let inner;
    try {
      inner = decryptPayload(body.data);
    } catch (e) {
      if (e instanceof hg.PluginError) throw e;
      throw new hg.PluginError('UPSTREAM_CHANGED', '响应解密失败');
    }
    if (!inner || typeof inner !== 'object') {
      throw new hg.PluginError('UPSTREAM_CHANGED', '响应解密后结构异常');
    }
    return inner;
  }

  async function apiData(path, params, ctx, onStatus) {
    let lastErr = null;
    for (const host of hosts()) {
      let inner;
      try {
        inner = await fetchHost(host, path, params, ctx);
      } catch (e) {
        lastErr = e;
        continue;
      }
      if (Number(inner.status) !== 1) {
        const msg = trim(String(inner.msg || '')) || '上游拒绝了请求';
        if (typeof onStatus === 'function') {
          const mapped = onStatus(inner, msg);
          if (mapped) throw mapped;
        }
        throw new hg.PluginError('UPSTREAM_ERROR', msg);
      }
      return inner.data && typeof inner.data === 'object' ? inner.data : {};
    }
    throw lastErr || new hg.PluginError('UPSTREAM_ERROR', '接口不可用');
  }

  function cacheKey(path, params) {
    const keys = Object.keys(params || {}).sort();
    return `${path}?${keys.map(k => `${k}=${String(params[k])}`).join('&')}`;
  }

  function cacheGet(key) {
    const hit = memo.get(key);
    if (!hit) return undefined;
    if (hit.exp < Date.now()) {
      memo.delete(key);
      return undefined;
    }
    return hit.value;
  }

  function cacheSet(key, value, ttlSec) {
    memo.set(key, { value, exp: Date.now() + ttlSec * 1000 });
    if (memo.size > 80) memo.delete(memo.keys().next().value);
  }

  async function cachedApi(path, params, ttlSec, ctx, onStatus) {
    const key = cacheKey(path, params);
    const hit = cacheGet(key);
    if (hit !== undefined) return hit;
    const data = await apiData(path, params, ctx, onStatus);
    cacheSet(key, data, ttlSec);
    return data;
  }

  function detailStatusError(inner, msg) {
    if (Number(inner.status) === 0) return new hg.PluginError('NOT_FOUND', msg);
    return null;
  }

  function listStatusError(inner, msg) {
    if (Number(inner.status) === 0 && /筛选|参数|无效|不支持|不存在/.test(msg)) {
      return new hg.PluginError('INVALID_ARGUMENT', msg);
    }
    return null;
  }

  async function fetchHome(ctx) {
    return cachedApi(
      '/api/home/homePage',
      { page: 1, limit: 30, itemSize: 8 },
      120,
      ctx
    );
  }

  async function fetchExploreFilters(ctx) {
    const data = await cachedApi(
      '/api/theater/exploreList',
      { page: 1, limit: PAGE_SIZE },
      300,
      ctx,
      listStatusError
    );
    return Array.isArray(data.filters) ? data.filters : [];
  }

  async function fetchRankSorts(ctx) {
    try {
      const data = await cachedApi(
        '/api/theater/videoRank',
        { page: 1, limit: 1 },
        600,
        ctx
      );
      const types = Array.isArray(data.rank_types) ? data.rank_types : [];
      const out = [];
      for (const t of types) {
        if (!t || t.value == null) continue;
        const id = trim(String(t.value));
        if (!id || out.some(x => x.id === id)) continue;
        out.push({ id, label: clamp(trim(String(t.name || id)), 30) });
      }
      if (out.length) return out;
    } catch (e) {
      /* 用默认排序兜底 */
    }
    return DEFAULT_RANK_SORTS;
  }

  async function getCategories(ctx) {
    if (cateCache && Date.now() - cateAt < 600000) return cateCache;
    const [filtersRaw, sorts] = await Promise.all([
      fetchExploreFilters(ctx),
      fetchRankSorts(ctx),
    ]);
    const filters = [];
    for (const f of filtersRaw) {
      if (!f || f.key == null) continue;
      const id = trim(String(f.key));
      if (!id || !FILTER_KEYS.includes(id)) continue;
      const options = [];
      for (const o of Array.isArray(f.options) ? f.options : []) {
        if (!o || o.value == null) continue;
        const oid = trim(String(o.value));
        if (!/^\d+$/.test(oid) || options.some(x => x.id === oid)) continue;
        options.push({ id: oid, label: clamp(trim(String(o.name || oid)), 30) });
      }
      if (!options.length) continue;
      filters.push({ id, label: clamp(trim(String(f.title || id)), 30), options });
    }
    const tree = [
      {
        id: 'explore',
        label: '探索',
        ...(filters.length ? { filters } : {}),
      },
      { id: 'rank', label: '排行榜', sorts: sorts.length ? sorts : DEFAULT_RANK_SORTS },
      { id: 'original', label: '原创' },
    ];
    cateCache = tree;
    cateAt = Date.now();
    return tree;
  }

  function keywordQuery(params) {
    const out = { page: 1, limit: PAGE_SIZE };
    const filters = params && params.filters && typeof params.filters === 'object' ? params.filters : {};
    for (const k of Object.keys(filters)) {
      if (!FILTER_KEYS.includes(k)) continue;
      const values = Array.isArray(filters[k]) ? filters[k] : [];
      if (!values.length) continue;
      const v = trim(String(values[0]));
      if (!/^\d+$/.test(v)) {
        throw new hg.PluginError('INVALID_ARGUMENT', '筛选值不合法');
      }
      out[k] = v;
    }
    return out;
  }

  async function buildDetail(id, ctx) {
    if (!/^[1-9]\d*$/.test(id)) {
      throw new hg.PluginError('INVALID_ARGUMENT', '作品 ID 不合法');
    }
    const data = await cachedApi(
      '/api/playlet/detail',
      { video_id: id, episode_id: 0, related_limit: 10 },
      120,
      ctx,
      detailStatusError
    );
    const base = itemOf(data);
    if (!base) throw new hg.PluginError('UPSTREAM_CHANGED', '接口返回的作品缺少标题');

    const rawEps = Array.isArray(data.episodes) ? data.episodes.slice() : [];
    rawEps.sort((a, b) => (toInt(a && a.sort) || 0) - (toInt(b && b.sort) || 0));
    const episodes = [];
    for (let i = 0; i < rawEps.length; i++) {
      const e = rawEps[i];
      if (!e || e.id == null) continue;
      const sort = Number(e.sort);
      const epNo = Number.isFinite(sort) && sort >= 0 ? sort : episodes.length + 1;
      const ep = {
        id: `e${trim(String(e.id))}`,
        index: episodes.length + 1,
        episodeNumber: epNo,
        label: String(epNo),
      };
      const title = clamp(trim(String(e.title || '')), 200);
      if (title) ep.title = title;
      const acc = e.access && typeof e.access === 'object' ? e.access : null;
      if (acc && acc.can_play === false) {
        ep.locked = true;
        ep.lockReason = lockReasonOf(acc);
      }
      episodes.push(ep);
    }
    if (!episodes.length) {
      throw new hg.PluginError('CONTENT_LOCKED', '这部还没有可播放的分集');
    }

    const detail = { ...base };
    const count = episodeCountOf(data);
    detail.episodeCount = episodes.length;
    detail.totalEpisodes = Math.max(episodes.length, count || 0);
    if (Number(data.original) === 1 && !detail.badge) detail.badge = '原创';
    const related = itemsOf(data.related_list, 10);
    if (related.length) detail.related = related;

    const people = [];
    if (Array.isArray(data.actor_list)) {
      for (const raw of data.actor_list) {
        const name =
          typeof raw === 'string'
            ? trim(raw)
            : trim(String((raw && (raw.name || raw.actor_name || raw.title)) || ''));
        if (!name) continue;
        if (people.some(p => p.name === name)) continue;
        people.push({ name: clamp(name, 100), role: '演员' });
        if (people.length >= 16) break;
      }
    }
    if (people.length) detail.people = people;

    detail.playlists = [
      {
        id: 'p1',
        label: '正片',
        kind: 'main',
        episodes,
      },
    ];
    return detail;
  }

  async function buildPlayback(mediaId, episodeId, serverId, codecs, ctx) {
    if (!/^[1-9]\d*$/.test(mediaId)) {
      throw new hg.PluginError('INVALID_ARGUMENT', '作品 ID 不合法');
    }
    let epNum = '';
    const hit = trim(String(episodeId || '')).match(/^e(\d+)$/);
    if (hit) epNum = hit[1];
    if (!/^\d+$/.test(epNum)) {
      const detail = await buildDetail(mediaId, ctx);
      const first = detail.playlists[0].episodes[0];
      if (!first) throw new hg.PluginError('CONTENT_LOCKED', '这一集没有可播放的地址');
      epNum = first.id.replace(/^e/, '');
    }
    let hostName = 'yeguodj.com';
    try {
      hostName = new URL(primaryHost()).hostname;
    } catch (e) {
      hostName = 'yeguodj.com';
    }
    let data;
    try {
      data = await apiData(
        '/api/playlet/play',
        {
          playlet_id: mediaId,
          video_id: mediaId,
          host: hostName,
          episode_id: epNum,
        },
        ctx,
        (inner, msg) => {
          if (Number(inner.status) === 0) {
            if (/解锁|购买|金币|VIP|会员|付费|试看/.test(msg)) {
              return new hg.PluginError('CONTENT_LOCKED', msg);
            }
            if (/不存在|不属于/.test(msg)) return new hg.PluginError('NOT_FOUND', msg);
            return new hg.PluginError('UPSTREAM_ERROR', msg);
          }
          return null;
        }
      );
    } catch (e) {
      throw e;
    }

    const acc = data.access && typeof data.access === 'object' ? data.access : null;
    if (acc && acc.can_play === false) {
      throw new hg.PluginError('CONTENT_LOCKED', lockReasonOf(acc));
    }

    const lines = [];
    if (Array.isArray(data.video_lines)) {
      for (const line of data.video_lines) {
        if (!line || typeof line.url !== 'string') continue;
        const url = line.url.trim();
        if (!/^https?:\/\//i.test(url)) continue;
        lines.push({ name: trim(String(line.name || '')) || `线路${lines.length + 1}`, url });
      }
    }
    if (!lines.length && typeof data.video_url === 'string' && /^https?:\/\//i.test(data.video_url.trim())) {
      lines.push({ name: '主线', url: data.video_url.trim() });
    }
    if (!lines.length) throw new hg.PluginError('CONTENT_LOCKED', '这一集没有可播放的地址');

    let pick = 0;
    const sid = trim(String(serverId || ''));
    const sm = sid.match(/^line-(\d+)$/);
    if (sm) {
      const n = Number(sm[1]);
      if (Number.isInteger(n) && n >= 0 && n < lines.length) pick = n;
    }
    const chosen = lines[pick];
    const isHls = /\.m3u8(?:[?#]|$)/i.test(chosen.url);
    const streams = [
      {
        url: chosen.url,
        kind: 'media',
        format: isHls ? 'hls' : 'progressive',
        label: isHls ? 'HLS' : 'MP4',
      },
    ];
    const h265 = trim(String(data.video_url_h265 || ''));
    if (h265 && /^https?:\/\//i.test(h265) && Array.isArray(codecs) && codecs.includes('hevc')) {
      const h265Hls = /\.m3u8(?:[?#]|$)/i.test(h265);
      streams.push({
        url: h265,
        kind: 'media',
        format: h265Hls ? 'hls' : 'progressive',
        codec: 'hevc',
        label: 'H.265',
      });
    }
    const info = { streams };
    if (lines.length > 1) {
      info.servers = lines.map((line, i) => ({ id: `line-${i}`, label: clamp(line.name, 200) }));
    }
    const validUntil = toInt(acc && acc.valid_until);
    if (validUntil > 0) info.expiresAt = validUntil * 1000;
    return info;
  }

  return {
    endpoints: {
      list() {
        return [
          { id: 'main', label: '主站', url: SITES[0] },
          { id: 'mirror', label: '备用域名', url: SITES[1] },
        ];
      },
    },

    home: {
      async getSections(params, ctx) {
        const data = await fetchHome(ctx);
        const sections = [];
        const hero = itemsOf(data.top_list, 20);
        if (hero.length) {
          sections.push({ id: 'hero', title: '推荐', layout: 'banner', items: hero, more: false });
        }
        const modules = data.modules && Array.isArray(data.modules.list) ? data.modules.list : [];
        for (const mod of modules) {
          if (!mod || !mod.code) continue;
          const items = itemsOf(mod.items, 20);
          if (!items.length) continue;
          const code = trim(String(mod.code));
          if (!code) continue;
          sections.push({
            id: `module:${code}`,
            title: clamp(trim(String(mod.title || '')) || '推荐', 200),
            layout: 'row',
            items,
            more: toInt(mod.item_total) > items.length,
          });
        }
        if (!sections.length) throw new hg.PluginError('UPSTREAM_CHANGED', '首页没有可用分区');
        return { items: sections.slice(0, 9), next: null };
      },

      async listSection(params, ctx) {
        const id = trim(String((params && params.sectionId) || ''));
        if (!id) throw new hg.PluginError('INVALID_ARGUMENT', '分区 ID 不合法');
        if (id === 'hero') {
          const data = await fetchHome(ctx);
          return { items: itemsOf(data.top_list, 20), next: null };
        }
        const hit = id.match(/^module:(.+)$/);
        if (!hit) throw new hg.PluginError('INVALID_ARGUMENT', '分区 ID 不合法');
        const code = hit[1];
        const page = pageNo(params && params.cursor);
        const data = await cachedApi(
          '/api/home/recommendDetail',
          { module_code: code, page, limit: PAGE_SIZE },
          120,
          ctx
        );
        const total = toInt(data.total);
        return {
          items: itemsOf(data.list, 100),
          next: nextOf(data, page, PAGE_SIZE),
          ...(total > 0 ? { total } : {}),
        };
      },
    },

    catalog: {
      async getCategories(params, ctx) {
        return getCategories(ctx);
      },

      async list(params, ctx) {
        const id = trim(String((params && params.categoryId) || ''));
        const page = pageNo(params && params.cursor);
        if (!id) throw new hg.PluginError('INVALID_ARGUMENT', '分类 ID 不合法');

        if (id === 'explore') {
          const query = keywordQuery(params);
          query.page = page;
          const data = await cachedApi(
            '/api/theater/exploreList',
            query,
            120,
            ctx,
            listStatusError
          );
          const total = toInt(data.total);
          return {
            items: itemsOf(data.list, 100),
            next: nextOf(data, page, PAGE_SIZE),
            ...(total > 0 ? { total } : {}),
          };
        }

        if (id === 'rank') {
          const sort = trim(String((params && params.sort) || 'week'));
          if (sort !== 'week' && sort !== 'month') {
            throw new hg.PluginError('INVALID_ARGUMENT', '排行榜排序不合法');
          }
          const data = await cachedApi(
            '/api/theater/videoRank',
            { page, limit: PAGE_SIZE, rank: sort },
            120,
            ctx,
            listStatusError
          );
          const total = toInt(data.total);
          return {
            items: itemsOf(data.list, 100),
            next: nextOf(data, page, PAGE_SIZE),
            ...(total > 0 ? { total } : {}),
          };
        }

        if (id === 'original') {
          const data = await cachedApi(
            '/api/theater/originalList',
            { page, limit: PAGE_SIZE },
            120,
            ctx,
            listStatusError
          );
          const total = toInt(data.total);
          return {
            items: itemsOf(data.list, 100),
            next: nextOf(data, page, PAGE_SIZE),
            ...(total > 0 ? { total } : {}),
          };
        }

        throw new hg.PluginError('INVALID_ARGUMENT', '分类不存在或不可用');
      },
    },

    search: {
      async search(params, ctx) {
        const query = trim(String((params && params.query) || ''));
        if (!query) throw new hg.PluginError('INVALID_ARGUMENT', '搜索词不能为空');
        const page = pageNo(params && params.cursor);
        const data = await cachedApi(
          '/api/search/result',
          { keyword: query, tab: 'video', page, limit: PAGE_SIZE },
          60,
          ctx
        );
        const total = toInt(data.total);
        return {
          items: itemsOf(data.list, 100),
          next: nextOf(data, page, PAGE_SIZE),
          ...(total > 0 ? { total } : {}),
        };
      },

      async suggest(params, ctx) {
        const query = trim(String((params && params.query) || ''));
        if (!query) return [];
        const data = await cachedApi(
          '/api/search/result',
          { keyword: query, tab: 'video', page: 1, limit: 10 },
          60,
          ctx
        );
        const out = [];
        for (const row of Array.isArray(data.list) ? data.list : []) {
          const title = clamp(trim(String((row && row.title) || '')), 60);
          if (!title || out.includes(title)) continue;
          out.push(title);
          if (out.length >= 10) break;
        }
        return out;
      },

      async trending(params, ctx) {
        try {
          const data = await cachedApi('/api/search/home', {}, 300, ctx);
          const out = [];
          for (const raw of Array.isArray(data.hot_terms) ? data.hot_terms : []) {
            const term =
              typeof raw === 'string'
                ? trim(raw)
                : trim(String((raw && (raw.word || raw.name || raw.term)) || ''));
            if (!term || out.includes(term)) continue;
            out.push(clamp(term, 60));
            if (out.length >= 10) break;
          }
          return out;
        } catch (e) {
          return [];
        }
      },
    },

    media: {
      async getDetail(params, ctx) {
        const id = trim(String((params && params.id) || ''));
        return buildDetail(id, ctx);
      },

      async resolvePlayback(params, ctx) {
        const mediaId = trim(String((params && params.mediaId) || ''));
        const episodeId = trim(String((params && params.episodeId) || ''));
        const serverId = trim(String((params && params.serverId) || ''));
        const codecs = params && Array.isArray(params.codecs) ? params.codecs : [];
        return buildPlayback(mediaId, episodeId, serverId, codecs, ctx);
      },

      async matchUrl(params, ctx) {
        const raw = trim(String((params && params.url) || ''));
        if (!raw) return null;
        let u;
        try {
          u = new URL(raw);
        } catch (e) {
          return null;
        }
        const host = String(u.hostname || '').toLowerCase();
        if (!/^(?:www\.)?(?:yeguodj\.com|ygdj39\.com)$/.test(host)) return null;
        const path = String(u.pathname || '');
        const detailHit = path.match(/^\/drama\/detail\/(\d+)\/?$/i);
        if (detailHit) return { mediaId: detailHit[1] };
        const videoHit = path.match(/^\/drama\/video\/(\d+)(?:\/ep-(\d+))?\/?$/i);
        if (videoHit) {
          const out = { mediaId: videoHit[1] };
          if (videoHit[2]) {
            try {
              const detail = await buildDetail(videoHit[1], ctx);
              const want = Number(videoHit[2]);
              const ep = detail.playlists[0].episodes.find(e => Number(e.episodeNumber) === want);
              if (ep) out.episodeId = ep.id;
            } catch (e) {
              /* 分集映射失败时只返回作品 */
            }
          }
          return out;
        }
        return null;
      },
    },
  };
}
