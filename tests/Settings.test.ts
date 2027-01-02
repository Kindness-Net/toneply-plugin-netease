import { expect, open, test } from "nsh/test";

for (const platform of ["macos", "windows"] as const) {
  test(platform + " exposes direct QR login without vendor files or network requests", async () => {
    const app = await open("./SettingsHost.tsx", { platform, width: 520, height: 600, network: {} });
    expect(app.texts()).toContain("扫码登录");
    expect(app.texts()).not.toContain("选择授权文件…");
    expect(app.texts()).not.toContain("接入指南 ↗");
    expect(app.accessibility("id:music-login")).not.toBe(null);
    expect(app.accessibility("id:music-guide")).toBe(null);
    expect(app.openedUrls()).toEqual([]);
    expect(app.requests()).toEqual([]);
    expect(app.audio()).toEqual([]);
  });

  test(platform + " removes account settings when offline and remounts without signing in", async () => {
    const app = await open("./SettingsHost.tsx", { platform, width: 410, height: 600, network: {} });
    await app.press("id:toggle-online");
    expect(app.accessibility("id:music-login")).toBe(null);
    await app.press("id:toggle-online");
    expect(app.accessibility("id:music-login")).not.toBe(null);
    expect(app.requests()).toEqual([]);
    expect(app.openedUrls()).toEqual([]);
  });
}
