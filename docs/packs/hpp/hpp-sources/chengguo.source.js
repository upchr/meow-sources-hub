export const meta = {
  id: 'chengguo.source',
  name: '橙果短剧',
  version: '1.0.5',
  protocol: 1,
  kind: 'source',
  description: '橙果短剧（chengguodj.com）：首页分区、五个频道分页、搜索、详情与 HLS 直连；接口走 AES+签名，插件内自解。',
  mature: true,
  linkDomains: ['chengguodj.com', 'www.chengguodj.com', 'api2.chengguodj.com', 'hls.ohjzmm.cn', 'pic.gyezbp.cn', 'pic.mmgbaa.cn', 'imgpublic.ycomesc.live'],
  timeouts: { read: 20, playback: 30 },
};

const SITE = 'https://chengguodj.com';
const API = 'https://api2.chengguodj.com';

// 站点运行时下发的默认值（bundle 内的 fallback）
const CRYPT_KEY = '2acf7e91e9864673';
const CRYPT_IV = '1c29882d3ddfcfd6';
const SIGN_KEY = '5589d41f92a597d016b037ac37db243d';
const CRYPT_VER = 'v0';

const CHANNELS = [
  { code: 'yuanchuang', name: '橙果原创' },
  { code: 'aiduanju', name: 'AI短剧' },
  { code: 'zhenren', name: '真人短剧' },
  { code: 'mogai', name: 'AI魔改' },
  { code: 'manju', name: 'AI漫剧' },
];

const DRAMA_RE = /^https?:\/\/(?:www\.)?chengguodj\.com\/(?:drama|play)\/([A-Za-z0-9\-_]+)/i;

const norm = s => (typeof s === 'string' ? s : '');
const trim = s => norm(s).replace(/\s+/g, ' ').trim();
const pageNo = cursor => {
  const n = Number(cursor);
  return Number.isInteger(n) && n > 0 ? n : 1;
};

// ??????????????? API ??????????
const COVER_TRANSFORM = {
  type: 'aes-cbc',
  key: 'ZjVkOTY1ZGY3NTMzNjI3MA==',
  iv: 'OTdiNjAzOTRhYmMyZmJlMQ==',
  padding: 'pkcs7',
};
const LEGACY_ENCRYPTED_PIC = /(?:^|\.)(?:gyezbp\.cn|mmgbaa\.cn)$|(?:^|\.)(?:chengguopic|cglive)\./i;

function coverURL(input) {
  const raw = norm(input).trim();
  if (!raw) return null;
  try {
    const url = new URL(raw, SITE + '/');
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) return null;
    return url;
  } catch {
    return null;
  }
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

export default hg => {
  const utf8 = text => hg.codec.utf8Encode(text);

  function hexOf(bytes) {
    let out = '';
    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i];
      out += b < 16 ? `0${b.toString(16)}` : b.toString(16);
    }
    return out;
  }

  function aesEncode(obj) {
    const cipher = hg.crypto.aesEncrypt(
      { mode: 'cbc', key: utf8(CRYPT_KEY), iv: utf8(CRYPT_IV), padding: 'pkcs7' },
      utf8(JSON.stringify(obj)),
    );
    return hg.codec.base64Encode(cipher);
  }

  function aesDecode(text) {
    const data = hg.codec.base64Decode(norm(text).replace(/ /g, '+'));
    return hg.codec.utf8Decode(
      hg.crypto.aesDecrypt({ mode: 'cbc', key: utf8(CRYPT_KEY), iv: utf8(CRYPT_IV), padding: 'pkcs7' }, data),
    );
  }

  // sign = md5(sha256(sorted("k=v"&...) + sign_key))，sha256 取 hex
  function signature(fields) {
    const parts = Object.keys(fields)
      .filter(k => k !== 'sign' && k !== '_ver' && fields[k] !== null && fields[k] !== undefined)
      .sort()
      .map(k => `${k}=${k === 'data' ? String(fields[k]).replace(/ /g, '+') : fields[k]}`);
    const sha = hexOf(hg.crypto.digest('sha256', parts.join('&') + SIGN_KEY));
    return hexOf(hg.crypto.digest('md5', sha));
  }

  async function apiCall(path, body, ctx, jsonBody) {
    const headers = { Accept: 'application/json', Origin: SITE };
    let payload;
    if (jsonBody) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body || {});
    } else {
      const fields = {
        _ver: CRYPT_VER,
        data: aesEncode(body || {}),
        timestamp: Math.floor(Date.now() / 1000),
        client: 'ios',
      };
      fields.sign = signature(fields);
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      payload = ['_ver', 'client', 'data', 'sign', 'timestamp']
        .map(k => `${encodeURIComponent(k)}=${encodeURIComponent(fields[k])}`)
        .join('&');
    }

    const res = await hg.http.fetch({
      url: `${API}${path}`,
      method: 'POST',
      headers,
      body: payload,
      signal: ctx.signal,
    });
    if (!res.ok) throw new hg.PluginError('UPSTREAM_ERROR', `接口返回 ${res.status}`);
    let envelope;
    try {
      envelope = JSON.parse(res.data);
    } catch {
      throw new hg.PluginError('UPSTREAM_CHANGED', '接口返回格式已变化');
    }
    if (!envelope || typeof envelope.data !== 'string') {
      throw new hg.PluginError('UPSTREAM_CHANGED', '接口返回格式已变化');
    }
    let parsed;
    try {
      parsed = JSON.parse(aesDecode(envelope.data));
    } catch {
      throw new hg.PluginError('UPSTREAM_CHANGED', '接口数据解密失败');
    }
    return parsed;
  }

  async function apiData(path, body, ctx, jsonBody) {
    const parsed = await apiCall(path, body, ctx, jsonBody);
    if (!parsed || parsed.success === false) {
      const message = (parsed && parsed.error && parsed.error.message) || '接口请求失败';
      throw new hg.PluginError('UPSTREAM_ERROR', message);
    }
    return parsed.data || {};
  }

  function coverOf(row) {
    const cover = row && row.cover;
    const obj = cover && typeof cover === 'object' ? cover : null;
    const url = coverURL(obj ? obj.url : cover);
    if (!url) {
      const fallback = coverURL(obj && obj.fallback_url) || coverURL(row && row.cover_fallback_url);
      return fallback ? fallback.href : '';
    }
    // ???????????????????????????????
    if (url.origin === SITE && url.pathname.startsWith('/_img/')) return url.href;
    const marked = obj && typeof obj.encrypted === 'boolean' ? obj.encrypted : row && row.cover_encrypted;
    const encrypted = typeof marked === 'boolean' ? marked : LEGACY_ENCRYPTED_PIC.test(url.hostname);
    return encrypted ? { url: url.href, transform: { ...COVER_TRANSFORM } } : url.href;
  }

  function itemOf(row) {
    if (!row || !row.slug) return null;
    const item = { id: trim(row.slug), title: trim(row.title), type: 'short' };
    if (!item.title) return null;
    const cover = coverOf(row);
    if (cover) item.cover = cover;
    const intro = trim(row.intro);
    if (intro) item.description = intro.slice(0, 2000);
    const channel = row.channel || row.line;
    if (channel && channel.name) item.badge = trim(channel.name).slice(0, 8);
    // 首页和分类的 total 字段在连载中是当前库存，不是最终集数。
    const total = cardCount(row.total_episode_count) || cardCount(row.total_episodes);
    const published = cardCount(row.published_episode_count);
    const latest = cardCount(row.latest_episode_number);
    const finished = (row.serial_status || row.status) === 'completed';
    if (published) item.episodeCount = published;
    if (finished && total && total >= published && total >= latest) item.totalEpisodes = total;
    const tags = [];
    if (Array.isArray(row.tags)) {
      for (const t of row.tags) {
        const name = trim(typeof t === 'string' ? t : t && t.name);
        if (name && name.length <= 30 && tags.indexOf(name) < 0) tags.push(name);
      }
    }
    if (tags.length) item.tags = tags.slice(0, 20);
    if (item.totalEpisodes > 1) setCardBadge(item, countBadge('共', total));
    else if (!item.totalEpisodes) {
      if (published && published !== latest) setCardBadge(item, countBadge('已更', published));
      else if (latest) setCardBadge(item, countBadge('更至', latest));
    }
    return item;
  }

  function itemsOf(data) {
    const rows = Array.isArray(data.items) ? data.items : Array.isArray(data.dramas) ? data.dramas : [];
    const out = [];
    const seen = new Set();
    for (const row of rows) {
      const item = itemOf(row);
      if (!item || seen.has(item.id)) continue;
      seen.add(item.id);
      out.push(item);
    }
    return out;
  }

  async function probeMedia(url, ctx) {
    try {
      let res = await hg.http.fetch({ url, method: 'HEAD', signal: ctx.signal });
      if (!res.ok) {
        res = await hg.http.fetch({ url, headers: { Range: 'bytes=0-1' }, signal: ctx.signal });
      }
      return { res };
    } catch (error) {
      return { res: null, error };
    }
  }

  async function listCategory(params, ctx) {
    const id = trim(params.categoryId) || 'all';
    if (id !== 'all' && !CHANNELS.some(c => c.code === id)) {
      throw new hg.PluginError('INVALID_ARGUMENT', '分类 ID 不合法');
    }
    const want = pageNo(params.cursor);
    const path = id === 'all'
      ? `/api/v1/dramas?page=${want}&sort=hot`
      : `/api/v1/channels/${id}?page=${want}`;
    let data;
    try {
      data = await apiData(path, {}, ctx, false);
    } catch (error) {
      // 频道只有一页时翻过头会 404，按没有更多处理
      if (want > 1) return { items: [], next: null };
      throw error;
    }
    const items = itemsOf(data);
    const out = { items };
    const page = data.pagination || {};
    const totalPages = Number(page.total_pages);
    if (items.length && Number.isFinite(totalPages) && totalPages > want) out.next = String(want + 1);
    return out;
  }

  return {
    home: {
      async getSections(params, ctx) {
        if (params.cursor) return { items: [], next: null };
        const data = await apiData('/api/v1/home', {}, ctx, false);
        const sections = [];
        const hot = itemsOf(data.hot || {});
        if (hot.length) sections.push({ id: 'hot', title: '热播榜', layout: 'grid', items: hot, more: data.hot.more_route === '/browse' });
        for (const section of (Array.isArray(data.channel_sections) ? data.channel_sections : [])) {
          if (!section.code || !section.name) continue;
          const items = itemsOf(section);
          if (!items.length) continue;
          const hasRoute = section.route === '/' + section.code && CHANNELS.some(c => c.code === section.code);
          sections.push({ id: 'channel:' + section.code, title: trim(section.name), layout: 'grid', items, more: hasRoute });
        }
        if (!sections.length) throw new hg.PluginError('UPSTREAM_CHANGED', '首页没有取到内容');
        return { items: sections, next: null };
      },

      async listSection(params, ctx) {
        const sectionId = trim(params.sectionId);
        const id = sectionId === 'hot' ? 'all' : sectionId.indexOf('channel:') === 0 ? sectionId.slice(8) : '';
        if (!id || (id !== 'all' && !CHANNELS.some(c => c.code === id))) throw new hg.PluginError('INVALID_ARGUMENT', '分区 ID 不合法');
        return listCategory({ categoryId: id, cursor: params.cursor }, ctx);
      },
    },

    catalog: {
      async getCategories() {
        return [{ id: 'all', label: '全部' }].concat(CHANNELS.map(c => ({ id: c.code, label: c.name })));
      },

      list: listCategory,
    },

    search: {
      async search(params, ctx) {
        const query = trim(params.query);
        if (!query) return { items: [], next: null };
        const want = pageNo(params.cursor);
        const path = `/api/v1/search?q=${encodeURIComponent(query)}&page=${want}`;
        let data;
        try {
          data = await apiData(path, {}, ctx, false);
        } catch (error) {
          if (want > 1) return { items: [], next: null };
          throw error;
        }
        const items = itemsOf(data);
        const out = { items };
        const page = data.pagination || {};
        if (items.length && page.dramas_has_more) out.next = String(want + 1);
        return out;
      },
    },

    media: {
      async getDetail(params, ctx) {
        const id = trim(params.id);
        if (!/^[A-Za-z0-9\-_]+$/.test(id)) throw new hg.PluginError('INVALID_ARGUMENT', '作品 ID 不合法');
        const data = await apiData(`/api/v1/dramas/${encodeURIComponent(id)}`, {}, ctx, false);
        if (!data.slug && !data.title) throw new hg.PluginError('UPSTREAM_CHANGED', '详情结构已变化');

        const detail = itemOf({ ...data, slug: data.slug || id }) || { id, title: id, type: 'short' };
        detail.type = 'short';

        const tags = [];
        if (Array.isArray(data.tags)) {
          for (const t of data.tags) {
            const name = trim(typeof t === 'string' ? t : t && t.name);
            if (name && name.length <= 30 && tags.indexOf(name) < 0) tags.push(name);
          }
        }
        const channelName = trim(data.channel && data.channel.name);
        if (channelName && tags.indexOf(channelName) < 0) tags.unshift(channelName);
        if (tags.length) detail.tags = tags.slice(0, 20);
        if (data.serial_status === 'completed' || data.status === 'completed') detail.status = 'finished';
        else if (data.serial_status === 'ongoing' || data.status === 'ongoing') detail.status = 'ongoing';

        const rows = Array.isArray(data.episodes) ? data.episodes : [];
        const episodes = [];
        for (const row of rows) {
          const number = Number(row.number);
          if (!Number.isFinite(number) || number < 0) continue;
          const index = episodes.length + 1;
          const ep = { id: String(number), index, label: trim(row.title) || String(number) };
          const dur = Number(row.duration_seconds);
          if (Number.isFinite(dur) && dur > 0) ep.durationSec = dur;
          episodes.push(ep);
        }
        if (!episodes.length) throw new hg.PluginError('CONTENT_LOCKED', '这部剧还没有可播放的分集');
        detail.playlists = [{ id: 'main', label: '正片', kind: 'main', episodes }];
        detail.episodeCount = episodes.length;
        return detail;
      },

      async resolvePlayback(params, ctx) {
        const id = trim(params.mediaId);
        if (!/^[A-Za-z0-9\-_]+$/.test(id)) throw new hg.PluginError('INVALID_ARGUMENT', '作品 ID 不合法');
        const episode = trim(params.episodeId);
        if (!/^\d+$/.test(episode)) throw new hg.PluginError('INVALID_ARGUMENT', '分集 ID 不合法');

        // 取播放地址的接口偶发 503，重试一次再判失败
        const path = `/api/v1/dramas/${encodeURIComponent(id)}/episodes/${episode}`;
        let data;
        let lastError = null;
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            data = await apiData(path, {}, ctx, true);
            lastError = null;
            break;
          } catch (error) {
            lastError = error;
          }
        }
        if (lastError) {
          hg.log.warn(`取流失败：${lastError && lastError.message}`);
          if (lastError instanceof hg.PluginError) {
            throw new hg.PluginError('CONTENT_LOCKED', '这一集暂时取不到地址，换一集试试');
          }
          throw lastError;
        }

        const media = data.media || {};
        const url = trim(media.source_url);
        if (!/^https?:\/\//i.test(url)) throw new hg.PluginError('CONTENT_LOCKED', '这一集没有播放地址');

        const probe = await probeMedia(url, ctx);
        if (probe.res && !probe.res.ok) {
          throw new hg.PluginError('CONTENT_LOCKED', `取流地址不可用（${probe.res.status}）`);
        }
        if (!probe.res) hg.log.warn('取流地址探测失败，直接返回上游地址');

        const headers = (probe.res && probe.res.headers) || {};
        const finalUrl = (probe.res && probe.res.url) || url;
        const contentType = norm(headers['content-type']).toLowerCase();
        const isHls = norm(media.format) === 'hls'
          || /\.m3u8(\?|$)/i.test(finalUrl)
          || /mpegurl/.test(contentType);

        return { streams: [{ url: finalUrl, kind: 'media', format: isHls ? 'hls' : 'progressive' }] };
      },

      async matchUrl(params) {
        const m = norm(params.url).match(DRAMA_RE);
        if (!m) return null;
        const play = norm(params.url).match(/\/play\/[A-Za-z0-9\-_]+\/(\d+)/i);
        return play ? { mediaId: m[1], episodeId: play[1] } : { mediaId: m[1] };
      },
    },
  };
};
