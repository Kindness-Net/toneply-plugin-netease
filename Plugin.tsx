import { qualities } from "./quality";
import { matchTrack } from "./matching";
import type { SourceHost } from "./host/source";
import { CatalogError, NetEaseCatalog, shareHosts } from "./catalog";
import { NetEaseSession } from "./netease";
import { NetEaseApi } from "./neteaseApi";
import { createAccess } from "./neteaseAccess";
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
  const access = createAccess();
  const session = new NetEaseSession(access, new NetEaseApi(access),
    expired => { if (active) api.changed(key, expired); }, online, catalog);
  const deactivate = () => { catalog.cancelAll(); session.disconnect(); };
  const unregister = api.register({
    runtime: "sources", key, name: "网易云音乐", shareHosts, catalog, deactivate,
    get pages() { return session.status() === "member" ? memberPages : pages; },
    description: "发现新碟、歌手与评论。连接后可选择播放音质和匹配歌词，个人账号还支持云端歌单、红心歌曲与私人漫游。",
    categories: ["全部", "华语", "流行", "独立", "轻音乐", "摇滚", "民谣", "电子", "爵士", "古典", "日语", "欧美"],
    locales: { en: {
      name: "NetEase Cloud Music", home: "NetEase picks", "热门歌单": "Popular playlists",
      "标准 · 128 kbps": "Standard · 128 kbps", "较高 · 192 kbps": "High · 192 kbps",
      "极高 · 320 kbps": "Very high · 320 kbps", "无损": "Lossless", "高清臻音": "Enhanced audio",
      "超清母带": "Studio master", "沉浸环绕声": "Immersive surround", "臻音全景声": "Vivid audio",
      "page.albums": "New releases", "page.artists": "Top artists", "新碟上架": "New releases", "热门歌手": "Top artists",
      "page.personal": "Made for you", "私人定制": "Made for you", "为你推荐": "Recommended for you",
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
      ...session.libraryActions(),
      async comments({ trackId, offset }, signal) {
        const number = await session.publicID(trackId, signal);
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
    // Only expose account controls here. The shared connected() reader uses
    // this.status(), all stateful calls run on their own activation's session.
    account: {
      status: () => session.status(), connected: session.connected,
      disconnect: () => session.disconnect(), cancelScan: () => session.cancelScan(),
      search: (...args) => session.search(...args),
    },
    qualities, requiresAccount: ["stream", "lyrics", "playlists", "playlist", "liked", "recent",
      "like", "addToPlaylist", "removeFromPlaylist", "fm", "stations", "stationNext"],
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
