// HPP 插件：桃果（lujj31.buzz）——MacCMS 模板站
// 站点关掉了 api.php 的 JSON 采集接口（返回 "closed"），改用：
//   列表  /index.php/ajax/data?mid=1&tid=&page=N&limit=20
//   详情  /index.php/vod/detail/id/<id>.html
//   播放  /index.php/vod/play/id/<id>/sid/<sid>/nid/<nid>.html 里的 player_aaaa
//   搜索  /index.php/ajax/suggest?mid=1&wd=<关键词>
// 参考 guoapp 的 duanjuProviderCatalog（ID: taoguo, Kind: maccms）。
export const meta = {
  id: 'taoguo',
  name: '桃果',
  version: '0.1.4',
  protocol: 1,
  description: '桃果（lujj31.buzz）：MacCMS 页面站，分类、列表、搜索、详情与 m3u8 直连播放。',
  author: 'lionlee0724',
  kind: 'source',
  mature: true,
  linkDomains: ['lujj31.buzz', 'www.lujj31.buzz'],
  defaultHeaders: {
    Referer: 'https://lujj31.buzz/',
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  },
  timeouts: { read: 20, playback: 30 },
};

const SITE = 'https://lujj31.buzz';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const DETAIL_RE = /\/vod\/detail\/id\/(\d+)\.html/;
const PLAY_RE = /^(?:\/index\.php)?\/vod\/play\/id\/(\d+)\/sid\/(\d+)\/nid\/(\d+)\.html$/;
const PLAY_RE_ALT = /^(?:\/index\.php)?\/vodplay\/(\d+)-(\d+)-(\d+)\.html$/;

function durationSec(text) {
  const m = /^(\d{1,3}):([0-5]\d)(?::([0-5]\d))?$/.exec(String(text || '').trim());
  if (!m) return undefined;
  return m[3] === undefined ? Number(m[1]) * 60 + Number(m[2])
    : Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}

function clockBadge(seconds) {
  if (!Number.isSafeInteger(seconds) || seconds <= 0) return '';
  const h = Math.floor(seconds / 3600);
  if (h > 99) return seconds <= 9999999 ? seconds + '秒' : '';
  const mm = String(Math.floor(seconds / 60) % 60).padStart(2, '0');
  return (h ? h + ':' : '') + mm + ':' + String(seconds % 60).padStart(2, '0');
}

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

function setCardBadge(item, label) {
  if (!label) return;
  if (item.badge && item.badge !== label && !(item.tags || []).includes(item.badge)) {
    item.tags = [item.badge].concat(item.tags || []).slice(0, 20);
  }
  item.badge = label;
}

export default function (hg) {
  function origin() {
    const cur = hg.endpoint && hg.endpoint.current;
    const selected = cur && typeof cur.url === 'string' && cur.url.replace(/\/$/, '');
    return !selected || selected.toLowerCase() === 'https://www.lujj31.buzz' ? SITE : selected;
  }

  function fail(code, message, extra) {
    throw new hg.PluginError(code, message, extra);
  }

  function str(v) {
    return typeof v === 'string' ? v.trim() : '';
  }

  function num(v) {
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  }

  const TITLE_JUNK = /^(?:在线播放|播放列表|播放地址|剧情介绍|内容介绍|猜你喜欢|相关推荐|下载地址|高速下载|影片信息|资源名称|百度云|迅雷下载)$/;

  function cleanTitle(raw) {
    let t = str(raw).replace(/\s+/g, ' ')
      .replace(/^(?:资源名称|影片名称|片名|标题|名称)\s*[：:]\s*/, '')
      .replace(/(?:高清完整版|完整版|高清版|高清)?(?:免费在线观看|在线观看|在线播放|在线收看|迅雷下载|详情介绍|剧情介绍|播放地址|下载)/g, '')
      .replace(/^[《【\[]\s*/, '')
      .replace(/\s*[》】\]]$/, '')
      .replace(/^[：:，,\-–—\s]+/, '')
      .replace(/[：:，,\-–—\s]+$/, '')
      .trim();
    // 尾部「-站点名」（不含数字、长度 ≤8）切掉，`START-582` 这类编号不动
    const cut = t.match(/^(.*[^-_|])[-_|]([^\d\s-_|]{2,8})$/);
    if (cut) t = cut[1].trim();
    return t;
  }

  // 片名候选按可靠性排序：<h1> → <h3> → meta keywords 首段 → og:title → <title>
  function pickTitle(doc, id) {
    const cands = [];
    const h1 = doc.first('h1');
    if (h1) cands.push(h1.text());
    const h3 = doc.first('h3');
    if (h3) cands.push(h3.text());
    const kw = doc.first('meta[name="keywords"]');
    if (kw) cands.push(str(kw.attr('content')).split(/[,，]/)[0]);
    const og = doc.first('meta[property="og:title"]');
    if (og) cands.push(og.attr('content'));
    const tt = doc.first('title');
    if (tt) {
      const raw = str(tt.text());
      cands.push(raw.split(/[ ]+[-|_][ ]+/)[0] || raw);
    }
    for (const raw of cands) {
      const t = cleanTitle(raw);
      if (t.length >= 2 && !TITLE_JUNK.test(t)) return t;
    }
    return id;
  }

  function checkCancelled(ctx, error) {
    if (error && error.code === 'CANCELLED') throw error;
    if (ctx && ctx.signal && ctx.signal.aborted) fail('CANCELLED', '请求已取消');
  }

  // 只在列表传输故障或数据格式变化时使用本站公开列表，不重试权限、限流、取消。
  function mayUseWeb(error) {
    return error && ['NETWORK', 'NETWORK_ERROR', 'TIMEOUT', 'ECONNRESET', 'UND_ERR_CONNECT_TIMEOUT',
      'UPSTREAM_CHANGED'].includes(error.code);
  }

  async function fetchText(path, ctx, expectJson, listRead) {
    checkCancelled(ctx);
    const url = path.startsWith('http') ? path : origin() + path;
    const res = await hg.http.fetch({
      url,
      headers: {
        'User-Agent': UA, Referer: origin() + '/',
        Accept: expectJson ? 'application/json, text/plain, */*' : 'text/html,application/xhtml+xml',
      },
      responseType: 'text', timeoutMs: listRead ? 8000 : 18000, retry: listRead ? 0 : 1,
      signal: ctx && ctx.signal,
    });
    checkCancelled(ctx);
    if (res.status === 404) fail('NOT_FOUND', '内容不存在或已下架');
    if (!res.ok) fail(res.status === 429 ? 'RATE_LIMITED' : 'UPSTREAM_ERROR', '站点返回 ' + res.status);
    if (listRead && !expectJson && res.url) {
      const actual = new URL(res.url), wanted = new URL(url);
      if (actual.origin !== wanted.origin || actual.pathname !== wanted.pathname) {
        fail('UPSTREAM_CHANGED', '站点返回了其他栏目的页面');
      }
    }
    return res.data;
  }

  async function fetchJson(path, ctx) {
    const text = str(await fetchText(path, ctx, true, true));
    try { return JSON.parse(text); }
    catch (_) { fail('UPSTREAM_CHANGED', '接口没有返回列表数据'); }
  }

  function absUrl(href) {
    const raw = str(href);
    if (!raw) return '';
    if (/^https?:\/\//i.test(raw)) return raw;
    if (raw.startsWith('//')) return 'https:' + raw;
    return raw.startsWith('/') ? origin() + raw : origin() + '/' + raw;
  }

  function toItem(row) {
    const id = str(row.vod_id) || String(num(row.vod_id) || '');
    const title = str(row.vod_name);
    if (!id || !title) return null;
    const item = { id, title, type: 'movie' };
    const cover = absUrl(row.vod_pic);
    if (cover) item.cover = cover;
    const remark = str(row.vod_remarks);
    if (remark) item.badge = remark.slice(0, 8);
    const total = cardCount(row.vod_total), serial = cardCount(row.vod_serial);
    const hint = /^(?:第|更新至|更至)\s*([1-9]\d{0,4})\s*集$/.exec(remark);
    const progress = Math.max(serial, hint ? Number(hint[1]) : 0);
    if (total > 1 && total >= progress) {
      item.type = 'series'; item.totalEpisodes = total;
      setCardBadge(item, countBadge('共', total));
    } else if (progress > 1) {
      item.type = 'series'; item.episodeCount = progress;
      setCardBadge(item, countBadge('更至', progress));
    } else if (total === 1 && String(row.vod_isend) === '1' && !/集/.test(remark)) {
      const sec = durationSec(row.vod_duration);
      if (sec) { item.durationSec = sec; setCardBadge(item, clockBadge(sec)); }
    }
    const pub = num(row.vod_time);
    if (pub) item.publishedAt = pub > 1e12 ? pub : pub * 1000;
    return item;
  }

  function itemsOf(rows) {
    const out = [];
    const seen = new Set();
    for (const row of rows || []) {
      const item = toItem(row);
      if (!item || seen.has(item.id)) continue;
      seen.add(item.id);
      out.push(item);
    }
    return out;
  }

  async function ajaxList(tid, page, ctx) {
    const data = await fetchJson(
      `/index.php/ajax/data?mid=1&tid=${encodeURIComponent(tid || '')}&page=${page}&limit=24`,
      ctx,
    );
    if (!Array.isArray(data && data.list)) fail('UPSTREAM_CHANGED', '接口缺少列表');
    const list = data.list;
    const pageCount = num(data && data.pagecount) || 0;
    return { items: itemsOf(list), next: list.length && pageCount > page ? String(page + 1) : null };
  }

  // 首页导航里的真实分类：名称取 <a> 文本，id 用作列表页的 tid
  let catsCache = null;
  function categoriesOf(doc) {
    const list = [];
    const loose = [];
    const seen = new Set();
    const bad = /^(更多|全部|首页|排行|热播|最新|查看更多|查看更多视频|下载|APP|手机版)$/;
    const selfHost = (origin().match(/^https?:\/\/([^/]+)/) || [])[1] || '';
    // 站内导航：/vod/type/id/<tid>.html 与 /vodtype/<tid>.html 带真实分类名；/vod/show/id/<tid>.html、/vodshow/<tid>-… 是同一批分类
    for (const a of doc.select('a')) {
      const href = str(a.attr('href'));
      const hrefHost = (href.match(/^https?:\/\/([^/]+)/) || [])[1];
      if (hrefHost && selfHost && hrefHost !== selfHost) continue;
      const m = href.match(/\/vod\/type\/id\/(\d+)\.html/) || href.match(/\/vodtype\/(\d+)\.html/) || href.match(/\/vod\/show\/id\/(\d+)\.html/) || href.match(/\/vodshow\/(\d+)[-.].*\.html/);
      if (!m || seen.has(m[1])) continue;
      const label = str(a.text()).replace(/\s+/g, '');
      if (!label || label.length > 10) continue;
      seen.add(m[1]);
      (bad.test(label) ? loose : list).push({ id: m[1], label });
    }
    const out = list.length ? list : loose;
    if (!out.length) fail('UPSTREAM_CHANGED', '网页没有可识别的分类');
    const result = out.slice(0, 20);
    catsCache = { at: Date.now(), origin: origin(), list: result };
    return result;
  }

  async function webDoc(path, ctx) {
    return hg.html.parse(str(await fetchText(path, ctx, false, true)));
  }

  async function readCategories(ctx) {
    checkCancelled(ctx);
    if (catsCache && catsCache.origin === origin() && Date.now() - catsCache.at < 600000) return catsCache.list;
    return categoriesOf(await webDoc('/', ctx));
  }

  function webItems(grid) {
    const items = [], seen = new Set(), base = new URL(origin());
    if (!grid) return items;
    for (const card of grid.select('li.stui-vodlist__item')) {
      const link = card.first('a.stui-vodlist__thumb');
      if (!link) continue;
      let u;
      try { u = new URL(link.attr('href'), base); } catch (_) { continue; }
      const m = /^\/(?:index\.php\/)?vod\/detail\/id\/(\d+)\.html$/.exec(u.pathname);
      if (u.origin !== base.origin || u.username || u.password || !m || seen.has(m[1])) continue;
      const heading = card.first('.stui-vodlist__title');
      const title = str(heading && heading.text()) || str(link.attr('title'));
      if (!title) continue;
      const cover = absUrl(link.attr('data-original') || link.attr('data-src'));
      items.push({ id: m[1], title, type: 'movie', ...(cover ? { cover } : {}) });
      seen.add(m[1]);
      if (items.length === 100) break;
    }
    return items;
  }

  function latestWeb(doc) {
    const grids = doc.select('ul.stui-vodlist');
    if (grids.length !== 1 || !doc.select('h3.title').some(h => /^最新(?:视频|影片|更新)$/.test(str(h.text())))) {
      fail('UPSTREAM_CHANGED', '网页没有可识别的最新列表');
    }
    const items = webItems(grids[0]);
    if (!items.length) fail('UPSTREAM_CHANGED', '网页列表没有作品');
    return { items, next: null };
  }

  async function webCategory(tid, page, ctx) {
    const prefix = '/index.php/vod/type/id/' + tid;
    const doc = await webDoc(prefix + (page === 1 ? '' : '/page/' + page) + '.html', ctx);
    const grids = doc.select('ul.stui-vodlist');
    if (grids.length !== 1) fail('UPSTREAM_CHANGED', '未识别分类列表');
    const items = webItems(grids[0]);
    if (!items.length) fail('UPSTREAM_CHANGED', '分类列表没有作品');
    const nextPath = prefix + '/page/' + (page + 1) + '.html';
    const base = new URL(origin());
    const next = doc.select('a[href]').some(a => {
      if (!/^(?:下(?:一)?[页頁]|next)$/i.test(str(a.text())) && a.attr('rel') !== 'next') return false;
      try {
        const u = new URL(a.attr('href'), base);
        return u.origin === base.origin && !u.username && !u.password && u.pathname === nextPath && !u.search;
      } catch (_) { return false; }
    });
    return { items, next: next ? 'web:' + tid + ':' + (page + 1) : null };
  }

  async function listPage(tid, cursor, ctx) {
    if (tid && !/^[1-9]\d{0,8}$/.test(tid)) fail('INVALID_ARGUMENT', '分类 ID 无效');
    const web = /^web:([1-9]\d{0,8}):([1-9]\d{0,7})$/.exec(cursor);
    if (web && tid === web[1]) return webCategory(tid, Number(web[2]), ctx);
    if (cursor && !/^[1-9]\d{0,7}$/.test(cursor)) fail('INVALID_ARGUMENT', '分类游标无效');
    const page = Number(cursor || 1);
    try { return await ajaxList(tid, page, ctx); }
    catch (error) {
      checkCancelled(ctx, error);
      // API 每页 10 项，网页每页 16 项。第二页起绝不跨来源续页。
      if (page !== 1 || !mayUseWeb(error)) throw error;
      return tid ? webCategory(tid, 1, ctx) : latestWeb(await webDoc('/', ctx));
    }
  }

  return {
    endpoints: { list() { return [{ id: 'main', label: '主站', url: SITE }]; } },

    home: {
      async getSections(params, ctx) {
        const [data, web] = await Promise.allSettled([ajaxList('', 1, ctx), webDoc('/', ctx)]);
        if (data.status === 'rejected') {
          checkCancelled(ctx, data.reason);
          if (!mayUseWeb(data.reason)) throw data.reason;
        }
        if (web.status === 'rejected') checkCancelled(ctx, web.reason);
        const apiOK = data.status === 'fulfilled' && data.value.items.length > 0;
        if (!apiOK && web.status === 'rejected') throw web.reason;
        const latest = apiOK ? data.value : latestWeb(web.value);
        const sections = [{ id: 'latest', title: '最新', layout: 'grid', items: latest.items, more: !!latest.next }];
        if (apiOK && web.status === 'fulfilled') {
          let cats = [];
          try { cats = categoriesOf(web.value); } catch (error) { checkCancelled(ctx, error); }
          const rows = await Promise.all(cats.slice(0, 2).map(async cat => {
            try {
              const page = await listPage(cat.id, '', ctx);
              return page.items.length ? { id: 'tid:' + cat.id, title: cat.label, layout: 'row',
                items: page.items, more: !!page.next } : null;
            } catch (error) { checkCancelled(ctx, error); return null; }
          }));
          sections.push(...rows.filter(Boolean));
        }
        checkCancelled(ctx);
        return { items: sections, next: null };
      },
      listSection(params, ctx) {
        const id = str(params.sectionId), m = /^tid:([1-9]\d{0,8})$/.exec(id);
        if (id !== 'latest' && !m) fail('INVALID_ARGUMENT', '分区 ID 无效');
        return listPage(m ? m[1] : '', str(params.cursor), ctx);
      },
    },

    catalog: {
      async getCategories(params, ctx) {
        return readCategories(ctx);
      },

      async list(params, ctx) {
        const tid = str(params && params.categoryId);
        return listPage(tid, str(params && params.cursor), ctx);
      },
    },

    search: {
      async search(params, ctx) {
        const q = str(params && params.query);
        if (!q) return { items: [], next: null };
        const data = await fetchJson('/index.php/ajax/suggest?mid=1&wd=' + encodeURIComponent(q), ctx);
        const rows = Array.isArray(data && data.list) ? data.list : [];
        const items = [];
        for (const row of rows) {
          const id = str(row.id) || String(num(row.id) || '');
          const title = str(row.name);
          if (!id || !title) continue;
          const item = { id, title, type: 'movie' };
          const cover = absUrl(row.pic);
          if (cover) item.cover = cover;
          items.push(item);
        }
        return { items, next: null };
      },
    },

    media: {
      async getDetail(params, ctx) {
        const id = str(params && params.id);
        if (!id) fail('INVALID_ARGUMENT', '缺少作品 ID');
        let html = '';
        try {
          html = str(await fetchText('/index.php/vod/detail/id/' + encodeURIComponent(id) + '.html', ctx, false));
        } catch (error) {
          if (!error || error.code !== 'NOT_FOUND') throw error;
        }
        if (!html) {
          html = str(await fetchText('/voddetail/' + encodeURIComponent(id) + '.html', ctx, false));
        }
        const doc = hg.html.parse(html);
        const title = pickTitle(doc, id);
        let cover = '';
        const coverEl = doc.first('meta[property="og:image"]');
        if (coverEl) cover = absUrl(coverEl.attr('content'));
        if (!cover) {
          for (const sel of ['img.lazyload', '.detail img', '.pic img', '.poster img', 'img']) {
            const el = doc.first(sel);
            const v = el && (el.attr('data-original') || el.attr('data-src') || el.attr('src'));
            if (v) { cover = absUrl(v); break; }
          }
        }
        const descEl = doc.first('.content') || doc.first('.desc') || doc.first('meta[name="description"]');
        const desc = descEl ? str(descEl.attr && descEl.tag === 'meta' ? descEl.attr('content') : descEl.text()) : '';

        const groups = new Map();
        const baseUrl = new URL(origin());
        for (const a of doc.select('a[href]')) {
          let link;
          try { link = new URL(a.attr('href'), baseUrl); } catch { continue; }
          if (!/^https?:$/.test(link.protocol) || link.host !== baseUrl.host || link.username || link.password) continue;
          const primary = link.pathname.match(PLAY_RE);
          const m = primary || link.pathname.match(PLAY_RE_ALT);
          if (!m || m[1] !== id) continue;
          const sid = m[2], nid = m[3];
          if (!groups.has(sid)) groups.set(sid, new Map());
          const line = groups.get(sid);
          const label = str(a.text()).replace(/\s+/g, ' ');
          // 同一集的“立即播放”按钮和剧集目录可能同时存在。保留首次的稳定 ID，采用目录中的集名。
          const rank = !label || /^(?:(?:立即|在线|点击|开始)?(?:播放|观看)|点播|play(?: now)?)$/i.test(label) ? 0
            : /^(?:第\s*)?\d+(?:\.\d+)?(?:\s*[集话期])?$/.test(label) ? 2 : 1;
          const old = line.get(nid);
          if (old) {
            if (rank > old.rank) { old.label = label; old.rank = rank; }
            continue;
          }
          line.set(nid, { id: (primary ? 'p:' : 'v:') + id + '-' + sid + '-' + nid,
            episodeNumber: num(nid), label: rank ? label : ('第 ' + nid + ' 集'), rank });
        }
        if (!groups.size) fail('UPSTREAM_CHANGED', '未解析到当前作品的分集');
        const playlists = [];
        const rows = [];
        for (const [sid, line] of groups) {
          const episodes = Array.from(line.values(), (e, i) => ({
            id: e.id, index: i + 1, episodeNumber: e.episodeNumber, label: e.label,
          }));
          rows.push({ sid, episodes });
        }

        // 集数多的线路（完整片源）排前面：只有 1 集的小线路常见于预告或已失效的旧源
        rows.sort((a, b) => b.episodes.length - a.episodes.length);
        rows.forEach((row, i) => {
          playlists.push({ id: row.sid, label: '线路 ' + (i + 1), episodes: row.episodes });
        });
        return {
          id,
          title,
          type: playlists[0].episodes.length > 1 ? 'series' : 'movie',
          ...(cover ? { cover } : {}),
          ...(desc ? { description: desc.slice(0, 2000) } : {}),
          playlists,
        };
      },

      async resolvePlayback(params, ctx) {
        const episodeId = str(params && params.episodeId);
        const alt = episodeId.startsWith('v:');
        const raw = alt ? episodeId.slice(2) : episodeId.replace(/^p:/, '');
        const m = raw.match(/^(\d+)-(\d+)-(\d+)$/);
        if (!m || m[1] !== str(params.mediaId) ||
            (params.playlistId != null && String(params.playlistId) !== m[2])) {
          fail('INVALID_ARGUMENT', '分集与所选作品或线路不匹配');
        }
        const path = alt
          ? '/vodplay/' + m[1] + '-' + m[2] + '-' + m[3] + '.html'
          : '/index.php/vod/play/id/' + m[1] + '/sid/' + m[2] + '/nid/' + m[3] + '.html';
        const html = str(await fetchText(path, ctx, false));
        const cfg = html.match(/player_[a-z]+\s*=\s*(\{[\s\S]*?\})\s*<\/script>/);
        if (!cfg) fail('UPSTREAM_CHANGED', '未找到播放配置');
        let obj;
        try { obj = JSON.parse(cfg[1]); } catch (_) { fail('UPSTREAM_CHANGED', '播放配置不是有效 JSON'); }
        let url = str(obj.url);
        if (!url) fail('UPSTREAM_CHANGED', '播放配置没有地址');
        const encrypt = num(obj.encrypt) || 0;
        if (encrypt === 1) {
          try { url = hg.codec.utf8Decode(hg.codec.base64Decode(url)); } catch (_) { /* 保持原值 */ }
        }
        if (!/^https?:\/\//i.test(url)) fail('UPSTREAM_CHANGED', '播放地址不可用');
        return {
          streams: [{
            url,
            kind: 'media',
            format: /\.m3u8(\?|$)/i.test(url) ? 'hls' : 'progressive',
            headers: { Referer: origin() + '/', 'User-Agent': UA },
          }],
        };
      },

      matchUrl(params) {
        const raw = str(params && params.url);
        const m = raw.match(DETAIL_RE);
        return m ? { mediaId: m[1] } : null;
      },
    },
  };
}
