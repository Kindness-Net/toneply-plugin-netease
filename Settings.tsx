import { Canvas, cleanup, Text, View } from "nsh";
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
  cleanup(() => { music.cancelScan(); });
  const scanning = () => music.scanning();
  const scan = () => {
    if (!api.online("netease")) return;
    if (scanning()) music.cancelScan();
    else void music.startScan();
  };
  return <>
    <Option text="网易云音乐账号" last detail={music.notice()}>
      <If when={music.connected()} else={
        <Pill id="music-login" height={29} font={12} text={scanning() ? "取消扫码" : "扫码登录"}
          primary={!scanning()} onPress={scan} />
      }>
        <Pill id="disconnect-music" height={29} font={12} text="退出登录" onPress={() => void music.signOut()} />
      </If>
    </Option>
    <If when={scanning()}>
      <View style={{ ...row, paddingHorizontal: 15, paddingVertical: 12, gap: 15 }}>
        <If when={music.matrix().length > 0}><LoginCode rows={music.matrix()} /></If>
        <View style={{ flex: 1, alignItems: "flex-start", gap: 10 }}>
          <Text style={{ color: c().dim, fontSize: 13, lineHeight: 19 }}>
            {"用网易云音乐 App 扫码后，在手机上确认登录。二维码最多保留 4 分钟。"}
          </Text>
          <Pill id="cancel-login" height={28} font={12} text="取消扫码" onPress={() => music.cancelScan()} />
        </View>
      </View>
    </If>
    <Text style={{ fontSize: 12, lineHeight: 18, color: c().dim, paddingHorizontal: 15, paddingBottom: 11 }}>
      登录仅在本次运行中有效。退出登录、停用此来源或关闭应用时会清除凭证。
    </Text>
  </>;
}
