import { expect, test } from "nsh/test";
import activate from "./Plugin";
import type { MusicSource, SourceHost } from "./host/source";

test("registers without network traffic, opens no session and cleans up through the host", async () => {
  const original = globalThis.fetch;
  let calls = 0, removals = 0, changed = 0, online = false;
  let source: MusicSource | undefined;
  globalThis.fetch = async url => {
    calls++;
    const pathname = new URL(String(url)).pathname;
    if (pathname.startsWith("/eapi/song/lyric/v1")) return Response.json({ code: 200 });
    return Response.json({ code: 200, list: [] });
  };
  const host: SourceHost = {
    runtime: "sources", services() { throw new Error("Unexpected service access"); },
    register(plugin) {
      source = plugin;
      return () => {
        plugin.account?.disconnect();
        plugin.deactivate?.();
        removals++;
        source = undefined;
      };
    },
    changed() { changed++; },
    settingsOpen: () => false,
    online: key => online && key === "netease",
  };
  try {
    const uninstall = activate(host);
    const provider = source!;
    expect(provider.key).toBe("netease");
    expect(provider.runtime).toBe("sources");
    expect(typeof provider.resolve).toBe("function");
    expect(typeof provider.lyrics).toBe("function");
    expect(provider.requiresAccount).not.toContain("stream");
    expect(provider.requiresAccount).not.toContain("lyrics");
    expect(provider.requiresAccount).toContain("playlists");
    expect(provider.requiresAccount).toContain("like");
    expect(provider.requiresAccount).toContain("fm");
    expect(typeof provider.catalog?.suggest).toBe("function");
    expect(provider.account?.status()).toBe("disconnected");
    expect(provider.account?.connected()).toBe(false);
    expect(typeof provider.settings).toBe("function");
    expect(provider.artwork?.("https://p1.music.126.net/demo.jpg", 200)).toBe("https://p1.music.126.net/demo.jpg?param=200y200");
    const controller = new AbortController();
    const link = provider.url?.("song", 9542);
    expect(await provider.catalog!.resolveShare!(link!, controller.signal)).toEqual({ kind: "song", id: 9542 });
    const track = { id: "netease:9542", title: "虚构", artist: "甲", album: "", duration: 32 };
    await expect(provider.resolve!(track, controller.signal)).rejects.toMatchObject({ reason: "offline" });
    expect(calls).toBe(0);
    online = true;
    expect(await provider.lyrics!(track, controller.signal)).toBeUndefined();
    expect(await provider.catalog!.charts!(controller.signal)).toEqual([]);
    expect(calls).toBe(2);
    uninstall();
    uninstall();
    expect(source).toBe(undefined);
    expect(removals).toBe(1);
    expect(changed).toBe(0);
  } finally { globalThis.fetch = original; }
});

test("reinstalling the source reuses a connection reader without creating per-account computations", () => {
  const readers = new Set<() => boolean>();
  let removed = 0;
  for (let i = 0; i < 22; i++) {
    const uninstall = activate({
      runtime: "sources", services() { throw new Error("Unexpected service access"); },
      register(source) {
        const account = source.account!;
        readers.add(account.connected);
        expect(account.connected()).toBe(false);
        return () => { account.disconnect(); removed++; };
      },
      online: () => false,
      settingsOpen: () => false,
      changed() {},
    });
    uninstall();
  }
  expect(removed).toBe(22);
  expect(readers.size).toBe(1);
});

test("the source runtime guards registration before creating a provider", () => {
  let count = 0;
  expect(() => activate({
    runtime: "unknown" as "sources",
    register() { count++; return () => {}; },
    online: () => false, settingsOpen: () => false, changed() {},
    services() { throw new Error("Unexpected service access"); },
  })).toThrow();
  expect(count).toBe(0);
});

test("each localized navigation entry reads a single public catalog feed and labels the source", async () => {
  let provider!: MusicSource;
  const saved = globalThis.fetch;
  const calls: URL[] = [];
  globalThis.fetch = async input => {
    const url = new URL(String(input));
    calls.push(url);
    const field = url.pathname.endsWith("/album/new") ? "albums" : url.pathname.endsWith("/artist/top") ? "artists" : "playlists";
    return Response.json({ code: 200, [field]: [{ id: 91, name: "来自目录", hidden: "private" }] });
  };
  const cleanup = activate({
    runtime: "sources", services() { throw new Error("Unexpected service access"); },
    register(value) { provider = value; return () => {}; },
    online: key => key === "netease", settingsOpen: () => false, changed() {},
  });
  try {
    expect(provider.permissions?.network?.map(rule => [rule.host, rule.pathPrefix, ...rule.methods]))
      .toEqual([["p1.music.126.net", "/", "GET"], ["p2.music.126.net", "/", "GET"]]);
    expect(typeof provider.findCover).toBe("function");
    expect(provider.shareHosts).toEqual(["music.163.com", "y.music.163.com", "m.music.163.com", "163cn.tv"]);
    expect(provider.pages?.map(p => p.id)).toEqual(["albums", "artists", "mandarin", "indie", "easy"]);
    const signal = new AbortController().signal;
    for (const page of [undefined, "albums", "artists", "mandarin", "indie", "easy"]) {
      const home = await provider.actions!.home!({ page }, signal);
      expect(home.sections[0].lists?.[0].source).toBe("netease");
    }
    expect(calls.length).toBe(6);
  } finally {
    cleanup();
    globalThis.fetch = saved;
  }
});
