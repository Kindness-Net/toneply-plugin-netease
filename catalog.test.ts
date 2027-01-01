import { expect, test } from "nsh/test";
import { matchingLabels, suggestionText } from "./suggestions";
import { NetEaseCatalog } from "./catalog";
import type { CollectionRef, Track } from "./host/media";

const art = "https://p1.music.126.net/cover==/42.jpg";
const collection: CollectionRef = {
  source: "netease", id: 9_101_001_002, kind: "playlist", title: "收藏", subtitle: "", count: 600,
};
const song = {
  id: 3_487_654_321, name: "测试曲目", artists: [{ id: 12, name: "甲" }, { id: 13, name: "乙" }],
  album: { id: 5, name: "测试专辑", picUrl: art }, duration: 181_750,
};
function json(data: unknown): Response {
  return new Response(JSON.stringify(data), { headers: { "content-type": "text/plain" } });
}

test("NetEase accepts canonical, mobile, embedded share text and hash links", () => {
  const parse = NetEaseCatalog.parseShare;
  expect(parse("https://music.163.com/song?id=3487654321")).toEqual({ kind: "song", id: song.id });
  expect(parse("https://music.163.com/#/album?id=501&userid=12")).toEqual({ kind: "album", id: 501 });
  expect(parse("https://m.music.163.com/m/artist/42/")).toEqual({ kind: "artist", id: 42 });
  expect(parse("分享《收藏》https://y.music.163.com/m/playlist?app_version=1&id=9101001002 (@网易云音乐)"))
    .toEqual({ kind: "playlist", id: collection.id });
  expect(parse("http://music.163.com/#/discover/toplist?id=75")).toEqual({ kind: "playlist", id: 75 });
});

test("NetEase refuses ambiguous IDs, arbitrary hosts, embedded redirects and media URLs", () => {
  for (const input of [
    "https://music.163.com.invalid/song?id=1", "https://music.163.com@invalid.example/song?id=1",
    "https://user@music.163.com/song?id=1", "https://music.163.com:8443/song?id=1",
    "https://invalid.example/?redirect=https://music.163.com/song?id=1",
    "https://music.163.com/#//invalid.example/song?id=1", "file:///song?id=1",
    "https://music.163.com/song/media/outer/url?id=1", "https://music.163.com/song?id=1&id=2",
    "https://music.163.com/song/1?id=2", "https://music.163.com/song?id=0",
    "https://music.163.com/?id=1#/playlist?id=2",
    "https://music.163.com/song?id=-2", "https://music.163.com/song?id=1.5",
    "https://music.163.com/song?id=9007199254740992", "123", "https://163cn.tv/abc",
  ]) expect(NetEaseCatalog.parseShare(input)).toBeUndefined();
});

test("NetEase resolves short shares with one clean HEAD and never follows the Location", async () => {
  const requests: string[] = [];
  let location = "https://y.music.163.com/m/song?userid=11&id=82";
  const catalog = new NetEaseCatalog(async (url, options) => {
    requests.push([options.method, options.credentials, options.redirect, url].join(" "));
    return new Response(null, { status: 302, headers: { location } });
  });
  const short = "分享 http://163cn.tv/a12B_34?userid=11";
  expect(NetEaseCatalog.isShortShare(short)).toBe(true);
  expect(await catalog.resolveShare(short)).toEqual({ kind: "song", id: 82 });
  expect(requests).toEqual(["HEAD omit manual https://163cn.tv/a12B_34"]);
  for (location of ["https://invalid.example/song?id=1", "http://music.163.com/song?id=1",
    "https://163cn.tv/loop", "https://music.163.com@invalid.example/song?id=1"]) {
    expect(await catalog.resolveShare(short)).toBeUndefined();
  }
  expect(await catalog.resolveShare("https://163cn.tv.invalid/abc")).toBeUndefined();
  expect(await catalog.resolveShare("https://music.163.com/album?id=25")).toEqual({ kind: "album", id: 25 });
  expect(requests.length).toBe(5);
});

test("NetEase artwork is HTTPS, limited to catalog CDNs and stripped of query and fragment", () => {
  const cover = NetEaseCatalog.artworkURL;
  expect(cover("http://p1.music.126.net/cover==/42.jpg?tracking=xyz#user")).toBe(art);
  expect(cover("https://p2.music.126.net/i/123.webp")).toBe("https://p2.music.126.net/i/123.webp");
  for (const input of [undefined, "file:///cover.png", "http://p1.music.126.net@site.test/a.jpg",
    "https://p1.music.126.net.music.fake/a.jpg", "https://p1.music.126.net:8080/a.png",
    "https://p3.music.126.net/a.png", "https://p1.music.126.net/a.mp3", "data:image/png,abc"]) {
    expect(cover(input)).toBeUndefined();
  }
});

test("NetEase handles chart frequency, categories, tall IDs and private request settings", async () => {
  const calls: [URL, RequestInit][] = [];
  const item = { id: collection.id, name: "示例", trackCount: 33, coverImgUrl: art };
  const catalog = new NetEaseCatalog(async (url, init) => {
    calls.push([new URL(url), init]);
    return json({ code: 200, list: [{ ...item, updateFrequency: "每周" }],
      playlists: [{ ...item, creator: { nickname: "创建者", userId: 33 } }, item] });
  });
  expect(await catalog.charts()).toEqual([{ ...collection, title: "示例", subtitle: "每周", artwork: art, count: 33 }]);
  expect(await catalog.recommendations(1, "华语 & 摇滚")).toEqual([
    { ...collection, title: "示例", subtitle: "创建者", artwork: art, count: 33 },
  ]);
  expect(calls[0][0].href).toBe("https://music.163.com/api/toplist/detail");
  expect(calls[1][0].searchParams.get("cat")).toBe("华语 & 摇滚");
  expect(calls[1][0].searchParams.get("limit")).toBe("1");
  for (const [url, options] of calls) {
    expect(url.origin).toBe("https://music.163.com");
    expect(options).toMatchObject({ credentials: "omit", cache: "no-store", redirect: "manual" });
    expect(new Headers(options.headers).has("cookie")).toBe(false);
  }
});

test("NetEase maps visible playlist rows, tolerates absent metadata and keeps repeated entries", async () => {
  const entries = [
    { ...song, mp3Url: "private", debugToken: "private" }, null, {}, { id: -2, name: "无效" },
    { id: "8", name: "空白", artists: null, duration: -1, album: null }, song,
  ];
  const catalog = new NetEaseCatalog(async () => json({ code: 200, result: { tracks: entries, trackCount: 600 } }));
  const tracks = await catalog.songs(collection);
  expect(tracks.length).toBe(3);
  expect(tracks[0]).toEqual({
    id: "netease:3487654321", title: "测试曲目", artist: "甲 / 乙", artistID: 12,
    album: "测试专辑", albumID: 5, duration: 181.75, artwork: art,
  });
  expect(tracks[1]).toMatchObject({ id: "netease:8", artist: "未知歌手", duration: 0, album: "" });
  expect(tracks[2]).toEqual(tracks[0]);
});

test("NetEase keeps only display fields in a large playlist and rejects excessive row counts", async () => {
  const entries = Array.from({ length: 1000 }, (_, index) =>
    ({ ...song, id: 1000 + index, extraMetadata: "x".repeat(768) }));
  const catalog = new NetEaseCatalog(async () => json({ code: 200, result: { tracks: entries } }));
  const found = await catalog.songs(collection);
  expect(found.length).toBe(1000);
  expect(found[999].id).toBe("netease:1999");
  expect(JSON.stringify(found).includes("extraMetadata")).toBe(false);
  const excessive = new NetEaseCatalog(async () => json({ code: 200, result: { tracks: Array(5001).fill(null) } }));
  await expect(excessive.songs(collection)).rejects.toMatchObject({ code: "size" });
});

test("NetEase loads artist highlights, album fallback metadata and individual tracks by exact ID", async () => {
  const catalog = new NetEaseCatalog(async url => {
    const path = new URL(url).pathname;
    if (path.startsWith("/api/artist/")) return json({ code: 200, hotSongs: [song] });
    if (path.startsWith("/api/album/")) return json({ code: 200,
      album: { id: 6, name: "新专辑", picUrl: art, songs: [{ id: 16, name: "新单曲", ar: [{ name: "丙" }], dt: 5050 }] } });
    return json({ code: 200, songs: [song] });
  });
  expect((await catalog.songs({ ...collection, kind: "album", id: 6 }))[0])
    .toMatchObject({ id: "netease:16", title: "新单曲", artist: "丙", album: "新专辑", albumID: 6, artwork: art, duration: 5.05 });
  expect((await catalog.songs({ ...collection, kind: "artist" }))[0]).toEqual(await catalog.song(song.id));
  await expect(catalog.song(11)).rejects.toMatchObject({ code: "missing" });
  await expect(catalog.song(NaN)).rejects.toMatchObject({ code: "missing" });
  await expect(catalog.songs({ ...collection, kind: "album", id: 7 })).rejects.toMatchObject({ code: "missing" });
});

test("NetEase projects album and artist headers without carrying private or stream fields into favorites", async () => {
  const catalog = new NetEaseCatalog(async url => url.includes("/album/") ? json({
    code: 200, album: { id: 6, name: " 藏在雨里 ", artist: { name: "歌手乙" }, size: 12,
      picUrl: art + "?private=1", songs: [song], privateId: 66 },
  }) : json({ code: 200, artist: { name: "歌手甲", id: 17, musicSize: 382, picUrl: art },
    hotSongs: [{ ...song, mp3Url: "private" }] }));
  const details: CollectionRef[] = [];
  for (const kind of ["album", "artist"] as const) {
    const id = kind === "artist" ? 17 : 6;
    await catalog.songs({ ...collection, id, kind }, undefined, item => details.push(item));
  }
  expect(details).toEqual([
    { source: "netease", kind: "album", id: 6, title: "藏在雨里", subtitle: "歌手乙", count: 12, artwork: art },
    { source: "netease", kind: "artist", id: 17, title: "歌手甲", subtitle: "382 首单曲", count: 382, artwork: art },
  ]);
});

test("NetEase batches missing covers, preserves order and does not replace search metadata", async () => {
  const requests: URL[] = [];
  const catalog = new NetEaseCatalog(async url => {
    requests.push(new URL(url));
    if (requests.length === 1) return json({ code: 200, result: { songs: [
      { id: 1, name: "第一首" }, song, { id: 2, name: "第二首" }, { id: 1, name: "重复" },
    ] } });
    return json({ code: 200, songs: [{ ...song, id: 2 }, { ...song, id: 1 }] });
  });
  let firstPage: Track[] = [];
  const { rows: found } = await catalog.searchSongs(" 音乐 & + ?= ", 25, 25, undefined, rows => {
    expect(requests.length).toBe(1);
    firstPage = rows;
  });
  expect(firstPage.map(item => item.artwork)).toEqual([undefined, art, undefined, undefined]);
  expect(found.map(item => item.title)).toEqual(["第一首", "测试曲目", "第二首", "重复"]);
  expect(found.map(item => item.artwork)).toEqual([art, art, art, art]);
  expect(requests.length).toBe(2);
  expect(requests[0].searchParams.get("s")).toBe("音乐 & + ?=");
  expect(requests[0].searchParams.get("offset")).toBe("25");
  expect(requests[0].searchParams.get("type")).toBe("1");
  expect(requests[1].searchParams.get("ids")).toBe("[1,2]");
});

test("NetEase keeps successful search rows when optional cover lookup fails", async () => {
  const catalog = new NetEaseCatalog(async url =>
    url.includes("/search/") ? json({ code: 200, result: { songs: [{ id: 1, name: "无封面" }] } })
      : new Response(null, { status: 429 }));
  expect((await catalog.searchSongs("示例")).rows[0]).toMatchObject({ id: "netease:1", title: "无封面" });
});

test("NetEase scopes searches by collection type and avoids network for blank queries", async () => {
  const types: string[] = [];
  const catalog = new NetEaseCatalog(async url => {
    types.push(new URL(url).searchParams.get("type") ?? "");
    return json({ code: 200, result: {
      albums: [{ id: 1, name: "专辑", size: 8, artist: { name: "甲" } }],
      artists: [{ id: 2, name: "乙", musicSize: 46 }],
      playlists: [{ id: 3, name: "歌单", trackCount: 55 }],
    } });
  });
  expect(await catalog.searchSongs("   ")).toEqual({ rows: [], nextOffset: 0, more: false });
  expect(await catalog.searchCollections("", "artist")).toEqual({ rows: [], nextOffset: 0, more: false });
  expect((await catalog.searchCollections("甲", "album")).rows[0]).toMatchObject({ kind: "album", subtitle: "甲", count: 8 });
  expect((await catalog.searchCollections("乙", "artist")).rows[0]).toMatchObject({ kind: "artist", count: 46 });
  expect((await catalog.searchCollections("歌单", "playlist")).rows[0]).toMatchObject({ kind: "playlist", count: 55 });
  expect(types).toEqual(["10", "100", "1000"]);
});

test("NetEase consumes bounded search pages even if a service ignores the requested limit", async () => {
  const queries: URLSearchParams[] = [];
  const catalog = new NetEaseCatalog(async url => {
    queries.push(new URL(url).searchParams);
    return json({ code: 200, result: { songs: [song, song, song] } });
  });
  expect((await catalog.searchSongs("测试", -1, 2)).rows.length).toBe(2);
  expect(queries[0].get("offset")).toBe("0");
  await catalog.searchSongs("测试", 100, 10_000);
  expect(queries[1].get("limit")).toBe("100");
});

test("NetEase distinguishes transport, restriction, missing, invalid and oversized responses", async () => {
  const cases: [() => Response, string][] = [
    [() => { throw new Error("credentials and internal details"); }, "network"],
    [() => new Response(null, { status: 429 }), "busy"],
    [() => json({ code: -462, message: "internal message" }), "restricted"],
    [() => json({ code: 404 }), "missing"],
    [() => new Response("not JSON"), "invalid"],
    [() => new Response("{}", { headers: { "content-type": "text/html" } }), "invalid"],
    [() => new Response(null, { status: 302, headers: { location: "https://example.org" } }), "invalid"],
    [() => json({ code: 200, list: null }), "invalid"],
    [() => new Response("{}", { headers: { "content-length": "8000000" } }), "size"],
    [() => new Response(new Uint8Array(4 * 1024 * 1024 + 1)), "size"],
  ];
  for (const [produce, code] of cases) {
    await expect(new NetEaseCatalog(async () => produce()).charts()).rejects.toMatchObject({ name: "CatalogError", code });
  }
});

test("NetEase decodes split UTF-8 without corrupting the title", async () => {
  const data = new TextEncoder().encode('{"code":200,"list":[{"id":7,"name":"叠音"}]}');
  const catalog = new NetEaseCatalog(async () => new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const value of data) controller.enqueue(Uint8Array.of(value));
      controller.close();
    },
  })));
  expect((await catalog.charts())[0].title).toBe("叠音");
});

test("NetEase respects cancellation before I/O and while the artwork lookup is pending", async () => {
  const controller = new AbortController();
  let count = 0;
  const catalog = new NetEaseCatalog(async () => {
    if (++count === 1) return json({ code: 200, result: { songs: [{ id: 1, name: "封面" }] } });
    controller.abort();
    return json({ code: 200, songs: [] });
  });
  await expect(catalog.searchSongs("示例", 0, 5, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
  await expect(catalog.charts(controller.signal)).rejects.toMatchObject({ name: "AbortError" });
  expect(count).toBe(2);
});

test("NetEase cancels an open response instead of waiting for another chunk", async () => {
  const controller = new AbortController();
  let cancelled = false;
  const catalog = new NetEaseCatalog(async () => new Response(new ReadableStream<Uint8Array>({
    start(stream) {
      stream.enqueue(new TextEncoder().encode('{"code":200,'));
    },
    pull() { controller.abort(); },
    cancel() { cancelled = true; },
  })));
  await expect(catalog.charts(controller.signal)).rejects.toMatchObject({ name: "AbortError" });
  expect(cancelled).toBe(true);
});

test("projects chart leaders from the same response without copying provider fields", async () => {
  const client = new NetEaseCatalog(async () => json({ code: 200, list: [
    { id: 1, name: "榜单", tracks: [{ first: "示例曲目", second: "歌手", hidden: 3 }] },
    { id: 2, name: "无曲目", tracks: [] },
    { id: 3, name: "无歌手", tracks: [{ first: "作品", second: null }] },
  ] }));
  const lists = await client.charts();
  expect(lists.map(l => l.leader)).toEqual(["示例曲目 · 歌手", undefined, "作品"]);
  expect(JSON.stringify(lists)).not.toContain("hidden");
});

test("suggestions rank matching titles, credits and albums in one bounded anonymous request", async () => {
  const calls: URL[] = [];
  const catalog = new NetEaseCatalog(async url => {
    calls.push(new URL(url));
    return json({ code: 200, result: { songs: [
      { id: 1, name: "听见春天", artists: [{ name: "甲" }] },
      { id: 2, name: "无关曲目", artists: [{ name: "春" }], album: { name: "春色" } },
      { id: 3, name: "春色", mp3Url: "https://invalid.example", lyric: "不应出现" },
      { id: 4, name: "https://invalid.example/春", artists: [{ name: "秋" }] },
    ] } });
  });
  const signal = new AbortController().signal;
  expect(await catalog.suggest(" 春 ", signal)).toEqual(["春", "春色", "听见春天"]);
  expect(calls.length).toBe(1);
  expect(calls[0].pathname).toBe("/api/search/get");
  expect(calls[0].searchParams.get("s")).toBe("春");
  expect(calls[0].searchParams.get("limit")).toBe("8");
  expect(await catalog.suggest("甲  春", signal)).toEqual(["听见春天 甲"]);
  for (const query of ["", "  ", "分享 https://music.163.com/song?id=1", "长".repeat(129)]) {
    expect(await catalog.suggest(query, signal)).toEqual([]);
  }
  const cancelled = new AbortController();
  cancelled.abort();
  await expect(catalog.suggest("春", cancelled.signal)).rejects.toMatchObject({ name: "AbortError" });
  expect(calls.length).toBe(2);
});

test("search cursors count hidden rows, preserve short pages and survive unavailable covers", async () => {
  const offsets: string[] = [];
  const catalog = new NetEaseCatalog(async url => {
    const address = new URL(url);
    if (address.pathname === "/api/song/detail/") return new Response(null, { status: 429 });
    const params = address.searchParams;
    offsets.push(params.get("offset")!);
    if (params.get("type") === "10") {
      return json({ code: 200, result: { albums: [{ id: 9, name: "专辑" }, null], albumCount: 5 } });
    }
    const first = params.get("offset") === "0";
    return json({ code: 200, result: first
      ? { songs: [null, { id: 1, name: "开头" }, { id: 0, name: "无效" }], hasMore: true }
      : { songs: [song], hasMore: false, songCount: 1000 } });
  });
  let preview: Track[] = [];
  const first = await catalog.searchSongs("开头", 0, 30, undefined, rows => { preview = rows; });
  expect(first.rows).toEqual(preview);
  expect(first.rows.map(item => item.id)).toEqual(["netease:1"]);
  expect(first).toMatchObject({ nextOffset: 3, more: true });
  const last = await catalog.searchSongs("开头", first.nextOffset, 30);
  expect(last).toMatchObject({ nextOffset: 4, more: false });
  expect(last.rows[0].id).toBe("netease:" + song.id);
  const albums = await catalog.searchCollections("测", "album", 2, 30);
  expect(albums).toMatchObject({ nextOffset: 4, more: true });
  expect(albums.rows.length).toBe(1);
  expect(albums.rows[0].source).toBe("netease");
  expect(offsets).toEqual(["0", "3", "2"]);
});

test("foreign collections never start I/O and deactivation invalidates old callbacks before re-enable", async () => {
  let calls = 0;
  const catalog = new NetEaseCatalog(async () => {
    calls++;
    return json({ code: 200, list: [], result: { songs: [{ id: 7, name: "未配图" }] } });
  });
  for (const source of ["qqmusic", "kugou", ""]) {
    await expect(catalog.songs({ ...collection, source })).rejects.toMatchObject({ code: "missing" });
  }
  expect(calls).toBe(0);
  await expect(catalog.searchSongs("歌", 0, 30, undefined, () => catalog.cancelAll()))
    .rejects.toMatchObject({ code: "offline" });
  expect(calls).toBe(1);
  expect(await catalog.charts()).toEqual([]);
  expect(calls).toBe(2);
});

test("completions deduplicate width and case variants, bound output and reject non-search text", () => {
  const labels = ["x-ray", "Ｘ", "X", "x", "demo x", "unrelated", "x 2", "x 3", "x 4", "x 5", "x 6"];
  expect(matchingLabels("x", labels.map(label => [label]))).toEqual(["Ｘ", "x-ray", "x 2", "x 3", "x 4", "x 5"]);
  expect(matchingLabels("x", [["x"], ["X"]])).toEqual(["x"]);
  for (const value of ["//test.invalid", "https：／／test.invalid/path", "data:text/plain,secret",
    "file:/private", "mailto:example", "abc\u202eprivate", "<tag>"]) {
    expect(suggestionText(value)).toBe("");
  }
});

test("playlist indexes fill gaps in batches, ignoring unrelated details and retaining provider order", async () => {
  const calls: number[][] = [];
  const trackIds = Array.from({ length: 203 }, (_, i) => ({ id: i + 1 }));
  const catalog = new NetEaseCatalog(async url => {
    const parsed = new URL(url);
    if (parsed.pathname.endsWith("/playlist/detail")) return json({ code: 200, playlist: {
      id: collection.id, tracks: [{ ...song, id: 2 }], trackIds: [trackIds[0], ...trackIds, { id: -1 }],
    } });
    const ids: number[] = JSON.parse(parsed.searchParams.get("ids")!);
    calls.push(ids);
    return json({ code: 200, songs: [song, ...ids.filter(id => id !== 52).reverse().map(id => ({ ...song, id }))] });
  });
  const rows = await catalog.songs(collection);
  expect(calls.map(batch => batch.length)).toEqual([100, 100, 2]);
  expect(calls[0].includes(2)).toBe(false);
  expect(rows.map(row => row.id)).toEqual(trackIds.filter(item => item.id !== 52).map(item => "netease:" + item.id));
});

test("a foreign playlist or cancelled header cannot initiate detail requests", async () => {
  for (const mismatch of [true, false]) {
    const stop = new AbortController();
    let count = 0;
    const catalog = new NetEaseCatalog(async () => {
      count++;
      return json({ code: 200, playlist: { id: mismatch ? 123 : collection.id, name: "列表", trackIds: [{ id: 88 }] } });
    });
    const error = await catalog.songs(collection, stop.signal, () => stop.abort()).catch(value => value);
    expect(error instanceof Error).toBe(true);
    expect(count).toBe(1);
  }
});

test("hot discussion rows are deduplicated without affecting the raw comment cursor or retaining user data", async () => {
  const shared = { commentId: 11, content: "样例", user: { nickname: "甲", userId: "private" }, likedCount: 45 };
  const catalog = new NetEaseCatalog(async url => {
    const link = new URL(url);
    expect(link.pathname).toBe("/api/v1/resource/comments/R_SO_4_57");
    if (link.searchParams.get("offset") === "0") return json({ code: 200, hotComments: [shared],
      comments: [shared, { ...shared, commentId: 12, deleted: true }, { ...shared, commentId: 13 }], more: true });
    return json({ code: 200, comments: [shared, { ...shared, commentId: 14, content: "新消息" }], more: false });
  });
  const signal = new AbortController().signal;
  const page = await catalog.comments(57, 0, signal);
  expect(page).toMatchObject({ more: true, nextOffset: 3 });
  expect(page.rows.map(item => item.id)).toEqual(["11", "13"]);
  expect(JSON.stringify(page)).not.toContain("private");
  const next = await catalog.comments(57, page.nextOffset!, signal);
  expect(next.rows).toEqual([{ id: "14", author: "甲", text: "新消息", liked: false, likes: 45 }]);
  expect(next.more).toBe(false);
  catalog.cancelAll();
  expect((await catalog.comments(57, 3, signal)).rows.length).toBe(2);
});

test("comment refusals keep their host error reason and do not query another endpoint", async () => {
  for (const [code, reason] of [[-462, "denied"], [429, "limit"], [404, "unavailable"]] as const) {
    let calls = 0;
    const catalog = new NetEaseCatalog(async () => { calls++; return json({ code, message: "private" }); });
    await expect(catalog.comments(57, 0, new AbortController().signal)).rejects.toMatchObject({ reason });
    expect(calls).toBe(1);
  }
});
