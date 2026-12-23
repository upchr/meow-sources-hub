// HPP 插件：柠果（toptv15.cyou）——MacCMS 模板站
// 站点关掉了 api.php 的 JSON 采集接口（返回 "closed"），改用：
//   列表  /index.php/ajax/data?mid=1&tid=&page=N&limit=20
//   详情  /index.php/vod/detail/id/<id>.html
//   播放  /index.php/vod/play/id/<id>/sid/<sid>/nid/<nid>.html 里的 player_aaaa
//   搜索  /index.php/ajax/suggest?mid=1&wd=<关键词>
// 参考 guoapp 的 duanjuProviderCatalog（ID: ningguo, Kind: maccms）。
export const meta = {
  id: 'ningguo',
  name: '柠果',
  version: '0.1.6',
  protocol: 1,
  description: '柠果（toptv15.cyou）：MacCMS 页面站，分类、列表、搜索、详情与 m3u8 直连播放。',
  author: 'lionlee0724',
  kind: 'source',
  mature: true,
  linkDomains: ['toptv15.cyou', 'www.toptv15.cyou'],
  defaultHeaders: {
    Referer: 'https://toptv15.cyou/',
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  },
  timeouts: { read: 20, playback: 30 },
};

const SITE = 'https://toptv15.cyou';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const DETAIL_RE = /\/vod\/detail\/id\/(\d+)\.html/;
const PLAY_RE = /^(?:\/index\.php)?\/vod\/play\/id\/(\d+)\/sid\/(\d+)\/nid\/(\d+)\.html$/;
const PLAY_RE_ALT = /^(?:\/index\.php)?\/vodplay\/(\d+)-(\d+)-(\d+)\.html$/;

export default function (hg) {
  function origin() {
    const cur = hg.endpoint && hg.endpoint.current;
    if (cur && typeof cur.url === 'string' && cur.url) return cur.url.replace(/\/$/, '');
    return SITE;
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

  async function fetchText(path, ctx, expectJson) {
    const res = await hg.http.fetch({
      url: path.startsWith('http') ? path : origin() + path,
      headers: {
        'User-Agent': UA,
        Referer: origin() + '/',
        Accept: expectJson ? 'application/json, text/plain, */*' : 'text/html,application/xhtml+xml',
      },
      responseType: expectJson ? 'json' : 'text',
      timeoutMs: 18000,
      retry: 1,
      signal: ctx && ctx.signal,
    });
    if (res.status === 404) fail('NOT_FOUND', '内容不存在或已下架');
    if (!res.ok) fail(res.status === 429 ? 'RATE_LIMITED' : 'UPSTREAM_ERROR', '站点返回 ' + res.status);
    return res.data;
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  // 站点偶发返回「检测中 / 跳转中」的 JS 挑战页（HTTP 200 + HTML），等一会儿换会话重取
  async function fetchJson(path, ctx) {
    let lastText = '';
    for (let attempt = 0; attempt < 4; attempt += 1) {
      let text = '';
      try {
        text = str(await fetchText(path, ctx, false));
      } catch (error) {
        // 连接被重置、超时同样纳入重试；4 次仍失败才抛出
        if (attempt >= 3) throw error;
        await sleep(1500 + attempt * 1500);
        continue;
      }
      lastText = text;
      const first = text.charAt(0);
      if (first === '{' || first === '[') {
        try { return JSON.parse(text); } catch (error) { fail('UPSTREAM_CHANGED', '接口返回的不是有效 JSON'); }
      }
      if (attempt < 3) await sleep(1500 + attempt * 1500);
    }
    const hint = lastText.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40);
    fail('UPSTREAM_ERROR', hint ? '站点返回验证页：' + hint : '接口无响应');
  }

  // 图床 img.uyjthen.com 的证书 CN 与主机名不符，HTTPS 一律 ERR_TLS_CERT_ALTNAME_INVALID；
  // 同一路径走 HTTP 正常返回 image/jpeg。站点自身是 HTTPS，封面单独降级到 http。
  function downgradeImageHost(url) {
    return String(url).replace(/^https:\/\/img\.uyjthen\.com\//i, 'http://img.uyjthen.com/');
  }

  function absUrl(href) {
    const raw = str(href);
    if (!raw) return '';
    if (/^https?:\/\//i.test(raw)) return downgradeImageHost(raw);
    if (raw.startsWith('//')) return downgradeImageHost('https:' + raw);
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
    const list = Array.isArray(data && data.list) ? data.list : [];
    const pageCount = num(data && data.pagecount) || 0;
    return { items: itemsOf(list), next: pageCount > page ? String(page + 1) : null };
  }

  function pageCards(root) {
    const rows = [], seen = new Set();
    for (const a of root.select('a')) {
      const href = str(a.attr('href'));
      const m = href.match(/\/voddetail\/(\d+)\.html/) || href.match(/\/vod\/(?:detail|play)\/id\/(\d+)/);
      const img = a.first('img');
      if (!m || !img || seen.has(m[1])) continue;
      const title = str(a.attr('title')) || str(img.attr('alt')) || str(a.text());
      if (!title) continue;
      seen.add(m[1]);
      rows.push({ vod_id: m[1], vod_name: title, vod_pic: img.attr('data-original') || img.attr('data-src') || img.attr('src') });
    }
    return itemsOf(rows);
  }
  function localPath(href) {
    try { const u = new URL(href, origin() + '/'); return u.origin === new URL(origin()).origin ? u.pathname + u.search : ''; } catch (_) { return ''; }
  }
  async function pageList(path, ctx) {
    const doc = hg.html.parse(str(await fetchText(path, ctx, false)));
    const items = pageCards(doc);
    const link = doc.select('a').find(a => /^(?:下(?:一)?[页頁]|Next)\s*[>»›]?$/i.test(str(a.text())) || a.attr('rel') === 'next');
    const next = link ? localPath(link.attr('href')) : '';
    return { items, next: items.length && next && next !== path ? next : null };
  }

  // 首页导航里的真实分类：名称取 <a> 文本，id 用作列表页的 tid
  let catsCache = null;
  async function readCategories(ctx) {
    if (catsCache && Date.now() - catsCache.at < 600000) return catsCache.list;
    const html = str(await fetchText('/', ctx, false));
    const doc = hg.html.parse(html);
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
    const result = out.length ? out.slice(0, 20) : [{ id: '1', label: '电影' }, { id: '2', label: '剧集' }];
    catsCache = { at: Date.now(), list: result };
    return result;
  }

  return {
    endpoints: { list() { return [{ id: 'main', label: '主站', url: SITE }]; } },

    home: {
      async getSections(params, ctx) {
        const doc = hg.html.parse(str(await fetchText('/', ctx, false)));
        const sections = [];
        for (const block of doc.select('.vod-box')) {
          const head = block.first('.type-title > span');
          const title = str(head && head.text()), items = pageCards(block);
          const link = block.first('.type-title a'), path = link && localPath(link.attr('href'));
          if (title && items.length) sections.push({ id: title === '最新更新' ? 'latest' : 'recommended', title, layout: 'grid', items, more: !!path });
        }
        if (!sections.length) fail('UPSTREAM_CHANGED', '首页没有可识别的视频分区');
        return { items: sections, next: null };
      },
      async listSection(params, ctx) {
        if (params.cursor) {
          const path = localPath(params.cursor);
          if (!path || !/^\/index\.php\/label\//.test(path)) fail('INVALID_ARGUMENT', '分区游标无效');
          return pageList(path, ctx);
        }
        if (params.sectionId !== 'latest' && params.sectionId !== 'recommended') fail('INVALID_ARGUMENT', '未知首页分区');
        const doc = hg.html.parse(str(await fetchText('/', ctx, false)));
        const block = doc.select('.vod-box').find(b => { const h = b.first('.type-title > span'); return str(h && h.text()) === (params.sectionId === 'latest' ? '最新更新' : '推荐视频'); });
        const link = block && block.first('.type-title a'), path = link && localPath(link.attr('href'));
        if (!path) fail('UPSTREAM_CHANGED', '分区更多入口已变化');
        return pageList(path, ctx);
      },
    },

    catalog: {
      async getCategories(params, ctx) {
        return readCategories(ctx);
      },

      async list(params, ctx) {
        const tid = str(params && params.categoryId);
        if (!/^\d+$/.test(tid)) fail('INVALID_ARGUMENT', '分类 ID 无效');
        const cursor = str(params && params.cursor);
        let path = cursor && cursor.charAt(0) === '/' ? localPath(cursor) : '/index.php/vod/type/id/' + tid + (Number(cursor) > 1 ? '/page/' + Math.floor(Number(cursor)) : '') + '.html';
        if (!path || path.indexOf('/index.php/vod/type/id/' + tid) !== 0) fail('INVALID_ARGUMENT', '分类游标无效');
        return pageList(path, ctx);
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
