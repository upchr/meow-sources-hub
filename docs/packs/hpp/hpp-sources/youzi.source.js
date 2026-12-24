export const meta = {
  id: 'youzi.source',
  name: '柚子短剧',
  version: '1.0.1',
  protocol: 1,
  description: '柚子短剧（youzidj.com）：首页五个分区、短剧/AI 成人/魔改/换脸分类分页、搜索、详情与 HLS 播放；多季作品按季拆分条目并各自取分集；播放前自动建立访客账户，并用 900 秒播放 Cookie 交给宿主媒体代理。',
  author: 'community',
  kind: 'source',
  mature: true,
  linkDomains: ['youzidj.com', 'www.youzidj.com', 'youziduanju.com'],
  defaultHeaders: {
    Referer: 'https://youzidj.com/',
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  },
  timeouts: { read: 20, playback: 25 },
};

const SITE = 'https://youzidj.com';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const CATEGORIES = [
  { id: 'dramas', label: 'AI短剧' },
  { id: 'ai-adult', label: 'AI成人' },
  { id: 'ai-face-swap', label: 'AI换脸' },
  {
    id: 'ai-adult/remix',
    label: 'AI魔改',
    children: [],
  },
];
const SECTION_ROUTES = {
  'home:latest': 'dramas',
  'home:series': 'dramas',
  'home:remix': 'ai-adult/remix',
  'home:face': 'ai-face-swap',
};

export default function (hg) {
  const norm = s => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  let accountCookie = '';

  function fail(code, message) {
    throw new hg.PluginError(code, message);
  }

  function absUrl(raw) {
    const s = norm(raw);
    if (!s) return '';
    try {
      return new URL(s, SITE + '/').toString();
    } catch (err) {
      return '';
    }
  }

  function baseHeaders(extra) {
    return Object.assign(
      {
        Accept: 'text/html,application/xhtml+xml,application/json',
        'User-Agent': UA,
        Referer: SITE + '/',
      },
      extra || {}
    );
  }

  function apiHeaders(pageUrl, cookie) {
    const h = {
      Accept: 'application/json, text/plain, */*',
      'Content-Type': 'application/json',
      'User-Agent': UA,
      Origin: SITE,
      Referer: pageUrl || SITE + '/',
    };
    if (cookie) h.Cookie = cookie;
    return h;
  }

  function cookiePairs(res) {
    const out = [];
    const push = raw => {
      const s = norm(raw);
      if (!s) return;
      const pair = s.split(';')[0].trim();
      const eq = pair.indexOf('=');
      if (eq <= 0 || eq === pair.length - 1) return;
      if (out.indexOf(pair) < 0) out.push(pair);
    };
    if (res && Array.isArray(res.setCookies)) {
      for (let i = 0; i < res.setCookies.length; i++) push(res.setCookies[i]);
    }
    if (!out.length && res && res.headers) {
      const joined = norm(res.headers['set-cookie'] || res.headers['Set-Cookie']);
      if (joined) {
        const parts = joined.split(/,(?=\s*[^;,=]+=)/);
        for (let i = 0; i < parts.length; i++) push(parts[i]);
      }
    }
    return out;
  }

  function cookieHeader(res) {
    return cookiePairs(res).join('; ');
  }

  function pathOf(href) {
    const s = norm(href);
    if (!s) return '';
    try {
      const u = new URL(s, SITE + '/');
      const host = u.hostname.toLowerCase().replace(/^www\./, '');
      if (host !== 'youzidj.com' && host !== 'youziduanju.com') return '';
      return u.pathname.replace(/^\/zh-hant(?=\/)/, '');
    } catch (err) {
      return '';
    }
  }

  function itemFromPath(path) {
    const m = String(path || '').match(/^\/(dramas|ai-adult|ai-face-swap)\/([a-z0-9-]+)(?:\/season-(\d+))?\/?$/i);
    if (!m) return null;
    const kind = m[1].toLowerCase();
    const slug = m[2].toLowerCase();
    if (kind === 'ai-adult' && slug === 'remix') return null;
    const season = kind === 'dramas' && m[3] ? Number(m[3]) : 0;
    return {
      id: kind + '/' + slug + (season ? '@s' + season : ''),
      kind: kind,
      slug: slug,
      season: season,
      type: kind === 'dramas' ? 'series' : 'short',
    };
  }

  function parseMediaId(raw) {
    const s = norm(raw).replace(/^\/+|\/+$/g, '');
    const m = s.match(/^(dramas|ai-adult|ai-face-swap)\/([a-z0-9-]+)(?:(?:@s|\/season-)(\d+))?$/i);
    if (!m) return null;
    const kind = m[1].toLowerCase();
    const slug = m[2].toLowerCase();
    if (kind === 'ai-adult' && slug === 'remix') return null;
    const season = kind === 'dramas' && m[3] ? Number(m[3]) : 0;
    return {
      id: kind + '/' + slug + (season ? '@s' + season : ''),
      kind: kind,
      slug: slug,
      season: season,
    };
  }

  function pageOf(cursor) {
    const n = parseInt(cursor || '1', 10);
    return Number.isFinite(n) && n > 0 ? n : 1;
  }

  function listingUrl(route, page, sort) {
    const base = '/' + String(route).replace(/^\/+|\/+$/g, '') + '/';
    const paged = page > 1 ? base + 'page/' + page + '/' : base;
    return paged + (sort ? '?' + sort : '');
  }

  async function fetchText(url, ctx, timeoutMs) {
    const res = await hg.http.fetch({
      url: /^https?:\/\//i.test(url) ? url : SITE + (url.charAt(0) === '/' ? url : '/' + url),
      method: 'GET',
      headers: baseHeaders(),
      responseType: 'text',
      timeoutMs: timeoutMs || 20000,
      retry: 1,
      signal: ctx && ctx.signal,
    });
    if (!res.ok) {
      if (res.status === 404) fail('NOT_FOUND', '内容不存在');
      fail('UPSTREAM_ERROR', '站点返回 ' + res.status);
    }
    return String(res.data == null ? '' : res.data);
  }

  async function fetchDoc(url, ctx, timeoutMs) {
    return hg.html.parse(await fetchText(url, ctx, timeoutMs));
  }

  function cardItems(root) {
    const cards = root.select('article.drama-card');
    const out = [];
    const seen = {};
    for (let i = 0; i < cards.length && out.length < 100; i++) {
      const card = cards[i];
      const links = card.select('a');
      let info = null;
      let anchor = null;
      for (let j = 0; j < links.length; j++) {
        const hit = itemFromPath(pathOf(links[j].attr('href')));
        if (hit) {
          info = hit;
          anchor = links[j];
          break;
        }
      }
      if (!info) continue;

      const titleEl = card.first('.drama-card-title');
      let title = titleEl ? norm(titleEl.attr('title') || titleEl.text()) : '';
      if (!title && anchor) {
        title = norm(anchor.attr('aria-label') || anchor.attr('title') || '');
        title = title.replace(/^查看详情[：:]\s*/, '');
      }
      if (!title) continue;

      // 多季作品在站内是“每季一张卡、同一详情地址”：按标题里的第N季拆成独立条目，
      // 否则去重会把季卡吞掉，详情也只会落到没有分集的总览页。
      if (info.kind === 'dramas' && !info.season) {
        const sm = title.match(/第\s*(\d+)\s*季/);
        if (sm) {
          info.season = Number(sm[1]);
          info.id = 'dramas/' + info.slug + '@s' + info.season;
        }
      }
      if (seen[info.id]) continue;

      const img = card.first('img');
      let cover = '';
      if (img) {
        cover = absUrl(img.attr('src') || img.attr('data-src') || img.attr('data-original') || '');
      }
      if (!cover) {
        const meta = card.first('meta[itemprop="image"]');
        if (meta) cover = absUrl(meta.attr('content') || '');
      }

      const item = { id: info.id, title: title.slice(0, 200), type: info.type };
      if (cover) item.cover = cover;

      const badgeEl = card.first('.home-card-badge') || card.first('.home-card-episodes') || card.first('.home-card-time');
      if (badgeEl) {
        const badge = norm(badgeEl.text());
        if (badge) item.badge = badge.slice(0, 8);
      }

      const tagEls = card.select('.drama-card-tag');
      const tags = [];
      for (let k = 0; k < tagEls.length && tags.length < 8; k++) {
        const tag = norm(tagEls[k].text());
        if (tag && tags.indexOf(tag) < 0) tags.push(tag);
      }
      if (tags.length) item.tags = tags;

      seen[info.id] = true;
      out.push(item);
    }
    return out;
  }

  function hasNext(doc) {
    return doc.select('a[rel="next"]').length > 0;
  }

  async function loadAccount(ctx, force) {
    if (!force && accountCookie) return accountCookie;
    const res = await hg.http.fetch({
      url: SITE + '/api/account/bootstrap',
      method: 'POST',
      headers: apiHeaders(SITE + '/', ''),
      body: { json: {} },
      credentials: 'omit',
      responseType: 'json',
      timeoutMs: 12000,
      retry: 0,
      signal: ctx && ctx.signal,
    });
    if (!res.ok) fail('UPSTREAM_ERROR', '访客账户初始化失败（HTTP ' + res.status + '）');
    const cookie = cookieHeader(res);
    if (!cookie) fail('UPSTREAM_ERROR', '站点没有返回访客凭证');
    accountCookie = cookie;
    return cookie;
  }

  async function playbackRequest(videoId, pageUrl, cookie, ctx) {
    return hg.http.fetch({
      url: SITE + '/api/playback/' + encodeURIComponent(videoId) + '?mode=native',
      method: 'POST',
      headers: apiHeaders(pageUrl, cookie),
      body: { json: {} },
      credentials: 'omit',
      responseType: 'json',
      timeoutMs: 15000,
      retry: 0,
      signal: ctx && ctx.signal,
    });
  }

  function playbackError(res) {
    let data = res.data;
    if (typeof data === 'string') {
      try { data = JSON.parse(data); } catch (err) { data = null; }
    }
    if (data && typeof data === 'object' && data.error) return String(data.error);
    return '播放接口返回 ' + res.status;
  }

  async function nativePlayback(videoId, pageUrl, ctx) {
    let cookie = await loadAccount(ctx, false);
    let res = await playbackRequest(videoId, pageUrl, cookie, ctx);
    if (res.status === 401) {
      cookie = await loadAccount(ctx, true);
      res = await playbackRequest(videoId, pageUrl, cookie, ctx);
    }
    if (!res.ok) fail('UPSTREAM_ERROR', playbackError(res));

    let data = res.data;
    if (typeof data === 'string') {
      try { data = JSON.parse(data); } catch (err) { data = null; }
    }
    if (!data || typeof data !== 'object' || typeof data.url !== 'string' || !data.url) {
      fail('UPSTREAM_CHANGED', '播放接口未返回地址');
    }

    const url = absUrl(data.url);
    if (!/^https:\/\//i.test(url)) fail('UPSTREAM_CHANGED', '播放地址格式异常');
    const mediaCookie = cookieHeader(res);
    const streamCookie = [cookie, mediaCookie].filter(Boolean).join('; ');

    const headers = {
      'User-Agent': UA,
      Referer: pageUrl,
    };
    if (streamCookie) headers.Cookie = streamCookie;

    const stream = {
      url: url,
      kind: 'media',
      format: 'hls',
      label: 'HLS',
      headers: headers,
    };

    const out = { streams: [stream] };
    const sec = Number(data.expires_at);
    const lease = Number(data.nativeDeliveryExpiresAt);
    let expires = Number.isFinite(sec) && sec > 0 ? sec * 1000 : 0;
    if (Number.isFinite(lease) && lease > 0) {
      expires = expires > 0 ? Math.min(expires, lease) : lease;
    }
    if (expires > Date.now()) {
      out.expiresAt = Math.max(Date.now() + 30000, expires - 60000);
    }
    return out;
  }

  function episodePathOf(mediaId, episodeId) {
    const info = parseMediaId(mediaId);
    if (!info) return null;
    if (info.kind !== 'dramas') return '/' + info.kind + '/' + info.slug + '/';
    const m = String(episodeId || '').match(/^s(\d+)e(\d+)$/i);
    if (!m) return null;
    return '/dramas/' + info.slug + '/season-' + m[1] + '/episode-' + m[2] + '/';
  }

  function seasonNumbersOf(doc, info) {
    const out = [];
    if (!info || info.kind !== 'dramas') return out;
    const prefix = '/dramas/' + info.slug + '/season-';
    const links = doc.select('a[href*="/season-"]');
    for (let i = 0; i < links.length; i++) {
      const path = pathOf(links[i].attr('href'));
      if (path.indexOf(prefix) !== 0) continue;
      const m = path.slice(prefix.length).match(/^(\d+)\/?$/);
      if (!m) continue;
      const n = Number(m[1]);
      if (Number.isFinite(n) && n > 0 && out.indexOf(n) < 0) out.push(n);
    }
    out.sort(function (a, b) { return a - b; });
    return out;
  }

  function episodesOf(doc, info, withSeason) {
    const list = [];
    const seen = {};
    if (info.kind === 'dramas') {
      const links = doc.select('a.series-episode-link');
      for (let i = 0; i < links.length; i++) {
        const href = links[i].attr('href') || '';
        const path = pathOf(href);
        const m = path.match(/^\/dramas\/([a-z0-9-]+)\/season-(\d+)\/episode-(\d+)\/?$/i);
        if (!m || m[1].toLowerCase() !== info.slug) continue;
        const season = Number(m[2]);
        const episodeNumber = Number(m[3]);
        const id = 's' + season + 'e' + episodeNumber;
        if (seen[id] || !Number.isFinite(season) || !Number.isFinite(episodeNumber)) continue;
        seen[id] = true;
        const numEl = links[i].first('.series-episode-number');
        const shown = numEl ? norm(numEl.text()) : '';
        list.push({
          id: id,
          index: list.length + 1,
          season: season,
          episodeNumber: episodeNumber,
          label: (withSeason ? '第' + season + '季 ' : '') + '第' + (shown || String(episodeNumber)) + '集',
        });
      }
    } else {
      const player = doc.first('#player');
      if (player && player.attr('data-video')) {
        list.push({ id: 'main', index: 1, episodeNumber: 1, label: '正片' });
      }
    }
    return list;
  }

  function detailCover(doc, info) {
    let img = null;
    if (info.kind === 'dramas') {
      img = doc.first('.series-poster-image') || doc.first('.series-poster img');
    } else {
      img = doc.first('#responsive-player-poster img') || doc.first('.responsive-player-poster img');
    }
    let url = '';
    if (img) url = absUrl(img.attr('src') || img.attr('data-src') || '');
    if (!url) {
      const meta = doc.first('meta[property="og:image"]');
      if (meta) url = absUrl(meta.attr('content') || '');
    }
    return url;
  }

  function detailTags(doc) {
    const scopes = [];
    const context = doc.first('.series-context');
    if (context) scopes.push(context);
    const roots = scopes.length ? scopes : [doc];
    const out = [];
    for (let r = 0; r < roots.length && out.length < 8; r++) {
      const links = roots[r].select('a[href*="/tags/"]');
      for (let i = 0; i < links.length && out.length < 8; i++) {
        const tag = norm(links[i].text());
        if (tag && out.indexOf(tag) < 0) out.push(tag);
      }
    }
    return out.length ? out : undefined;
  }

  async function fetchListing(route, page, ctx) {
    const doc = await fetchDoc(listingUrl(route, page), ctx);
    return {
      items: cardItems(doc),
      next: hasNext(doc) ? String(page + 1) : null,
    };
  }

  return {
    home: {
      async getSections(params, ctx) {
        const doc = await fetchDoc('/', ctx);
        const nodes = doc.select('section.home-section');
        const sections = [];
        for (let i = 0; i < nodes.length && sections.length < 12; i++) {
          const node = nodes[i];
          const heading = node.first('h2') || node.first('h1') || node.first('h3');
          const title = heading ? norm(heading.text()) : '';
          if (!title) continue;
          const items = cardItems(node);
          if (!items.length) continue;
          let id = 'home:' + i;
          let more = false;
          if (title.indexOf('热播') >= 0) id = 'home:hot';
          else if (title.indexOf('上新') >= 0) { id = 'home:latest'; more = true; }
          else if (title.indexOf('连载') >= 0) { id = 'home:series'; more = true; }
          else if (title.indexOf('魔改') >= 0) { id = 'home:remix'; more = true; }
          else if (title.indexOf('换脸') >= 0) { id = 'home:face'; more = true; }
          sections.push({
            id: id,
            title: title.slice(0, 200),
            layout: 'grid',
            imageAspect: 'portrait',
            items: items.slice(0, 24),
            more: more,
          });
        }
        if (!sections.length) fail('UPSTREAM_CHANGED', '首页没有取到内容');
        return { items: sections, next: null };
      },

      async listSection(params, ctx) {
        const id = String((params && params.sectionId) || '');
        const route = SECTION_ROUTES[id] || (id === 'home:hot' ? 'dramas' : '');
        if (!route) return { items: [], next: null };
        const page = pageOf(params && params.cursor);
        return fetchListing(route, page, ctx);
      },
    },

    catalog: {
      async getCategories(params, ctx) {
        return CATEGORIES.map(function (c) {
          const copy = { id: c.id, label: c.label };
          if (c.children) copy.children = c.children.slice();
          return copy;
        });
      },

      async list(params, ctx) {
        const categoryId = String((params && params.categoryId) || 'dramas');
        const allowed = { dramas: true, 'ai-adult': true, 'ai-adult/remix': true, 'ai-face-swap': true };
        if (!allowed[categoryId]) fail('INVALID_ARGUMENT', '分类不存在');
        const page = pageOf(params && params.cursor);
        return fetchListing(categoryId, page, ctx);
      },
    },

    search: {
      async search(params, ctx) {
        const q = norm(params && params.query).slice(0, 100);
        if (!q) return { items: [], next: null };
        const page = pageOf(params && params.cursor);
        const url = '/search/?q=' + encodeURIComponent(q) + (page > 1 ? '&page=' + page : '');
        const doc = await fetchDoc(url, ctx);
        return {
          items: cardItems(doc),
          next: hasNext(doc) ? String(page + 1) : null,
        };
      },
    },

    media: {
      async getDetail(params, ctx) {
        const rawId = String((params && params.id) || '').trim();
        const info = parseMediaId(rawId);
        if (!info) fail('INVALID_ARGUMENT', '作品 ID 不合法');

        let pagePath = '/' + info.kind + '/' + info.slug + '/';
        if (info.kind === 'dramas' && info.season) pagePath = '/dramas/' + info.slug + '/season-' + info.season + '/';
        const doc = await fetchDoc(pagePath, ctx);
        const h1 = doc.first('h1');
        let title = h1 ? norm(h1.text()) : '';
        if (!title) {
          const og = doc.first('meta[property="og:title"]');
          if (og) title = norm(og.attr('content') || '');
        }
        if (!title) fail('UPSTREAM_CHANGED', '详情页没有标题');

        const cover = detailCover(doc, info);
        const detail = {
          id: info.id,
          title: title.slice(0, 200),
          type: info.kind === 'dramas' ? 'series' : 'short',
        };
        if (cover) {
          detail.cover = cover;
          detail.backdrop = cover;
        }

        const synopsis = doc.first('[data-drama-synopsis]');
        const metaDesc = doc.first('meta[name="description"]');
        let description = '';
        if (synopsis) description = norm(synopsis.text());
        if (!description && metaDesc) description = norm(metaDesc.attr('content') || '');
        if (description) detail.description = description.slice(0, 5000);

        const tags = detailTags(doc);
        if (tags) detail.tags = tags;

        let episodes = episodesOf(doc, info, false);
        if (!episodes.length && info.kind === 'dramas' && !info.season) {
          const seasons = seasonNumbersOf(doc, info);
          const merged = [];
          const seenEp = {};
          for (let i = 0; i < seasons.length; i++) {
            try {
              const seasonDoc = await fetchDoc('/dramas/' + info.slug + '/season-' + seasons[i] + '/', ctx);
              const rows = episodesOf(seasonDoc, info, true);
              for (let j = 0; j < rows.length; j++) {
                if (seenEp[rows[j].id]) continue;
                seenEp[rows[j].id] = true;
                merged.push(rows[j]);
              }
            } catch (err) {
              if (err && err.code === 'CANCELLED') throw err;
            }
          }
          merged.sort(function (a, b) {
            return (a.season - b.season) || (a.episodeNumber - b.episodeNumber);
          });
          for (let i = 0; i < merged.length; i++) merged[i].index = i + 1;
          episodes = merged;
        }
        if (!episodes.length) fail('UPSTREAM_CHANGED', '详情页没有可播分集');
        detail.playlists = [
          { id: 'main', label: '主线路', kind: 'main', episodes: episodes },
        ];
        detail.episodeCount = episodes.length;
        detail.totalEpisodes = episodes.length;
        detail.entryEpisodeId = episodes[0].id;
        return detail;
      },

      async resolvePlayback(params, ctx) {
        const mediaId = String((params && params.mediaId) || '').trim();
        const info = parseMediaId(mediaId);
        if (!info) fail('INVALID_ARGUMENT', '作品 ID 不合法');

        let episodeId = String((params && params.episodeId) || '').trim();
        if (info.kind === 'dramas' && !episodeId) episodeId = 's' + (info.season || 1) + 'e1';
        const fp = episodePathOf(mediaId, episodeId);
        if (!fp) fail('INVALID_ARGUMENT', '分集 ID 不合法');

        const pageUrl = SITE + fp;
        const doc = await fetchDoc(fp, ctx);
        const player = doc.first('#player');
        if (!player) fail('UPSTREAM_CHANGED', '播放页没有播放器');
        const videoId = norm(player.attr('data-video') || '');
        if (!/^[a-z0-9-]{8,}$/i.test(videoId)) fail('UPSTREAM_CHANGED', '播放页没有视频编号');

        const out = await nativePlayback(videoId, pageUrl, ctx);
        if (info.kind === 'dramas') {
          const m = String(episodeId).match(/^s\d+e(\d+)$/i);
          const label = m ? '第' + m[1] + '集' : '正片';
          if (out.streams && out.streams[0]) out.streams[0].label = label;
        }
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
        if (host !== 'youzidj.com' && host !== 'youziduanju.com') return null;
        const path = u.pathname.replace(/^\/zh-hant(?=\/)/, '');
        const ep = path.match(/^\/dramas\/([a-z0-9-]+)\/season-(\d+)\/episode-(\d+)\/?$/i);
        if (ep) {
          return {
            mediaId: 'dramas/' + ep[1].toLowerCase() + '@s' + Number(ep[2]),
            episodeId: 's' + Number(ep[2]) + 'e' + Number(ep[3]),
          };
        }
        const season = path.match(/^\/dramas\/([a-z0-9-]+)\/season-(\d+)\/?$/i);
        if (season) {
          return { mediaId: 'dramas/' + season[1].toLowerCase() + '@s' + Number(season[2]) };
        }
        const detail = path.match(/^\/dramas\/([a-z0-9-]+)\/?$/i);
        if (detail) return { mediaId: 'dramas/' + detail[1].toLowerCase() };
        const single = path.match(/^\/(ai-adult|ai-face-swap)\/([a-z0-9-]+)(?:\/watch\/[a-z0-9-]+\/?)?\/?$/i);
        if (single && !(single[1].toLowerCase() === 'ai-adult' && single[2].toLowerCase() === 'remix')) {
          return { mediaId: single[1].toLowerCase() + '/' + single[2].toLowerCase(), episodeId: 'main' };
        }
        return null;
      },
    },
  };
}
