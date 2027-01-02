# Toneply · 网易云音乐

在 Toneply 中搜索网易云音乐公开曲库、浏览榜单与评论、查看逐字歌词与译文；使用网易云音乐 App 直接扫码登录后，可选择播放音质、管理个人歌单、红心歌曲、收藏专辑、播客与私人 FM。

**v0.1.0 · build 4 · Toneply API 1.0**　适用于 Toneply v0.1.2 及以上的 `sources` 运行时。

## 可用功能

| 使用条件 | 功能 |
| --- | --- |
| 无需账号 | 新碟、热门歌手、榜单、12 个歌单分类、输入建议、歌曲与合集搜索、分享链接、热门和最新评论、公开曲目试听/播放与逐字/逐行歌词及译文 |
| 用户确认匹配 | 按曲名和歌手查找封面与歌词。专辑、时长在本机核对，版本有歧义时留空 |
| 网易云 App 扫码登录 | 资料与会员状态、音质播放（标准至臻音全景声）、每日推荐与推荐歌单、私人 FM、自建/收藏歌单与红心歌曲、最近播放、收藏专辑、播客与分集 |
| 个人登录并允许云端修改 | 喜欢/取消喜欢歌曲、新建/重命名/删除自建歌单、向歌单增删和重排曲目、收藏专辑、关注歌手、订阅播客、点赞评论 |

登录凭据仅保存在本次运行内存中，不写入磁盘。退出登录、停用此来源、卸载或关闭应用时自动清除会话。

## 实现

- `Plugin.tsx` 注册来源，`Settings.tsx` 绘制直接扫码登录界面。
- `catalog.ts` 提供公开目录、分享链接解析与评论。
- `eapi.ts` 实现纯 TypeScript AES-128-ECB + MD5 的网易云 EAPI 请求封装（参考 [MyGo Music 网易云插件](https://github.com/hubandad/mygo-music-netease) 与 [AkinoKaede 的实现](https://github.com/AkinoKaede/mygo-music-netease-cloud-music)），支持受限 `-460` 重试与旧播放接口回退。
- `netease.ts`、`lyrics.ts` 与 `library.ts` 管理二维码扫码会话、音质解析、YRC/LRC 歌词、每日推荐、私人 FM、个人歌单、收藏与播客。
- `nsh.json` 使用 Toneply 0.1.2 约定的公网 HTTPS 443 通配权限与 HTTPS 链接打开权限，无需文件选择器或额外授权文件。

## 开发和测试

准备 NSH 0.12.0 CLI 和 TypeScript 7.1.2，将 `nsh` 加入 `PATH`，将 `NSH_TSC` 设为本地 `tsc` 可执行文件的绝对路径。在仓库根目录执行：

```sh
nsh --offline check
nsh --offline test
sh scripts/verify.sh
```
