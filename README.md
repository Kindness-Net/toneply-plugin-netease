# Toneply · 网易云音乐

浏览榜单、分类歌单、歌手和专辑，按关键词搜索，或粘贴网易云分享链接。安装并启用后即可访问对游客开放的内容。部分专辑、歌手页及歌曲可能需要登录或额外授权。

**v0.1.0 · build 3 · Toneply API 1.0**　适用于 Toneply v0.1.1 的 `sources` 运行时。本文说明当前源码的能力。公开目录中的旧构建不包含下述全部功能。

## 发现与搜索

- 「网易云精选」显示热门歌单。「华语」「独立」「轻音乐」各自读取相应分类的公开歌单，每次只请求所选栏目，保留平台排序。来源名和栏目提供英文标题。
- 输入关键词后，仅从前 8 条匿名歌曲结果中挑选匹配的曲名、歌手或专辑名，不补图、不查账号。正式搜索可以先显示歌曲，再用一次批量请求补充缺少的封面。分页按响应中的原始条数和 `hasMore` 或对应总数推进。
- 支持 `music.163.com`、`y.music.163.com`、`m.music.163.com` 的单曲、歌单、榜单、专辑和歌手分享。对 `163cn.tv` 短链接只发送一次去掉查询参数的 HEAD 请求，从返回地址解析编号，不跟随跳转。

## 在线播放与授权

插件没有随附厂商授权。真实账号扫码、商业曲目播放和播放数据上报仍待取得资质后与平台联调。下方是接入步骤，普通用户无需提供密钥即可浏览。

[网易云音乐开放平台常见问题](https://developer.music.163.com/st/developer/document?docId=3b75ab8e475d41ca93d91ebd4dfd383f)说明，个人开发者当前仅可使用 `ncm-cli`。个人会员或扫码登录无法替代本插件需要的厂商应用权限。插件不会调用该命令行工具。

1. 厂商请先在[开放平台应用管理](https://developer.music.163.com/st/developer/document?docId=dedbcbb56c434e40aafcbc416901774c)核实应用、登录及歌曲播放相关权限。
2. 仅在获准的本地接入环境中使用「选择授权文件…」。JSON 需要包含 `appId`、`privateKey` 和 `device`，最大 64 KiB。请保存在仓库外的私有目录，勿将文件、私钥或登录二维码放进插件包、工单和日志。
3. 厂商应用连接后可使用游客模式。需要个人权益时，选择「扫码登录」，用网易云音乐 App 扫码并确认。由平台决定曲目是否可播放、试听范围和歌词可用性。

授权文件由系统选择器授予单文件读取权限。浏览其他已启用的来源会保留此会话，关闭设置页会停止扫码。断开连接、停用、卸载或退出时清除凭据。未连接时不发起播放或歌词请求，授权失效时也不会转到匿名歌词接口。

## 实现

- `Plugin.tsx` 注册来源，`Settings.tsx` 用 NSH 绘制设置和二维码。`catalog.ts` 提供匿名目录，`netease.ts` 和 `neteaseApi.ts` 处理经授权的会话、曲目解析与歌词。
- `host/` 随仓库附带 Toneply 1.0 的接口和所需数据结构，独立检出即可编译。公开数字编号使用 `netease:` 前缀，开放平台的字符串编号使用 `netease-open:` 前缀。播放和歌词通过来源顶层的 `resolve`、`lyrics` 委托给相应会话。插件先核对来源，再按平台返回的确切编号匹配版本。队列不保存授权令牌或播放地址。
- 公开目录与账号请求分别管理。停用插件会取消在途请求、清理计时器，丢弃上次启用时未完成的查询。当前没有声明自选音质、会员查询、云端写入或私人推荐。
- `nsh.json` 列出网络、文件选择器和打开 HTTPS 链接的权限。匿名目录使用网易云公开域名。授权接口将签名请求发送到 `openapi.music.163.com`，播放由宿主依照授权访问对应媒体域名。

## 安装

使用支持多音源的 Toneply，在来源设置中导入受信任的签名扩展包 `.nshpkg` 并启用。源码 ZIP 用于开发，不能直接安装。插件和宿主共享运行环境，安装前请核对 `nsh.json` 列出的权限。

本项目沿用 [MyGo Music 插件集](https://music.egoist.dev/plugins/) 按来源独立分发的方式，使用 [NSH 扩展](https://nsh.dev/zh-CN/docs/extensions/) 和 Toneply API 1.0。包标识为 `io.github.kiritoxdone.toneply.netease`，宿主标识为 `io.github.kiritoxdone.toneply`。发布更新时保留标识并递增 `nsh.json` 中的 `build`。

## 开发和测试

准备 NSH 0.12.0 CLI 和 TypeScript 7.1.2，将 `nsh` 加入 `PATH`，将 `NSH_TSC` 设为本地 `tsc` 可执行文件的绝对路径。无需安装 npm 依赖。在仓库根目录执行下列命令。

```sh
nsh --offline check
nsh --offline test
sh scripts/verify.sh
```

`verify.sh` 会执行类型检查、普通和发布模式测试，再用临时密钥生成只适用于本插件的一天期测试证书，打包、验签并核对大小。退出时删除临时目录。正式版 Toneply 只接受由宿主信任的根签发的插件。

若要验证授权文件的读取范围、会话切换和注销，使用 Node.js 22 或以上版本运行以下命令。脚本会在系统临时目录创建一次性测试文件，以无网络权限的 NSH 测试应用核对 11 次请求签名，模拟扫码、读取资料、喜欢歌曲、选择音质、获取歌词状态和退出，并在结束后清理。无需提供个人账号或平台密钥。

```sh
node scripts/access-smoke.mjs
```

如需短时检查公开目录，运行 `sh scripts/metadata.sh --discovery`。脚本在独立临时项目中使用固定关键词和公开数据，限时 15 秒，核对搜索建议、首页栏目、来源 ID 和分页，日志只显示数量或本地错误提示。

如需完整检查公开曲库，单独执行以下命令。它会向网易云音乐发送固定的公开查询，检查榜单、歌单、搜索、分享链接和曲目详情。测试不请求音频、歌词或图片，不打开外部网页。如果平台明确限制游客读取专辑或歌手曲目，脚本会单独标记 `restricted`。账号和播放流程使用离线模拟数据测试，联网检查不会读取授权文件。

```sh
sh scripts/metadata.sh
```

## 社区实现对照

参考 [AkinoKaede 的搜索与建议](https://github.com/AkinoKaede/mygo-music-netease-cloud-music/blob/1b06f23a30dd/src/search.ts)、[发现页栏目](https://github.com/AkinoKaede/mygo-music-netease-cloud-music/blob/1b06f23a30dd/src/discovery.ts) 和 [sogud 的分页、异常测试](https://github.com/sogud/mygo-music-netease/blob/cf74b6249411/index.test.mjs)，将输入建议与完整搜索分开，给短页、缺失封面、跨来源同号和取消请求补回归测试。参照[混合音源的会话与路由设计](https://github.com/hiSlowMo/neteaseXqqmusic/blob/459f4c02f430/README.md)，浏览来源变化不会改变已有曲目的身份。实现使用本仓的 NSH 目录与授权接口，未引入社区插件代码或其账号能力。
