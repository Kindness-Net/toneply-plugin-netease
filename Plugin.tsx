import { qualities } from "./quality";
import { matchTrack } from "./matching";
import type { SourceHost } from "./host/source";
import { CatalogError, NetEaseCatalog, shareHosts } from "./catalog";
import { EapiClient } from "./eapi";
import { createLibraryActions } from "./library";
import { NetEaseSession, songIdOf } from "./netease";
import { accountSettings } from "./Settings";

const key = "netease";
const pages = [
  { id: "albums", title: "新碟上架" },
  { id: "artists", title: "热门歌手" },
  { id: "mandarin", title: "华语" },
  { id: "indie", title: "独立" },
  { id: "easy", title: "轻音乐" },
] as const;

const memberPages = [{ id: "personal", title: "私人定制" }, ...pages] as const;

export default function activate(api: SourceHost) {
  if (api.runtime !== "sources") throw new Error("请使用支持多音源的 Toneply 客户端。");
  let active = true;
  const online = () => active && api.online(key);
  const catalog = new NetEaseCatalog(fetch, online);
  const eapi = new EapiClient(fetch, online);
  const session = new NetEaseSession(
    eapi,
    expired => { if (active) api.changed(key, expired); },
    online,
    catalog,
  );
  const library = createLibraryActions(session);
  const deactivate = () => { catalog.cancelAll(); session.disconnect(); };
  const unregister = api.register({
    runtime: "sources", key, name: "网易云音乐", shareHosts, catalog, deactivate,
    get pages() { return session.status() === "member" ? memberPages : pages; },
    description: "浏览公开曲库、榜单与评论，查看逐字歌词与译文；网易云 App 扫码登录后可使用音质播放、个人歌单、每日推荐、私人 FM 与播客。",
    categories: ["全部", "华语", "流行", "独立", "轻音乐", "摇滚", "民谣", "电子", "爵士", "古典", "日语", "欧美"],
    locales: { en: {
      name: "NetEase Cloud Music", home: "NetEase picks", "热门歌单": "Popular playlists",
      "标准 · 128 kbps": "Standard · 128 kbps", "较高 · 192 kbps": "High · 192 kbps",
      "极高 · 320 kbps": "Very high · 320 kbps", "无损": "Lossless", "高清臻音": "Enhanced audio",
      "超清母带": "Studio master", "沉浸环绕声": "Immersive surround", "臻音全景声": "Vivid audio",
      "page.albums": "New releases", "page.artists": "Top artists", "新碟上架": "New releases", "热门歌手": "Top artists",
      "page.personal": "Made for you", "私人定制": "Made for you", "每日推荐": "Daily picks", "推荐歌单": "Recommended playlists",
      "page.mandarin": "Chinese music", "page.indie": "Indie", "page.easy": "Easy listening",
      "华语": "Chinese music", "独立": "Indie", "轻音乐": "Easy listening",
    } },
    // The host checks a matched cover against these exact image origins.
    permissions: { network: [
      { host: "p1.music.126.net", pathPrefix: "/", methods: ["GET"] },
      { host: "p2.music.126.net", pathPrefix: "/", methods: ["GET"] },
    ] },
    async findCover(query, signal) {
      return (await matchTrack(query, signal, catalog.searchSongs.bind(catalog)))?.artwork;
    },
    actions: {
      ...library,
      async comments({ trackId, offset }, signal) {
        const number = songIdOf(trackId);
        if (!number) throw new CatalogError("missing", "无法识别这条歌曲编号。");
        return catalog.comments(number, offset, signal);
      },
      async home({ page }, signal) {
        if (page === "personal") return session.personalized(signal);
        const section = pages.find(item => item.id === page);
        if (page !== undefined && !section) throw new CatalogError("missing", "此栏目不存在。");
        const lists = page === "albums" ? await catalog.featured("album", signal)
          : page === "artists" ? await catalog.featured("artist", signal)
          : await catalog.recommendations(12, section?.title, signal);
        return { title: section?.title ?? "网易云精选", sections: [{ title: section?.title ?? "热门歌单", lists }] };
      },
    },
    account: {
      status: () => session.status(),
      connected: session.connected,
      disconnect: () => session.disconnect(),
      cancelScan: () => session.cancelScan(),
    },
    qualities,
    requiresAccount: [
      "playlists", "playlist", "createPlaylist", "renamePlaylist", "deletePlaylist",
      "addToPlaylist", "removeFromPlaylist", "movePlaylistTrack",
      "liked", "recent", "like", "saveAlbum", "savedAlbums", "followArtist",
      "fm", "stations", "stationNext", "shows", "subscribeShow", "likeComment",
    ],
    resolve: (...args) => session.resolve(...args),
    lyrics: (...args) => session.lyrics(...args),
    findLyrics: (query, signal) => session.findLyrics(query, signal),
    artwork: (src, pixels) => src + "?param=" + pixels + "y" + pixels,
    url: (kind, id) => Number.isSafeInteger(id) && id > 0 ? "https://music.163.com/" + kind + "?id=" + id : undefined,
    settings: kit => accountSettings(api, session, kit),
  });
  return () => {
    if (!active) return;
    active = false;
    deactivate();
    unregister();
  };
}
