import { Canvas, cleanup, openUrl, Text, View } from "nsh";
import { FileDialog } from "nsh/desktop";
import type { SourceHost, SettingsKit } from "./host/source";
import type { NetEaseSession } from "./netease";

function LoginCode(props: { rows: string[] }) {
  const size = () => (props.rows.length + 8) * Math.max(1, Math.floor(158 / (props.rows.length + 8)));
  return <Canvas style={{ width: size(), height: size(), flexShrink: 0 }} draw={(ctx, { width }) => {
    const rows = props.rows;
    const pitch = width / (rows.length + 8);
    ctx.fillStyle = "#FFFFFF";
    ctx.fillRect(0, 0, width, width);
    ctx.fillStyle = "#000000";
    for (let y = 0; y < rows.length; y++) {
      const row = rows[y];
      for (let x = 0; x < row.length; x++) {
        if (row[x] === "1") ctx.fillRect((x + 4) * pitch, (y + 4) * pitch, pitch, pitch);
      }
    }
  }} />;
}

export function accountSettings(api: SourceHost, music: NetEaseSession, kit: SettingsKit) {
  const { Option, c, row, Pill } = kit;
  let live = true;
  cleanup(() => { live = false; music.cancelScan(); });
  const connect = async () => {
    if (!api.online("netease") || waiting()) return;
    try {
      const path = await FileDialog.openFile({
        title: "选择网易云开放平台授权文件",
        buttonLabel: "连接",
        filters: [{ name: "应用授权", extensions: ["json"] }],
      });
      if (live && path && api.settingsOpen("netease") && api.online("netease")) await music.connect(path);
    } catch { if (live) music.notice.set("无法打开授权文件，请重新选择。"); }
  };
  const waiting = () => music.status() === "connecting";
  const member = () => music.status() === "member";
  const guide = async () => {
    try {
      const link = "https://developer.music.163.com/st/developer/document?docId=dedbcbb56c434e40aafcbc416901774c";
      if ((await openUrl(link)).opened) return;
    } catch {}
    if (live) music.notice.set("未能打开厂商指南，请前往 developer.music.163.com 查看应用管理。");
  };
  return <>
    <Option text={music.connected() ? member() ? "个人账号" : "游客模式" : "厂商应用授权"}
      last detail={music.notice()}>
      <If when={music.connected()} else={
        <Pill id="connect-music" height={29} font={12} text={waiting() ? "取消" : "选择授权文件…"} primary={!waiting()}
          onPress={() => { if (waiting()) music.disconnect(); else void connect(); }} />
      }>
        <View style={{ ...row, gap: 6 }}>
          <If when={!music.scanning()}>
            <Pill id="music-login" height={29} font={12} text={member() ? "切回游客" : "扫码登录"} primary={!member()}
              onPress={() => { if (member()) music.switchToGuest(); else void music.startScan(); }} />
          </If>
          <Pill id="disconnect-music" height={29} font={12} text="断开" onPress={() => music.disconnect()} />
        </View>
      </If>
    </Option>
    <If when={!music.connected()}>
      <View style={{ ...row, paddingHorizontal: 15, paddingVertical: 10, gap: 9 }}>
        <Text style={{ flex: 1, color: c().dim, fontSize: 12, lineHeight: 17 }}>
          {"在线播放需厂商应用的播放权限。个人开发者目前仅可使用 ncm-cli。已有厂商授权时，请选择含 appId、privateKey 和 device 的 JSON 文件。"}
        </Text>
        <Pill id="music-guide" text="接入指南 ↗" font={12} height={27} onPress={() => void guide()} />
      </View>
    </If>
    <If when={music.scanning()}>
      <View style={{ ...row, paddingHorizontal: 15, paddingVertical: 12, gap: 15 }}>
        <If when={music.matrix().length > 0}><LoginCode rows={music.matrix()} /></If>
        <View style={{ flex: 1, alignItems: "flex-start", gap: 10 }}>
          <Text style={{ color: c().dim, fontSize: 13, lineHeight: 19 }}>
            {"用网易云音乐 App 扫码后，在手机上确认。二维码最多保留 5 分钟。"}
          </Text>
          <Pill id="cancel-login" height={28} font={12} text="取消扫码" onPress={() => music.cancelScan()} />
        </View>
      </View>
    </If>
    <Text style={{ fontSize: 12, lineHeight: 18, color: c().dim, paddingHorizontal: 15, paddingBottom: 11 }}>
      授权仅在本次运行中有效。断开、停用此来源或退出时会清除凭证。
    </Text>
  </>;
}
