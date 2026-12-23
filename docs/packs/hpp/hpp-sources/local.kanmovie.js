const origin = "https://www.kanmovie.com.cn";
const fields = { id: /^[\w.-]+~\d+$/, hls: /\.m3u8$/i, video: /\.mp4$/i };

export const meta = {
  id: "local.kanmovie", name: "西瓜影视", version: "0.1.4", protocol: 1,
  homepage: "https://www.kanmovie.com.cn/", linkDomains: ["www.kanmovie.com.cn"],
};

function countBadge(prefix, n) {
  if (!n) return '';
  const full = prefix + ' ' + n + ' 集';
  const compact = prefix + n + '集';
  return full.length <= 8 ? full : compact.length <= 8 ? compact : '';
}

function episodeFields(value) {
  const s = String(value || '').trim();
  const full = /^(?:全|共)\s*([1-9]\d{0,4})\s*集$/.exec(s)
    || /^(?:第\s*)?([1-9]\d{0,4})\s*集\s*(?:全|已完结|完结)$/.exec(s);
  if (full) {
    const n = Number(full[1]);
    return n > 1 ? { totalEpisodes: n, badge: countBadge('共', n) } : { totalEpisodes: n };
  }
  const progress = /^(?:更新至|更新到|更至|已更新)\s*(?:第\s*)?([1-9]\d{0,4})\s*集$/.exec(s);
  if (progress) {
    const n = Number(progress[1]);
    return { episodeCount: n, badge: countBadge('更至', n) };
  }
  return {};
}

export default function (hg) {
  async function request(url, query, ctx) {
    const res = await hg.http.fetch({ url, query, signal: ctx.signal });
    if (!res.ok) throw new hg.PluginError(res.status === 404 ? "NOT_FOUND" : "UPSTREAM_ERROR", `西瓜影视 HTTP ${res.status}`);
    try { return JSON.parse(res.data); }
    catch { throw new hg.PluginError("UPSTREAM_CHANGED", "西瓜影视未返回 JSON"); }
  }

  function item(video, id = video.apiId) {
    const image = video.pic || video.picThumb;
    return { id, title: video.name, ...episodeFields(video.remarks),
      cover: /^https?:\/\//.test(image) ? `${origin}/api/image?url=${encodeURIComponent(image)}` : undefined,
      year: Number(video.year) || undefined, description: video.content };
  }

  function directFormat(url) {
    try {
      const path = new URL(url).pathname;
      return fields.hls.test(path) ? 'hls' : fields.video.test(path) ? 'progressive' : null;
    } catch { return null; }
  }

  function parsePlaylists(video, sourceKey) {
    const lines = (video.playFrom || "").split("$$$");
    const lists = (video.playUrl || "").split("$$$").flatMap((line, i) => {
      const seen = new Set();
      const episodes = [];
      for (const entry of line.split("#")) {
        const split = entry.indexOf("$");
        if (split < 1) continue;
        const label = entry.slice(0, split).trim();
        const url = entry.slice(split + 1).trim();
        if (!label || seen.has(label) || !url.startsWith("https://")) continue;
        seen.add(label);
        const number = /^第(\d+(?:\.\d+)?)集$/.exec(label);
        episodes.push({ id: label, index: episodes.length + 1, label, episodeNumber: number ? Number(number[1]) : undefined, url });
      }
      return episodes.length ? [{ id: lines[i] || String(i + 1), label: lines[i], episodes }] : [];
    });
    // 仅调整展示顺序；线路/分集 ID 不变。混合线路排在全直连之后、纯网页之前。
    return lists.map((p, index) => {
      const n = p.episodes.filter(e => directFormat(e.url)).length;
      return { p, index, rank: n === p.episodes.length ? 0 : n ? 1 : 2,
        preferred: sourceKey === 'lovedan.net' && p.id === 'jinyingm3u8' };
    }).sort((a, b) => a.rank - b.rank || Number(b.preferred) - Number(a.preferred) || a.index - b.index)
      .map(row => row.p);
  }

  async function detail(id, ctx) {
    if (!fields.id.test(id)) throw new hg.PluginError("NOT_FOUND", "作品标识无效");
    try {
      const { video } = await request(`${origin}/api/detail-snapshot`, { id }, ctx);
      if (video?.apiId === id) {
        const playlists = parsePlaylists(video, id.split("~")[0]);
        if (playlists.length) return { item: item(video, id), playlists };
      }
    } catch (error) {
      if (error.code !== "NOT_FOUND") throw error;
    }

    const [sourceKey, vodId] = id.split("~");
    const { sources } = await request(`${origin}/admin-api/sources`, undefined, ctx);
    if (!Array.isArray(sources)) throw new hg.PluginError("UPSTREAM_CHANGED", "西瓜影视未返回来源列表");
    const source = sources.find(s => s.key === sourceKey);
    if (!source?.api) throw new hg.PluginError("NOT_FOUND", "作品的采集来源已不存在");
    const api = new URL(source.api);
    const query = { ac: "detail", ids: vodId };
    const wrapped = api.hostname === "pz.v88.qzz.io" && api.searchParams.get("url");
    if (wrapped) {
      const target = new URL(wrapped);
      for (const [key, value] of Object.entries(query)) target.searchParams.set(key, value);
      api.searchParams.set("url", target.href);
    }
    const { list } = await request(api.href, wrapped ? undefined : query, ctx);
    const raw = Array.isArray(list) && list.find(v => String(v.vod_id) === vodId);
    if (!raw?.vod_name) throw new hg.PluginError("NOT_FOUND", "采集来源未找到该作品");
    const video = { name: raw.vod_name, pic: raw.vod_pic, picThumb: raw.vod_pic_thumb,
      year: raw.vod_year, content: raw.vod_content, playFrom: raw.vod_play_from, playUrl: raw.vod_play_url };
    const playlists = parsePlaylists(video, sourceKey);
    if (!playlists.length) throw new hg.PluginError("NOT_FOUND", "作品没有可用的播放列表");


    return { item: item(video, id), playlists };
  }

  const categories = ['电影', '电视剧', '动漫', '综艺', '美剧', '日剧', '韩剧', '泰剧'].map(label => ({ id: label, label }));
  async function catalogPage(categoryId, cursor, ctx) {
    if (!categories.some(c => c.id === categoryId)) throw new hg.PluginError('INVALID_ARGUMENT', '分类 ID 无效');
    const page = Math.max(1, Number(cursor) || 1);
    const data = await request(origin + '/api/catalog', { type: categoryId, page }, ctx);
    if (!Array.isArray(data.list)) throw new hg.PluginError('UPSTREAM_CHANGED', '分类列表结构已变化');
    return { items: data.list.map(v => item(v)), total: Number(data.total), next: data.hasMore ? String(page + 1) : null };
  }

  return {
    catalog: {
      getCategories() { return categories; },
      list({ categoryId, cursor }, ctx) { return catalogPage(categoryId, cursor, ctx); },
    },
    home: {
      listSection({ sectionId, cursor }, ctx) {
        if (!sectionId.startsWith('c:')) throw new hg.PluginError('INVALID_ARGUMENT', '首页分区无效');
        return catalogPage(sectionId.slice(2), cursor, ctx);
      },
      async getSections(_, ctx) {
        const { videos, categories: groups } = await request(`${origin}/api/home`, undefined, ctx);
        if (!Array.isArray(videos)) throw new hg.PluginError('UPSTREAM_CHANGED', '首页列表结构已变化');
        const items = [{ id: "featured", title: "最新更新", layout: "grid", items: videos.slice(0, 40).map(v => item(v)) }];
        for (const [key, title] of [['动漫', '动漫'], ['电影', '电影'], ['电视剧', '剧集'], ['综艺', '综艺']]) {
          const rows = groups && groups[key];
          if (Array.isArray(rows) && rows.length) items.push({ id: 'c:' + key, title, layout: 'grid', items: rows.slice(0, 40).map(v => item(v)), more: true });
        }
        return { items, next: null };
      },
    },
    search: {
      async search({ query, limit }, ctx) {
        if ([...query.trim()].length < 2) return { items: [] };
        const { list } = await request(`${origin}/api/suggest`, { q: query, limit: Math.min(limit ?? 8, 8) }, ctx);
        return { items: list.map(v => item(v)) };
      },
    },
    media: {
      matchUrl({ url }) {
        const input = new URL(url);
        const id = input.pathname.match(/^\/detail\/([^/]+)$/)?.[1];
        return input.origin === origin && fields.id.test(id) ? { mediaId: id } : null;
      },
      async getDetail({ id }, ctx) {
        const result = await detail(id, ctx);
        return { ...result.item, playlists: result.playlists.map(p => ({
          ...p, episodes: p.episodes.map(({ url, ...episode }) => episode),
        })) };
      },
      async resolvePlayback({ mediaId, playlistId, episodeId }, ctx) {
        const { playlists } = await detail(mediaId, ctx);
        const playlist = playlistId ? playlists.find(p => p.id === playlistId) : playlists.find(p => p.episodes.some(e => e.id === episodeId));
        const episode = playlist?.episodes.find(e => e.id === episodeId);
        if (!episode) throw new hg.PluginError("NOT_FOUND", "分集已不存在");
        const format = directFormat(episode.url);
        if (format) return { streams: [{ kind: "media", format, url: episode.url }] };
        return { streams: [{ kind: "page", url: episode.url }] };
      },
    },
  };
}
