export const meta = {
  id: 'vivy.source',
  name: 'vivyTV',
  version: '1.0.0',
  protocol: 1,
  kind: 'source',
  description:
    'vivyTV（vivyv.com）单文件数据源：动漫站，数据来自 cycani.org 的 JSON 接口（要带 X-App-Name / X-App-Version / X-Time-Zone 三个头）。首页给最近更新、今日更新、TV番组榜、剧场版与四个题材分区；分类分番剧（全部 + 11 个题材标签）、剧场版、新番表（周一到周日）、排行榜（TV番组 / 剧场番组）四栏；搜索走 /api/videos/search，详情来自 /api/videos/{id} 与分集接口，长番每页 50 集并用 listEpisodes 续读；播放地址先从 vivyv.com/cyc-token 取 JWT，再调 /api/v2/sections/{id}/play-url 换 *.cycstream.com 的 MP4 直链（约 5 小时有效，带 expires 参数，宿主会按 expiresAt 重新解析）；封面走百度图床直链；无需登录，播放不带请求头。取流接口若返回 401 会自动换新令牌重试一次。',
  mature: false,
  linkDomains: ['vivyv.com', 'www.vivyv.com'],
  defaultHeaders: {
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  },
  timeouts: { read: 15, playback: 20 },
};

const SITE = 'https://vivyv.com';
const API = 'https://www.cycani.org';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const APP_HEADERS = {
  'X-App-Name': 'cyc_web',
  'X-App-Version': 'cycweb',
  'X-Time-Zone': 'Asia/Shanghai',
  Accept: 'application/json',
};

// 站点片库页面的题材筛选值（顺序同站点页面）。
const GENRES = ['热血', '恋爱', '搞笑', '日常', '悬疑', '奇幻', '科幻', '治愈', '致郁', '校园', '机战'];
const HOME_TAGS = [0, 1, 5, 7];
const WEEKDAYS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
const PAGE_SIZE = 20;
const SECTION_SIZE = 50;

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
const normTitle = s =>
  trim(String(s || ''))
    .toLowerCase()
    .replace(/[\s:：\-—–_·,.!?！？'"“”‘’()（）\[\]【】]/g, '');

function cleanText(raw) {
  if (raw == null) return '';
  return trim(String(raw));
}

function imageOf(raw) {
  const url = trim(raw);
  if (!url) return '';
  if (url.startsWith('//')) return `https:${url}`;
  return url.replace(/^http:/i, 'https:');
}

function parseAired(remarks) {
  const m = trim(String(remarks || '')).match(/^(\d+)/);
  return m ? Number(m[1]) : 0;
}

function episodeNumberOf(title, fallback) {
  const s = String(title || '');
  const m =
    s.match(/第\s*(\d+(?:\.\d+)?)\s*[集话話]/) ||
    s.match(/\b(?:EP?|S\d+E)\s*(\d+(?:\.\d+)?)\b/i) ||
    s.match(/(\d+(?:\.\d+)?)/);
  const n = m ? Number(m[1]) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function expiresOf(url) {
  const m = String(url || '').match(/[?&]expires=(\d+)/);
  const s = m ? Number(m[1]) : 0;
  return Number.isFinite(s) && s > 0 ? s * 1000 : 0;
}

function todayWeekday() {
  const d = new Date(Date.now() + 8 * 3600 * 1000);
  const dow = d.getUTCDay();
  return dow === 0 ? 7 : dow;
}

function itemOf(row) {
  if (!row || typeof row !== 'object') return null;
  const rawId = row.video_id != null ? row.video_id : row.id;
  const id = trim(String(rawId == null ? '' : rawId));
  const title = clamp(trim(String(row.title == null ? '' : row.title)), 200);
  if (!id || !title) return null;

  const version = trim(String(row.version == null ? '' : row.version));
  const total = toInt(row.total);
  const item = { id, title, type: version === '剧场版' ? 'movie' : 'anime' };

  const cover = imageOf(row.cover_url);
  if (cover) item.cover = cover;

  const desc = cleanText(row.description);
  if (desc) item.description = clamp(desc, 5000);

  const year = toInt(row.year);
  if (year >= 1900 && year <= 2100) item.year = year;

  const score = Number(row.score);
  if (Number.isFinite(score) && score > 0 && score <= 10) {
    item.score = Math.round(score * 10) / 10;
  }

  const tags = [];
  if (Array.isArray(row.tags)) {
    for (const raw of row.tags) {
      const one = clamp(trim(typeof raw === 'string' ? raw : ''), 30);
      if (!one || tags.includes(one)) continue;
      tags.push(one);
      if (tags.length >= 10) break;
    }
  }
  if (tags.length) item.tags = tags;

  const aired = parseAired(row.remarks);
  if (total > 1) {
    item.totalEpisodes = total;
    if (aired > 0) item.episodeCount = Math.min(aired, total);
    if (aired > 0) item.status = aired >= total ? 'finished' : 'ongoing';
  }
  if (row.completed === true) item.status = 'finished';
  else if (row.completed === false && total > 1 && !item.status) item.status = 'ongoing';

  if (total === 1 && version && version.length <= 8) item.badge = clamp(version, 8);

  const hits = toInt(row.hits);
  if (hits > 0) item.stats = { plays: hits };
  return item;
}

function itemsOfRows(rows, limit) {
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

function withTag(items, tag) {
  if (!tag) return items;
  for (const item of items) {
    const tags = Array.isArray(item.tags) ? item.tags.slice() : [];
    const at = tags.indexOf(tag);
    if (at >= 0) tags.splice(at, 1);
    tags.unshift(tag);
    item.tags = tags.slice(0, 10);
  }
  return items;
}

function makeEpisode(row, index) {
  const rawId = row && row.id != null ? String(row.id) : '';
  return {
    id: `s${trim(rawId)}`,
    index,
    episodeNumber: episodeNumberOf(row && row.title, index),
    label: clamp(trim(String((row && row.title) || '')) || `第${index}集`, 200),
  };
}

export default function (hg) {
  let cateCache = null;
  let tokenState = { token: '', exp: 0 };

  async function apiGet(path, query, ctx, ttl) {
    const res = await hg.http.fetch({
      url: `${API}${path}`,
      ...(query ? { query } : {}),
      headers: { ...APP_HEADERS, 'User-Agent': UA },
      responseType: 'json',
      retry: 1,
      credentials: 'omit',
      signal: ctx && ctx.signal,
      ...(ttl ? { cache: { ttlSec: ttl, staleIfErrorSec: 300 } } : {}),
    });
    const body = res && res.data;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new hg.PluginError('UPSTREAM_CHANGED', '接口返回的不是 JSON 对象');
    }
    const code = Number(body.code);
    if (!res.ok || code !== 0) {
      if (res.status === 404 || code === 404) {
        throw new hg.PluginError('NOT_FOUND', trim(String(body.msg || '')) || '内容不存在或已下架');
      }
      throw new hg.PluginError('UPSTREAM_ERROR', trim(String(body.msg || '')) || `接口返回 ${res.status}`);
    }
    return body.data && typeof body.data === 'object' ? body.data : {};
  }

  async function getToken(ctx, force) {
    if (!force && tokenState.token && tokenState.exp - Date.now() > 60000) {
      return tokenState.token;
    }
    const res = await hg.http.fetch({
      url: `${SITE}/cyc-token`,
      headers: { 'User-Agent': UA, Accept: 'application/json' },
      responseType: 'json',
      retry: 1,
      credentials: 'omit',
      timeoutMs: 12000,
      signal: ctx && ctx.signal,
    });
    if (!res.ok) throw new hg.PluginError('UPSTREAM_ERROR', `取流令牌接口返回 ${res.status}`);
    const token = res.data && typeof res.data.token === 'string' ? res.data.token.trim() : '';
    if (!token) throw new hg.PluginError('UPSTREAM_CHANGED', '取流令牌接口没有返回令牌');

    let exp = 0;
    try {
      const parts = token.split('.');
      if (parts.length > 1) {
        const text = hg.codec.utf8Decode(hg.codec.base64Decode(parts[1]));
        const payload = JSON.parse(text);
        if (payload && Number.isFinite(Number(payload.exp))) exp = Number(payload.exp) * 1000;
      }
    } catch (e) {
      exp = 0;
    }
    tokenState = { token, exp: exp > 0 ? exp : Date.now() + 3600 * 1000 };
    return token;
  }

  async function fetchPlayUrl(sectionId, ctx) {
    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await getToken(ctx, attempt > 0);
      let res;
      try {
        res = await hg.http.fetch({
          url: `${API}/api/v2/sections/${encodeURIComponent(sectionId)}/play-url`,
          headers: { ...APP_HEADERS, 'User-Agent': UA, Authorization: `Bearer ${token}` },
          responseType: 'json',
          retry: 0,
          credentials: 'omit',
          timeoutMs: 15000,
          signal: ctx && ctx.signal,
        });
      } catch (e) {
        lastErr = e;
        break;
      }
      const body = res && res.data && typeof res.data === 'object' ? res.data : null;
      const url = body && Number(body.code) === 0 && body.data && typeof body.data.url === 'string'
        ? body.data.url.trim()
        : '';
      if (res && res.ok && url && /^https?:\/\//i.test(url)) return url;
      const unauthorized = res && (res.status === 401 || (body && Number(body.code) === 401));
      if (unauthorized && attempt === 0) continue;
      lastErr = new hg.PluginError(
        'UPSTREAM_ERROR',
        trim(String((body && body.msg) || '')) || `取播放地址失败 ${res ? res.status : ''}`
      );
      break;
    }
    throw lastErr || new hg.PluginError('UPSTREAM_ERROR', '取播放地址失败');
  }

  function pageFromRows(data, page) {
    const rows = Array.isArray(data.list) ? data.list : [];
    const pager = data.pager && typeof data.pager === 'object' ? data.pager : {};
    const total = toInt(pager.total);
    const size = toInt(pager.page_size) || PAGE_SIZE;
    const items = itemsOfRows(rows, 100);
    let next = null;
    if (total > page * size) next = String(page + 1);
    else if (!total && rows.length >= size) next = String(page + 1);
    return { items, next, ...(total > 0 ? { total } : {}) };
  }

  async function zoneList(zoneId, tag, ctx, cursor) {
    const page = pageNo(cursor);
    const query = { zone_id: String(zoneId), page: String(page), limit: String(PAGE_SIZE) };
    if (tag) query.tag = tag;
    const data = await apiGet('/api/videos', query, ctx, 300);
    const out = pageFromRows(data, page);
    if (tag) withTag(out.items, tag);
    return out;
  }

  async function searchRows(query, page, size, ctx, ttl) {
    const data = await apiGet(
      '/api/videos/search',
      { q: query, page: String(page), page_size: String(size) },
      ctx,
      ttl
    );
    const rows = Array.isArray(data.list) ? data.list : [];
    const pager = data.pager && typeof data.pager === 'object' ? data.pager : {};
    return { rows, total: toInt(pager.total), size: toInt(pager.page_size) || size };
  }

  async function sectionsPage(mediaId, page, ctx, ttl) {
    const data = await apiGet(
      `/api/videos/${encodeURIComponent(mediaId)}/sections`,
      { player_code: 'cychub', page: String(page), page_size: String(SECTION_SIZE) },
      ctx,
      ttl
    );
    const list = Array.isArray(data.list) ? data.list : [];
    const pager = data.pager && typeof data.pager === 'object' ? data.pager : {};
    return { list, total: toInt(pager.total) || list.length };
  }

  async function getRankList(ctx) {
    let list = [];
    try {
      const data = await apiGet('/api/ranks', undefined, ctx, 1800);
      list = Array.isArray(data.list) ? data.list : [];
    } catch (e) {
      list = [];
    }
    const ranks = [];
    for (const row of list) {
      if (!row || row.id == null) continue;
      const name = trim(String(row.name || '')) || `榜单 ${row.id}`;
      ranks.push({ id: trim(String(row.id)), name: clamp(name, 30) });
    }
    if (!ranks.length) {
      ranks.push({ id: '1', name: 'TV番组' }, { id: '2', name: '剧场番组' });
    }
    return ranks;
  }

  async function rankVideos(rankId, ctx) {
    const data = await apiGet(
      `/api/ranks/${encodeURIComponent(rankId)}/videos`,
      { page: '1', page_size: String(PAGE_SIZE) },
      ctx,
      300
    );
    const rows = Array.isArray(data.list) ? data.list : Array.isArray(data.videos) ? data.videos : [];
    return { items: itemsOfRows(rows, PAGE_SIZE), next: null };
  }

  function parseWeekdays(data) {
    const days = new Map();
    const list = Array.isArray(data.list) ? data.list : [];
    for (const day of list) {
      const n = toInt(day && day.weekday);
      if (n < 1 || n > 7) continue;
      const items = itemsOfRows(Array.isArray(day.videos) ? day.videos : [], 100);
      days.set(n, items);
    }
    return days;
  }

  async function weekdayData(ctx) {
    const data = await apiGet('/api/index/weekday', undefined, ctx, 600);
    return parseWeekdays(data);
  }

  function slicePage(pool, cursor) {
    const page = pageNo(cursor);
    const start = (page - 1) * PAGE_SIZE;
    const items = pool.slice(start, start + PAGE_SIZE);
    const next = pool.length > start + PAGE_SIZE ? String(page + 1) : null;
    return { items, next, total: pool.length };
  }

  async function weekdayPage(day, ctx, cursor) {
    const days = await weekdayData(ctx);
    let pool;
    if (day) {
      pool = days.get(day) || [];
    } else {
      pool = [];
      const seen = new Set();
      for (let n = 1; n <= 7; n++) {
        for (const item of days.get(n) || []) {
          if (seen.has(item.id)) continue;
          seen.add(item.id);
          pool.push(item);
        }
      }
    }
    return slicePage(pool, cursor);
  }

  async function buildCategories(ctx) {
    if (cateCache) return cateCache;
    const ranks = await getRankList(ctx);
    const tree = [
      {
        id: 'z1',
        label: '番剧',
        children: [
          { id: 'z1-all', label: '全部' },
          ...GENRES.map((label, i) => ({ id: `z1-g${i}`, label })),
        ],
      },
      { id: 'z2', label: '剧场版' },
      {
        id: 'wd',
        label: '新番表',
        children: WEEKDAYS.map((label, i) => ({ id: `wd-${i + 1}`, label })),
      },
      {
        id: 'rk',
        label: '排行榜',
        children: ranks.slice(0, 2).map(rank => ({ id: `rk-${rank.id}`, label: rank.name })),
      },
    ];
    cateCache = tree;
    return tree;
  }

  async function seoOf(id, ctx) {
    const res = await hg.http.fetch({
      url: `${SITE}/anime/${encodeURIComponent(id)}`,
      headers: { 'User-Agent': UA, Accept: 'text/html' },
      responseType: 'text',
      retry: 1,
      credentials: 'omit',
      timeoutMs: 12000,
      signal: ctx && ctx.signal,
    });
    if (!res || !res.ok) return null;
    const m = String(res.data || '').match(/window\.__SEO_ANIME__\s*=\s*(\{[\s\S]*?\})\s*;\s*<\/script>/);
    if (!m) return null;
    try {
      return JSON.parse(m[1]);
    } catch (e) {
      return null;
    }
  }

  async function mediaBySeo(seo, ctx) {
    const title = trim(String(seo && seo.title ? seo.title : ''));
    if (!title) return '';
    const { rows } = await searchRows(title, 1, 20, ctx, 300);
    const want = normTitle(title);
    const wantYear = toInt(String(seo.date || '').slice(0, 4));
    let best = '';
    let bestScore = 0;
    for (const row of rows) {
      const cand = normTitle(row && row.title);
      if (!cand) continue;
      let score = 0;
      if (cand === want) score += 100;
      else if (cand.includes(want) || want.includes(cand)) score += 50;
      const year = toInt(row && row.year);
      if (wantYear && year && year === wantYear) score += 20;
      if (seo.episodes && toInt(row && row.total) === toInt(seo.episodes)) score += 10;
      if (score > bestScore) {
        bestScore = score;
        best = trim(String(row.video_id == null ? '' : row.video_id));
      }
    }
    return bestScore >= 40 ? best : '';
  }

  return {
    endpoints: {
      list() {
        return [{ id: 'main', label: '主站', url: SITE }];
      },
    },

    home: {
      async getSections(params, ctx) {
        const tagQueries = HOME_TAGS.map(i => GENRES[i]);
        const [week, z1, z2, rankA, rankB, rankNames, tagPages] = await Promise.all([
          weekdayData(ctx).catch(() => null),
          zoneList(1, '', ctx, '1').catch(() => null),
          zoneList(2, '', ctx, '1').catch(() => null),
          rankVideos('1', ctx).catch(() => null),
          rankVideos('2', ctx).catch(() => null),
          getRankList(ctx).catch(() => []),
          Promise.all(tagQueries.map(tag => zoneList(1, tag, ctx, '1').catch(() => null))),
        ]);

        const sections = [];
        if (z1 && z1.items.length) {
          sections.push({
            id: 'new',
            title: '最近更新',
            layout: 'banner',
            items: z1.items.slice(0, 12),
            more: true,
          });
        }
        if (week) {
          const day = todayWeekday();
          const items = (week.get(day) || []).slice(0, 24);
          if (items.length >= 3) {
            sections.push({
              id: 'today',
              title: `今日更新 · ${WEEKDAYS[day - 1]}`,
              layout: 'row',
              items,
              more: true,
            });
          }
        }
        if (rankA && rankA.items.length) {
          const name = (rankNames.find(rank => rank.id === '1') || {}).name || 'TV番组';
          sections.push({
            id: 'rank-1',
            title: `榜单 · ${name}`,
            layout: 'grid',
            items: rankA.items.slice(0, 20),
            more: false,
          });
        }
        if (rankB && rankB.items.length) {
          const name = (rankNames.find(rank => rank.id === '2') || {}).name || '剧场番组';
          sections.push({
            id: 'rank-2',
            title: `榜单 · ${name}`,
            layout: 'row',
            items: rankB.items.slice(0, 20),
            more: false,
          });
        }
        if (z2 && z2.items.length) {
          sections.push({
            id: 'movie',
            title: '剧场版',
            layout: 'row',
            items: z2.items.slice(0, 24),
            more: true,
          });
        }
        tagQueries.forEach((tag, i) => {
          const page = tagPages[i];
          if (!page || page.items.length < 3) return;
          sections.push({
            id: `tag-${HOME_TAGS[i]}`,
            title: tag,
            layout: 'row',
            items: page.items.slice(0, 20),
            more: true,
          });
        });
        if (!sections.length) throw new hg.PluginError('UPSTREAM_CHANGED', '首页没有可用分区');
        return { items: sections.slice(0, 9), next: null };
      },

      async listSection(params, ctx) {
        const id = trim(String((params && params.sectionId) || ''));
        if (!id) throw new hg.PluginError('INVALID_ARGUMENT', '分区 ID 不合法');
        if (id === 'new') return zoneList(1, '', ctx, params && params.cursor);
        if (id === 'movie') return zoneList(2, '', ctx, params && params.cursor);
        if (id === 'today') return weekdayPage(todayWeekday(), ctx, params && params.cursor);
        const rankHit = id.match(/^rank-(\d+)$/);
        if (rankHit) {
          if (params && params.cursor && pageNo(params.cursor) > 1) return { items: [], next: null };
          return rankVideos(rankHit[1], ctx);
        }
        const tagHit = id.match(/^tag-(\d+)$/);
        if (tagHit) {
          const tag = GENRES[Number(tagHit[1])];
          if (!tag) throw new hg.PluginError('INVALID_ARGUMENT', '分区 ID 不合法');
          return zoneList(1, tag, ctx, params && params.cursor);
        }
        throw new hg.PluginError('INVALID_ARGUMENT', '分区 ID 不合法');
      },
    },

    catalog: {
      async getCategories(params, ctx) {
        return buildCategories(ctx);
      },

      async list(params, ctx) {
        const id = trim(String((params && params.categoryId) || ''));
        if (!id) throw new hg.PluginError('INVALID_ARGUMENT', '分类 ID 不合法');
        if (id === 'z1' || id === 'z1-all') return zoneList(1, '', ctx, params && params.cursor);
        const genreHit = id.match(/^z1-g(\d+)$/);
        if (genreHit) {
          const tag = GENRES[Number(genreHit[1])];
          if (!tag) throw new hg.PluginError('INVALID_ARGUMENT', '分类不存在或不可用');
          return zoneList(1, tag, ctx, params && params.cursor);
        }
        if (id === 'z2') return zoneList(2, '', ctx, params && params.cursor);
        if (id === 'wd') return weekdayPage(0, ctx, params && params.cursor);
        const dayHit = id.match(/^wd-([1-7])$/);
        if (dayHit) return weekdayPage(Number(dayHit[1]), ctx, params && params.cursor);
        if (id === 'rk') {
          if (params && params.cursor && pageNo(params.cursor) > 1) return { items: [], next: null };
          const ranks = await getRankList(ctx);
          return rankVideos(ranks[0].id, ctx);
        }
        const rankHit = id.match(/^rk-(\d+)$/);
        if (rankHit) {
          if (params && params.cursor && pageNo(params.cursor) > 1) return { items: [], next: null };
          const ranks = await getRankList(ctx);
          if (!ranks.some(rank => rank.id === rankHit[1])) {
            throw new hg.PluginError('INVALID_ARGUMENT', '分类不存在或不可用');
          }
          return rankVideos(rankHit[1], ctx);
        }
        throw new hg.PluginError('INVALID_ARGUMENT', '分类不存在或不可用');
      },
    },

    search: {
      async search(params, ctx) {
        const query = trim(String((params && params.query) || ''));
        if (!query) throw new hg.PluginError('INVALID_ARGUMENT', '搜索词不能为空');
        const page = pageNo(params && params.cursor);
        const { rows, total, size } = await searchRows(query, page, PAGE_SIZE, ctx, 300);
        const items = itemsOfRows(rows, 100);
        const next = total > page * size ? String(page + 1) : null;
        return { items, next, ...(total > 0 ? { total } : {}) };
      },

      async suggest(params, ctx) {
        const query = trim(String((params && params.query) || ''));
        if (!query) return [];
        const { rows } = await searchRows(query, 1, 10, ctx, 300);
        const out = [];
        for (const row of rows) {
          const title = trim(String((row && row.title) || ''));
          if (!title) continue;
          const one = clamp(title, 60);
          if (!out.includes(one)) out.push(one);
          if (out.length >= 10) break;
        }
        return out;
      },
    },

    media: {
      async getDetail(params, ctx) {
        const id = trim(String((params && params.id) || ''));
        if (!/^\d+$/.test(id)) throw new hg.PluginError('INVALID_ARGUMENT', '作品 ID 不合法');
        const data = await apiGet(`/api/videos/${id}`, undefined, ctx, 300);
        if (!data || data.id == null) throw new hg.PluginError('NOT_FOUND', '内容不存在或已下架');

        const base = itemOf(data);
        if (!base) throw new hg.PluginError('UPSTREAM_CHANGED', '接口返回的作品缺少标题');

        const sec = await sectionsPage(id, 1, ctx, 300);
        if (!sec.list.length) throw new hg.PluginError('CONTENT_LOCKED', '这部还没有可播放的分集');

        const detail = { ...base };
        const eps = sec.list.map((row, i) => makeEpisode(row, i + 1));
        detail.episodeCount = sec.total || eps.length;
        detail.totalEpisodes = Math.max(toInt(data.total), detail.episodeCount);
        if (toInt(data.total) <= 0) detail.totalEpisodes = detail.episodeCount;
        if (data.completed === true) detail.status = 'finished';
        else if (data.completed === false && detail.totalEpisodes > 1) detail.status = 'ongoing';

        const people = [];
        const addPeople = (raw, role) => {
          const names = Array.isArray(raw)
            ? raw.map(name => trim(String(name || '')))
            : trim(String(raw || '')).split(/[、,，;；\/]/).map(name => trim(name));
          for (const name of names) {
            if (!name) continue;
            if (people.some(p => p.name === name && p.role === role)) continue;
            people.push({ name: clamp(name, 100), role });
          }
        };
        addPeople(data.director, '导演');
        addPeople(data.writer, '编剧');
        addPeople(data.actor, base.type === 'movie' ? '演员' : '配音');
        if (people.length) detail.people = people.slice(0, 16);

        const playlist = { id: 'p1', label: '主线', kind: 'main', episodes: eps };
        if (sec.total > eps.length) playlist.next = '2';
        detail.playlists = [playlist];
        return detail;
      },

      async listEpisodes(params, ctx) {
        const mediaId = trim(String((params && params.mediaId) || ''));
        const playlistId = trim(String((params && params.playlistId) || ''));
        if (!/^\d+$/.test(mediaId) || playlistId !== 'p1') {
          throw new hg.PluginError('INVALID_ARGUMENT', '分集请求参数不合法');
        }
        const page = pageNo(params && params.cursor);
        const sec = await sectionsPage(mediaId, page, ctx, 300);
        const start = (page - 1) * SECTION_SIZE;
        const items = sec.list.map((row, i) => makeEpisode(row, start + i + 1));
        const next = sec.total > start + items.length ? String(page + 1) : null;
        return { items, next, total: sec.total };
      },

      async resolvePlayback(params, ctx) {
        const mediaId = trim(String((params && params.mediaId) || ''));
        const episodeId = trim(String((params && params.episodeId) || ''));
        let secId = (episodeId.match(/^s(\d+)$/) || [])[1] || '';
        if (!secId) {
          if (!/^\d+$/.test(mediaId)) throw new hg.PluginError('INVALID_ARGUMENT', '作品 ID 不合法');
          const sec = await sectionsPage(mediaId, 1, ctx, 0);
          secId = sec.list[0] && sec.list[0].id != null ? trim(String(sec.list[0].id)) : '';
        }
        if (!/^\d+$/.test(secId)) throw new hg.PluginError('CONTENT_LOCKED', '这一集没有可播放的地址');

        const url = await fetchPlayUrl(secId, ctx);
        const format = /\.m3u8(?:[?#]|$)/i.test(url) ? 'hls' : 'progressive';
        const info = {
          streams: [{ url, kind: 'media', format, label: format === 'hls' ? 'HLS' : 'MP4' }],
        };
        const expiresAt = expiresOf(url);
        if (expiresAt) info.expiresAt = expiresAt;
        return info;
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
        if (host !== 'vivyv.com' && host !== 'www.vivyv.com') return null;

        let id = '';
        let ep = '';
        const pathHit = String(u.pathname || '').match(/^\/anime\/(\d+)(?:\/ep(\d+))?\/?$/);
        if (pathHit) {
          id = pathHit[1];
          ep = pathHit[2] || '';
        }
        if (!id) {
          const play = trim(String(u.searchParams.get('play') || ''));
          const epq = trim(String(u.searchParams.get('ep') || ''));
          if (/^\d+$/.test(play)) {
            id = play;
            ep = /^\d+$/.test(epq) ? epq : '';
          }
        }
        if (!id) return null;

        let mediaId = '';
        try {
          const seo = await seoOf(id, ctx);
          if (seo) mediaId = await mediaBySeo(seo, ctx);
        } catch (e) {
          mediaId = '';
        }
        if (!mediaId) {
          try {
            const data = await apiGet(`/api/videos/${id}`, undefined, ctx, 120);
            if (data && data.id != null) mediaId = trim(String(data.id));
          } catch (e) {
            mediaId = '';
          }
        }
        if (!mediaId) return null;

        const out = { mediaId };
        if (ep) {
          try {
            const epNo = Number(ep);
            if (Number.isFinite(epNo) && epNo > 0) {
              const page = Math.floor((epNo - 1) / SECTION_SIZE) + 1;
              const sec = await sectionsPage(mediaId, page, ctx, 120);
              const row = sec.list[(epNo - 1) % SECTION_SIZE];
              if (row && row.id != null) out.episodeId = `s${trim(String(row.id))}`;
            }
          } catch (e) {
            /* 分集映射失败就不带 episodeId */
          }
        }
        return out;
      },
    },
  };
}
