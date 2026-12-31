import { expect, test } from "nsh/test";
import activate from "./Plugin";
import type { MusicSource, SourceHost } from "./host/source";

test("registers without network traffic, opens no session and cleans up through the host", async () => {
  const original = globalThis.fetch;
  let calls = 0, removals = 0, changed = 0, online = false;
  let source: MusicSource | undefined;
  globalThis.fetch = async () => { calls++; return Response.json({ code: 200, list: [] }); };
  const host: SourceHost = {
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
    expect(provider.playback).toBe("native");
    expect(provider.externalLinks).toBe(true);
    expect(provider.account?.status()).toBe("disconnected");
    expect(provider.account?.connected()).toBe(false);
    expect(typeof provider.settings).toBe("function");
    expect(provider.artwork?.("https://p1.music.126.net/demo.jpg", 200)).toBe("https://p1.music.126.net/demo.jpg?param=200y200");
    const controller = new AbortController();
    const link = provider.url?.("song", 9542);
    expect(await provider.catalog.resolveShare(link!, controller.signal)).toEqual({ kind: "song", id: 9542 });
    const search = () => provider.account!.search!("测试",0,10,controller.signal)
      .then(() => "unexpected", (e: { reason: string }) => e.reason);
    expect(await search()).toBe("offline");
    online = true;
    expect(await search()).toBe("setup");
    expect(calls).toBe(0);
    expect(await provider.catalog.charts(controller.signal)).toEqual([]);
    expect(calls).toBe(1);
    uninstall();
    expect(source).toBe(undefined);
    expect(removals).toBe(1);
    expect(await search()).toBe("offline");
    expect(changed).toBe(0);
    expect(calls).toBe(1);
  } finally { globalThis.fetch = original; }
});

test("reinstalling the source reuses a connection reader without creating per-account computations", () => {
  // NSH gives computations created at activation the lifetime of the host.
  // Require one shared method that consults only the current account signal.
  const readers = new Set<() => boolean>();
  let removed = 0;
  for (let i = 0; i < 22; i++) {
    const uninstall = activate({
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
