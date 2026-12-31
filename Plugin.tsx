import type { SourceHost } from "./host/source";
import { NetEaseCatalog } from "./catalog";
import { NetEaseSession } from "./netease";
import { NetEaseApi } from "./neteaseApi";
import { createAccess } from "./neteaseAccess";
import { accountSettings } from "./Settings";

const key = "netease";
export default function activate(api: SourceHost) {
  const access = createAccess();
  let active = true;
  const account = new NetEaseSession(access, new NetEaseApi(access),
    expired => { if (active) api.changed(key, expired); }, () => active && api.online(key));
  const unregister = api.register({
    key, name: "网易云音乐", playback: "native", externalLinks: true,
    description: "可浏览公开曲库。在线播放需要开放平台授权。",
    categories: ["全部", "华语", "流行", "独立", "轻音乐", "摇滚", "民谣", "电子", "爵士", "古典", "日语", "欧美"],
    catalog: new NetEaseCatalog(), account,
    artwork: (src, pixels) => src + "?param=" + pixels + "y" + pixels,
    url: (kind, id) => "https://music.163.com/" + kind + "?id=" + id,
    settings: kit => accountSettings(api, account, kit),
  });
  return () => { active = false; unregister(); };
}
