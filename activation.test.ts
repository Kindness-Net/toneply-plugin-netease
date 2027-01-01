import { expect, test } from "nsh/test";
import activate from "./Plugin";
import type { MusicSource, SourceHost } from "./host/source";

test("registers without network traffic, opens no session and cleans up through the host", async () => {
  const original = globalThis.fetch;
  let calls = 0, removals = 0, changed = 0, online = false;
  let source: MusicSource | undefined;
  globalThis.fetch = async () => { calls++; return Response.json({ code: 200, list: [] }); };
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
    expect(provider.requiresAccount).toEqual(["stream", "lyrics", "playlists", "playlist", "liked", "recent",
      "like", "addToPlaylist", "removeFromPlaylist", "fm", "stations", "stationNext"]);
    expect("resolve" in provider.account!).toBe(false);
    expect("lyrics" in provider.account!).toBe(false);
    expect(typeof provider.catalog?.suggest).toBe("function");
    expect(provider.account?.status()).toBe("disconnected");
    expect(provider.account?.connected()).toBe(false);
    expect(typeof provider.settings).toBe("function");
    expect(provider.artwork?.("https://p1.music.126.net/demo.jpg", 200)).toBe("https://p1.music.126.net/demo.jpg?param=200y200");
    const controller = new AbortController();
    const link = provider.url?.("song", 9542);
    expect(await provider.catalog!.resolveShare!(link!, controller.signal)).toEqual({ kind: "song", id: 9542 });
    const search = () => provider.account!.search!("测试",0,10,controller.signal)
      .then(() => "unexpected", (e: { reason: string }) => e.reason);
    expect(await search()).toBe("offline");
    online = true;
    expect(await search()).toBe("setup");
    const track = { id: "netease:9542", title: "虚构", artist: "甲", album: "", duration: 32 };
    await expect(provider.resolve!(track, controller.signal)).rejects.toMatchObject({ reason: "setup" });
    expect(await provider.lyrics!(track, controller.signal)).toBeUndefined();
    expect(calls).toBe(0);
    expect(await provider.catalog!.charts!(controller.signal)).toEqual([]);
    expect(calls).toBe(1);
    uninstall();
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
      .toEqual([["p1.music.126.net","/","GET"],["p2.music.126.net","/","GET"]]);
    expect(typeof provider.findCover).toBe("function");
    expect(provider.shareHosts).toEqual(["music.163.com","y.music.163.com","m.music.163.com","163cn.tv"]);
    expect(Object.keys(provider.actions!).sort()).toEqual(["addToPlaylist", "comments", "fm", "home", "like", "liked",
      "playlist", "playlists", "profile", "recent", "removeFromPlaylist", "signOut", "stationNext", "stations"]);
    expect(provider.locales?.en.home).toBeDefined();
    const home = provider.actions!.home!;
    const signal = new AbortController().signal;
    for (const page of [undefined, ...provider.pages!]) {
      const before = calls.length;
      const content = await home({ page: page?.id }, signal);
      expect(calls.length).toBe(before + 1);
      if (page) {
        expect(content.title).toBe(page.title);
        expect(provider.locales?.en["page." + page.id]).toBeDefined();
      }
      const lists = content.sections.flatMap(section => section.lists ?? []);
      expect(lists.length).toBe(1);
      expect(lists[0].source).toBe(provider.key);
      expect(JSON.stringify(content)).not.toContain("private");
    }
    const stopped = new AbortController();
    stopped.abort();
    await expect(home({}, stopped.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(await home({ page: "unknown" }, signal).then(() => true, () => false)).toBe(false);
    expect(calls.map(url => url.searchParams.get("cat"))).toEqual(["全部", null, null, "华语", "独立", "轻音乐"]);
    expect(calls.map(url => url.pathname)).toEqual(["/api/playlist/list", "/api/album/new", "/api/artist/top",
      "/api/playlist/list", "/api/playlist/list", "/api/playlist/list"]);
    cleanup();
    const count = calls.length;
    expect(await home({}, signal).then(() => true, () => false)).toBe(false);
    expect(calls.length).toBe(count);
  } finally { cleanup(); globalThis.fetch = saved; }
});

test("one activation cannot cancel another's catalog and disposing cancels all of its own requests", async () => {
  const saved = globalThis.fetch;
  const waiting: AbortSignal[] = [];
  globalThis.fetch = (_url, options) => new Promise<Response>((_resolve, reject) => {
    const signal = options!.signal!;
    waiting.push(signal);
    signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
  });
  const setup = () => {
    let provider!: MusicSource;
    const cleanup = activate({
      runtime: "sources", services() { throw new Error("Unexpected service access"); },
      register(source) { provider = source; return () => {}; },
      online: key => key === "netease", settingsOpen: () => false, changed() {},
    });
    return { provider, cleanup };
  };
  const first = setup(), other = setup();
  const signal = new AbortController().signal;
  const completed = (job: Promise<unknown>) => job.then(() => true, () => false);
  try {
    const early = completed(first.provider.catalog!.suggest!("旅", signal));
    const home = completed(first.provider.actions!.home!({}, signal));
    const separate = completed(other.provider.catalog!.charts!(signal));
    expect(waiting.length).toBe(3);
    first.provider.deactivate!();
    first.provider.deactivate!();
    expect(waiting.map(request => request.aborted)).toEqual([true, true, false]);
    expect(await early).toBe(false);
    expect(await home).toBe(false);
    const fresh = completed(first.provider.catalog!.charts!(signal));
    first.cleanup();
    expect(await fresh).toBe(false);
    expect(waiting.map(request => request.aborted)).toEqual([true, true, false, true]);
    other.cleanup();
    expect(await separate).toBe(false);
    expect(waiting.every(request => request.aborted)).toBe(true);
  } finally { first.cleanup(); other.cleanup(); globalThis.fetch = saved; }
});
