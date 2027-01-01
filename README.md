# Toneply · 网易云音乐

浏览榜单、分类歌单、歌手和专辑，按关键词搜索，或粘贴网易云分享链接。安装并启用后即可访问对游客开放的内容。部分专辑、歌手页及歌曲可能需要登录或额外授权。

## 在 Toneply 内播放

1. 在来源设置中选中网易云音乐，点击「选择授权文件…」，选择自己从[网易云音乐开放平台](https://developer.music.163.com/st/developer/document?docId=9504d35aa41a47c6ac9830b2dbf48f94)获取的应用授权 JSON。文件需包含 `appId`、`privateKey` 和 `device`，最大 64 KiB。请保存在仓库外的本地私有目录中。
2. 应用授权成功后可使用游客模式。需要个人权益时，点击「扫码登录」，用网易云音乐 App 扫码并确认。仅有个人会员账号无法替代应用授权。
3. 播放由 Toneply 的原生播放器完成。曲目是否可播、试听范围和歌词可用性由平台返回的授权决定。无法确认曲目版本时，请在连接授权后重新搜索。

授权文件由系统选择器授予单文件读取权限。插件在会话内保留授权上下文，切换来源、断开或退出时由宿主调用断开逻辑。关闭设置页会停止扫码。仓库没有内置应用密钥、账号或媒体文件。

## 实现

- `Plugin.tsx` 注册来源，`Settings.tsx` 用 NSH 绘制设置和二维码。`catalog.ts` 提供匿名目录，`netease.ts` 和 `neteaseApi.ts` 处理经授权的会话、曲目解析与歌词。
- `host/` 随仓库附带 Toneply 1.0 的接口和所需数据结构，独立检出即可编译。公开数字 ID 和开放平台返回的字符串 ID 分开保存，队列中不包含授权令牌或播放地址。
- `nsh.json` 列出网络、文件选择器和打开 HTTPS 链接的权限。匿名目录使用网易云公开域名。授权接口将签名请求发送到 `openapi.music.163.com`，播放由宿主依照授权访问对应媒体域名。

## 安装

从 Toneply 的插件仓库选择「网易云音乐」，或在来源设置中使用「安装来源插件…」导入受信任的 `.nshpkg`，再选中该来源。插件与宿主共享运行环境，请先查看 `nsh.json` 中的权限。GitHub 源码 ZIP 用于开发，安装时需要签名扩展包。

本项目沿用 [MyGo Music 插件集](https://music.egoist.dev/plugins/) 按来源独立分发的方式，使用 [NSH 扩展](https://nsh.dev/zh-CN/docs/extensions/) 和 Toneply API 1.0。包标识为 `io.github.kiritoxdone.toneply.netease`，宿主标识为 `io.github.kiritoxdone.toneply`。发布更新时保留标识并递增 `nsh.json` 中的 `build`。

## 开发和测试

准备 NSH 0.12.0 CLI 和 TypeScript 7.1.2，将 `nsh` 加入 `PATH`，将 `NSH_TSC` 设为本地 `tsc` 可执行文件的绝对路径。无需安装 npm 依赖。在仓库根目录执行下列命令。

```sh
nsh --offline check
nsh --offline test
sh scripts/verify.sh
```

`verify.sh` 会执行类型检查、普通和发布模式测试，再用临时密钥生成只适用于本插件的一天期测试证书，打包、验签并核对大小。退出时删除临时目录。正式版 Toneply 只接受由宿主信任的根签发的插件。

若要验证授权文件的读取范围、会话切换和注销，使用 Node.js 22 或以上版本运行以下命令。脚本会在系统临时目录创建一次性测试文件，以无网络权限的 NSH 测试应用核对七次请求签名，模拟扫码和退出，并在结束后清理。无需提供个人账号或平台密钥。

```sh
node scripts/access-smoke.mjs
```

如需检查真实曲库，单独执行以下命令。它会向网易云音乐发送固定的公开查询，检查榜单、歌单、搜索、分享链接和曲目详情。测试不请求音频、歌词或图片，不打开外部网页。如果平台明确限制游客读取专辑或歌手曲目，脚本会单独标记 `restricted`。账号和播放流程使用离线模拟数据测试，联网检查不会读取授权文件。

```sh
sh scripts/metadata.sh
```
