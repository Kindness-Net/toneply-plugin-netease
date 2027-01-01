import { expect, open, test } from "nsh/test";

const guide = "https://developer.music.163.com/st/developer/document?docId=dedbcbb56c434e40aafcbc416901774c";

for (const platform of ["macos", "windows"] as const) {
  test(platform + " shows the vendor guide without opening an account or requesting music", async () => {
    const app = await open("./SettingsHost.tsx", { platform, width: 520, height: 600, network: {} });
    expect(app.texts()).toContain("选择授权文件…");
    expect(app.texts()).not.toContain("扫码登录");
    expect(app.accessibility("id:music-login")).toBe(null);
    expect(app.openedUrls()).toEqual([]);
    await app.press("id:music-guide");
    expect(app.openedUrls()).toEqual([guide]);
    const text = app.texts().join(" ");
    expect(text).toContain("厂商");
    expect(text).toContain("播放权限");
    expect(text).toContain("ncm-cli");
    expect(app.requests()).toEqual([]);
    expect(app.audio()).toEqual([]);
  });

  test(platform + " removes account settings when offline and remounts without signing in", async () => {
    const app = await open("./SettingsHost.tsx", { platform, width: 410, height: 600, network: {} });
    await app.press("id:toggle-online");
    expect(app.accessibility("id:connect-music")).toBe(null);
    expect(app.accessibility("id:music-guide")).toBe(null);
    await app.press("id:toggle-online");
    expect(app.accessibility("id:connect-music")).not.toBe(null);
    expect(app.accessibility("id:music-guide")).not.toBe(null);
    expect(app.accessibility("id:music-login")).toBe(null);
    expect(app.requests()).toEqual([]);
    expect(app.openedUrls()).toEqual([]);
  });
}
