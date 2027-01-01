import { expect, test } from "nsh/test";
import { ApiError, NetEaseApi, type ApiReason } from "./neteaseApi";

// Synthetic values only. Every API instance has its own fake transport.
const handle = "test-handle", guest = "test-guest", id = "_A+/-8==", key = "test-key";
const form = "test=encoded%2Bform";
const signer = { form: async () => form };
const signal = () => new AbortController().signal;
const link = "https://m1.music.126.net/unit-test";
const entry = {
  id, name: "条目甲", duration: 75250, visible: true, playFlag: true, originalId: 49,
  album: { name: "合集" }, artists: [{ name: "甲" }, { name: "乙" }],
  coverImgUrl: "http://p1.music.126.net/test.png?size=40",
};
const api = (data: unknown, extra = {}) => new NetEaseApi(signer, async () => Response.json({ code: 200, data, ...extra }));
const stream = (data: unknown) => api(data).stream(handle, guest, id, signal());
const qr = (qrCodeUrl: string) => api({ uniKey: key, qrCodeUrl }).qr(handle, guest, signal());

async function fails(promise: Promise<unknown>, reason: ApiReason) {
  let caught: unknown;
  try { await promise; } catch (e) { caught = e; }
  expect(caught instanceof ApiError).toBe(true);
  const error = caught as ApiError;
  expect(error.reason).toBe(reason);
  expect(error.message).toBe(new ApiError(reason).message);
  expect((String(error) + JSON.stringify(error)).includes("PRIVATE")).toBe(false);
}

test("session, search and playback calls sign just their own payload and post only the encoded form", async () => {
  const signed: string[][] = [], requests: [string, RequestInit | undefined][] = [];
  const a = new NetEaseApi({ async form(...args) { signed.push(args); return form; } }, async (url, opts) => {
    const data = [
      { accessToken: guest, refreshToken: "PRIVATE" }, { uniKey: key, qrCodeUrl: "https://163cn.tv/test" },
      { status: 803, accessToken: { accessToken: "test-new", expireTime: 90, refreshToken: "PRIVATE" } },
      { records: [entry] }, { id, originalId: 49, playUrl: "PRIVATE" }, { url: link, freeTrail: null },
      { songId: id, lrc: "[00:01]测试行", tlyric: "[00:01.01]Test" },
    ][requests.length];
    requests.push([String(url), opts]);
    return Response.json({ code: 200, subCode: null, data });
  });
  const s = signal();
  expect(await a.guest(handle, s)).toBe(guest);
  expect(await a.qr(handle, guest, s)).toEqual({ key, url: "https://163cn.tv/test" });
  expect(await a.poll(handle, guest, key, s)).toEqual({ status: 803, token: "test-new", expiresIn: 90 });
  expect(await a.search(handle, guest, "测 & 试", 8, 4, s)).toEqual({ nextOffset: 9, more: false, rows: [{
    id, originalId: 49, title: "条目甲", artist: "甲 / 乙", album: "合集", duration: 75.25,
    artwork: "https://p1.music.126.net/test.png", playable: true,
  }] });
  expect(await a.detail(handle, guest, id, s)).toEqual({ originalId: 49 });
  expect(await a.stream(handle, guest, id, s)).toEqual({ url: link });
  const lyrics = await a.lyrics(handle, guest, id, s);
  expect(lyrics?.lines[0].text).toBe("测试行");
  expect(lyrics?.lines[0].translation).toBe("Test");
  expect(signed).toEqual([
    [handle, "guest", "{}", ""], [handle, "qr", "{}", guest],
    [handle, "poll", JSON.stringify({ key }), guest],
    [handle, "search", JSON.stringify({ keyword: "测 & 试", limit: 4, offset: 8 }), guest],
    [handle, "detail", JSON.stringify({ songId: id }), guest],
    [handle, "stream", JSON.stringify({ songId: id, quality: "exhigh" }), guest],
    [handle, "lyrics", JSON.stringify({ songId: id }), guest],
  ]);
  expect(requests.map(r => r[0])).toEqual([
    "oauth2/login/anonymous", "user/oauth2/qrcodekey/get/v2", "oauth2/device/login/qrcode/get",
    "search/song/get/v3", "song/detail/get/v2", "song/playurl/get/v2", "song/lyric/word/by/word/get",
  ].map(path => "https://openapi.music.163.com/openapi/music/basic/" + path));
  for (const [, opts] of requests) {
    expect(opts?.method).toBe("POST");
    expect(opts?.body).toBe(form);
    expect(opts?.redirect).toBe("error");
    expect(opts?.credentials).toBe("omit");
    expect(opts?.cache).toBe("no-store");
    expect(!!opts?.signal).toBe(true);
    const headers = new Headers(opts?.headers);
    expect(headers.get("content-type")).toBe("application/x-www-form-urlencoded");
    expect(headers.has("cookie") || headers.has("authorization")).toBe(false);
  }
});

test("invalid inputs and pre-canceled requests never reach the signer or transport", async () => {
  let calls = 0;
  const a = new NetEaseApi({ async form() { calls++; return form; } }, async () => { calls++; return Response.json({}); });
  const s = signal();
  for (const bad of ["", " ", "A.B", "a&b", "bad\n", "甲", "x".repeat(257)]) {
    await fails(a.detail(handle, guest, bad, s), "format");
    await fails(a.stream(handle, guest, bad, s), "format");
    await fails(a.lyrics(handle, guest, bad, s), "format");
  }
  for (const [offset, limit] of [[-1, 1], [.1, 1], [0, 0], [0, 101], [Infinity, 5]]) {
    await fails(a.search(handle, guest, "测", offset, limit, s), "format");
  }
  await fails(a.search(handle, guest, " ", 0, 30, s), "format");
  await fails(a.qr(handle, "", s), "signIn");
  await fails(a.guest("", s), "denied");
  await fails(a.poll(handle, guest, "", s), "format");
  const controller = new AbortController();
  controller.abort("PRIVATE");
  await expect(a.guest(handle, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
  expect(calls).toBe(0);
});

test("login uses only official QR links and a matching key when present", async () => {
  for (const url of ["https://163cn.tv/test", "https://163cn.tv/test?uniKey=test-key",
    "https://music.163.com/login?codekey=test-key"]) expect(await qr(url)).toEqual({ key, url });
  for (const bad of [
    "http://163cn.tv/test", "https://163cn.tv.evil.invalid/test", "https://163cn.tv:444/test",
    "https://u@163cn.tv/test", "https://@163cn.tv/test", "https://163cn.tv/test/a",
    "https://163cn.tv/test?uniKey=wrong", "https://163cn.tv/test?redirect=somewhere",
    "https://163cn.tv/test?uniKey=test-key&uniKey=test-key", "https://music.163.com/open",
    "https://music.163.com/login", "https://music.163.com/login?codekey=test-key#fragment",
  ]) await fails(qr(bad), "format");
});

test("only successful QR grants can return tokens", async () => {
  const poll = (data: unknown) => api(data).poll(handle, guest, key, signal());
  for (const status of [800, 801, 802, 804]) {
    expect(await poll({ status, accessToken: { accessToken: "PRIVATE" } })).toEqual({ status });
  }
  expect(await poll({ status: 803, accessToken: { accessToken: "test-new" } })).toEqual({ status: 803, token: "test-new" });
  for (const data of [{ status: 805 }, { status: "803" }, { status: 803 }, { status: 803, accessToken: "PRIVATE" },
    { status: 803, accessToken: { accessToken: "test-new", expireTime: -1 } },
    { status: 803, accessToken: { accessToken: "bad value" } }]) await fails(poll(data), "format");
  await fails(api({ accessToken: "" }).guest(handle, signal()), "format");
});

test("search strips undeclared fields and refuses hidden songs and numeric substitutions", async () => {
  const records = [
    null, { ...entry, visible: false }, { ...entry, visible: "false" }, { ...entry, id: 123 },
    { ...entry, id: "bad&", duration: 0 }, { ...entry, name: "" }, { ...entry, duration: -1 },
    { ...entry, id: "001", visible: undefined, originalId: 1e20, coverImgUrl: "https://example.invalid/cover.png",
      artists: [{ name: "隐藏", visible: false }, { name: "甲" }], playFlag: false, url: "PRIVATE" },
    { ...entry, id: "x".repeat(256), playFlag: undefined }, entry,
  ];
  const { rows: songs, nextOffset, more } = await api({ records }).search(handle, guest, "测", 0, 2, signal());
  expect(nextOffset).toBe(9);
  expect(more).toBe(true);
  expect(songs.length).toBe(2);
  expect(songs[0]).toEqual({ id: "001", title: "条目甲", artist: "甲", album: "合集", duration: 75.25, playable: false });
  expect(songs[1].id).toBe("x".repeat(256));
  expect(songs[1].playable).toBe(false);
  await fails(api({ records: {} }).search(handle, guest, "测", 0, 1, signal()), "format");
  expect(await api({ id }).detail(handle, guest, id, signal())).toEqual({});
  await fails(api({ id: "wrong" }).detail(handle, guest, id, signal()), "format");
  await fails(api({ id, visible: false }).detail(handle, guest, id, signal()), "denied");
});

test("stream URLs use exact audio origins and upgrade only default-port HTTP", async () => {
  for (const label of ["iot7", "m1", "m8a", "ma9", "mbb11"]) {
    const host = label + ".music.126.net";
    for (const [protocol, port] of [["http", ":80"], ["https", ":443"], ["http", ""]]) {
      const path = "/unit-test?x=one%2Btwo&y=3";
      expect(await stream({ url: protocol + "://" + host + port + path })).toEqual({ url: "https://" + host + path });
    }
  }
  for (const bad of [
    "data:text/plain,test", "//m1.music.126.net/test", "https://m1.music.126.net.evil.invalid/test",
    "https://x.m1.music.126.net/test", "https://p1.music.126.net/test", "https://iot.music.126.net/test",
    "https://m1.music.126.net:444/test", "http://m1.music.126.net:443/test", "https://m1.music.126.net:80/test",
    "https://test@m1.music.126.net/test", "https://@m1.music.126.net/test", "https://%6D1.music.126.net/test",
    "https://m1.music.126.net\\@example.invalid/test", link + "\n", link + "#test", "https://m1.music.126.net/",
  ]) await fails(stream({ url: bad }), "format");
  await fails(stream({ url: null }), "unavailable");
  await fails(stream({ url: link, playFlag: false }), "denied");
  await fails(stream({ url: link, visible: false }), "denied");
  await fails(stream({ url: link, songId: "wrong" }), "format");
});

test("trial access requires a bounded interval with no conflicting metadata", async () => {
  const preview = { start: 0, end: 17 };
  for (const field of ["freeTrail", "freeTrial"]) {
    expect(await stream({ url: link, [field]: preview })).toEqual({ url: link, preview });
    await fails(stream({ url: link, [field + "Flag"]: true }), "unavailable");
    await fails(stream({ url: link, [field + "Flag"]: true, [field]: null }), "unavailable");
    for (const range of [false, {}, [], { start: -1, end: 3 }, { start: 2 }, { start: 2, end: 2 },
      { start: 3, end: 1 }, { start: "0", end: 15 }, { start: 0, end: 86401 }]) {
      await fails(stream({ url: link, [field]: range }), "format");
    }
  }
  await fails(stream({ url: link, freeTrial: preview, freeTrail: { start: 2, end: 7 } }), "format");
  await fails(stream({ url: link, freeTrialFlag: false, freeTrail: preview }), "format");
});

test("only timed original lyrics for the requested song can supply cues", async () => {
  const lyrics = (data: unknown) => api(data).lyrics(handle, guest, id, signal());
  const sheet = { songId: id, lrc: "[00:02]测试" };
  for (const data of [{ ...sheet, noLyric: true }, { ...sheet, pureMusic: true }, { lrc: "测试" },
    { tlyric: sheet.lrc }, { lrc: 1 }, { lrc: "[00:02]\n[00:03]" }]) {
    expect(await lyrics(data)).toBeUndefined();
  }
  await fails(lyrics({ ...sheet, songId: "wrong" }), "format");
  await fails(lyrics({ ...sheet, visible: false }), "denied");
});

test("service codes, HTTP errors and rejected signatures expose no provider details", async () => {
  const codes: [number, ApiReason][] = [
    [300, "denied"], [401, "format"], [1402, "denied"], [1406, "expired"], [1407, "signIn"],
    [1408, "expired"], [10003, "denied"], [10004, "denied"], [10007, "unavailable"],
    [-444, "limit"], [-445, "limit"], [-446, "limit"], [-461, "limit"], [500, "network"],
  ];
  for (const [code, reason] of codes) {
    await fails(api({ url: link }, { code, message: "PRIVATE" }).stream(handle, guest, id, signal()), reason);
    await fails(api({ url: link }, { subCode: String(code), message: "PRIVATE" })
      .stream(handle, guest, id, signal()), reason);
  }
  await fails(stream({ url: link, subcode: 10003 }), "denied");
  await fails(stream({ url: link, needLogin: true }), "signIn");
  await fails(api({ url: link }, { visible: false }).stream(handle, guest, id, signal()), "denied");
  const http: [number, ApiReason][] = [
    [301, "format"], [401, "signIn"], [403, "denied"], [404, "unavailable"], [429, "limit"], [503, "network"],
  ];
  for (const [status, reason] of http) {
    const client = new NetEaseApi(signer, async () => new Response("PRIVATE", { status }));
    await fails(client.guest(handle, signal()), reason);
  }
  const broken = async () => { throw new Error("PRIVATE"); };
  await fails(new NetEaseApi({ form: broken }, broken).guest(handle, signal()), "denied");
  await fails(new NetEaseApi(signer, broken).guest(handle, signal()), "network");
});

test("invalid JSON, incorrect content types and oversized UTF-8 streams are rejected", async () => {
  const request = (response: Response) => new NetEaseApi(signer, async () => response).guest(handle, signal());
  await fails(request(new Response("PRIVATE")), "format");
  await fails(request(new Response("{}", { headers: { "content-type": "text/html" } })), "format");
  await fails(request(new Response(Uint8Array.of(0xff, 0xfe))), "format");
  await fails(request(new Response("{}", { headers: { "content-length": "2097153" } })), "limit");
  let canceled = false;
  const chunk = new Uint8Array(65536).fill(32);
  let remaining = 36;
  await fails(request(new Response(new ReadableStream<Uint8Array>({
    pull(controller) { if (remaining-- > 0) controller.enqueue(chunk); else controller.close(); },
    cancel() { canceled = true; },
  }))), "limit");
  expect(canceled).toBe(true);
  const bytes = new TextEncoder().encode(JSON.stringify({ code: 200, message: "测试", data: { accessToken: guest } }));
  const cut = bytes.findIndex(b => b > 127) + 1;
  const response = new Response(new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(bytes.slice(0, cut)); controller.enqueue(bytes.slice(cut)); controller.close(); },
  }), { headers: { "content-type": "text/plain; charset=utf-8" } });
  expect(await request(response)).toBe(guest);
});

test("even a successful response must belong to the fixed request URL without redirects", async () => {
  for (const [url, redirected] of [["https://example.invalid/PRIVATE", false], ["", true]] as const) {
    const original = Response.json({ code: 200, data: { accessToken: guest } });
    const shifted = { url, redirected, status: 200, headers: original.headers, body: original.body } as Response;
    await fails(new NetEaseApi(signer, async () => shifted).guest(handle, signal()), "format");
  }
});

test("cancel during signing never sends a late form, even with a custom abort reason", async () => {
  let release!: (body: string) => void;
  const form = new Promise<string>(resolve => { release = resolve; });
  let calls = 0;
  const client = new NetEaseApi({ form: () => form }, async () => { calls++; return Response.json({}); });
  const controller = new AbortController();
  const result = client.guest(handle, controller.signal);
  controller.abort("PRIVATE");
  await expect(result).rejects.toMatchObject({ name: "AbortError" });
  release("test=1");
  await Promise.resolve();
  expect(calls).toBe(0);
});

test("cancel when receiving an unfinished body stops the stream and preserves AbortError", async () => {
  let canceled = false;
  const controller = new AbortController();
  const client = new NetEaseApi(signer, async () => new Response(new ReadableStream<Uint8Array>({
    start(reader) { reader.enqueue(new TextEncoder().encode('{"code":200,')); },
    pull() { controller.abort("PRIVATE"); },
    cancel() { canceled = true; },
  })));
  await expect(client.guest(handle, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
  expect(canceled).toBe(true);
});

test("a late response after a canceled request is discarded without consuming its data", async () => {
  let release!: (response: Response) => void, entered!: () => void;
  const response = new Promise<Response>(resolve => { release = resolve; });
  const sent = new Promise<void>(resolve => { entered = resolve; });
  const controller = new AbortController();
  let aborted = false, canceled = false;
  const client = new NetEaseApi(signer, (_, init) => {
    init?.signal?.addEventListener("abort", () => { aborted = true; });
    entered();
    return response;
  });
  const result = client.guest(handle, controller.signal);
  await sent;
  controller.abort("PRIVATE");
  await expect(result).rejects.toMatchObject({ name: "AbortError" });
  expect(aborted).toBe(true);
  release(new Response(new ReadableStream<Uint8Array>({ cancel() { canceled = true; } })));
  await Promise.resolve();
  expect(canceled).toBe(true);
});

test("the selected tier is requested once and only the delivered format and bitrate are displayed", async () => {
  const selected: string[] = [];
  const a = new NetEaseApi({ async form(_handle, _operation, payload) {
    selected.push(JSON.parse(payload).quality);
    return form;
  } }, async () => Response.json({ code: 200, data: { url: link, level: "exhigh", br: 320000, type: "MP3" } }));
  expect(await a.stream(handle, guest, id, signal(), "hires")).toEqual({
    url: link, quality: "exhigh", bitrate: 320000, format: "mp3",
  });
  await fails(a.stream(handle, guest, id, signal(), "unknown"), "unavailable");
  expect(selected).toEqual(["hires"]);
  expect(await stream({ url: link, br: -1, type: "PRIVATE", level: "PRIVATE" })).toEqual({ url: link });
  expect(await stream({ url: link, level: "hi-res", br: 2800000, type: "flac" }))
    .toMatchObject({ quality: "hires", bitrate: 2800000, format: "flac" });
});

test("word timings are absolute and translation follows the selected timeline within one response", async () => {
  let calls = 0;
  const sheet = { start: 1200, duration: 1000, words: [
    { suspend: 1200, duration: 300, words: "甲" }, { suspend: 1600, duration: 500, words: "乙" },
  ] };
  const data = { songId: id, lyrics: [sheet], ytlrcs: "[00:01.20]A", lrc: "[00:02]丙", tlyric: "[00:02]B" };
  const a = new NetEaseApi(signer, async () => {
    calls++;
    return Response.json({ code: 200, data });
  });
  const doc = await a.lyrics(handle, guest, id, signal());
  expect(doc?.lines[0]).toMatchObject({ start: 1.2, end: 2.2, text: "甲乙", translation: "A" });
  expect(doc?.lines[0].words).toEqual([{ text: "甲", start: 1.2, end: 1.5 }, { text: "乙", start: 1.6, end: 2.1 }]);
  expect(doc?.index(2.2)).toBe(-1);
  expect(calls).toBe(1);
  for (const bad of [-1, 100, 1300, 2001]) {
    const invalid = { ...sheet, words: [sheet.words[0], { ...sheet.words[1], suspend: bad }] };
    const plain = await api({ ...data, lyrics: [invalid] }).lyrics(handle, guest, id, signal());
    expect(plain?.lines[0]).toMatchObject({ start: 2, text: "丙", translation: "B", words: [] });
  }
});

test("cloud reads post to a fixed path and distinguish an empty playlist from a denied operation", async () => {
  const calls: string[] = [];
  const client = new NetEaseApi(signer, async (url, options) => {
    expect(options?.method).toBe("POST");
    calls.push(String(url));
    return Response.json({ code: 200, data: null });
  });
  const values = { playlistId: "one", limit: 30, offset: 30 };
  expect(await client.library(handle, guest, "listTracks", values, signal())).toEqual({ id: "one", trackCount: 0, tracks: [] });
  expect(calls[0].endsWith("/playlist/song/list/get/v5")).toBe(true);
  await fails(api(null, { subCode: 10003 }).library(handle, guest, "listTracks", values, signal()), "denied");
  await fails(api(null).library(handle, guest, "created", {}, signal()), "unavailable");
});

test("library writes require operation-specific success shapes and reject partial failure", async () => {
  const body = { playlistId: "list", songId: id };
  for (const op of ["addSong", "removeSong"] as const) {
    expect(await api(true).library(handle, guest, op, body, signal())).toEqual({});
    for (const value of [null, false, [], [id], { success: true }])
      await fails(api(value).library(handle, guest, op, body, signal()), "unavailable");
    await fails(api(true, { failData: [id] }).library(handle, guest, op, body, signal()), "denied");
  }
  const flag = { songId: id, isLike: true };
  expect(await api(null).library(handle, guest, "like", flag, signal())).toEqual({});
  await fails(api(null, { subCode: 10004 }).library(handle, guest, "like", flag, signal()), "denied");
});

test("only FM accepts a short data array and never ignores a provider refusal", async () => {
  const request = { type: "mode", code: "DEFAULT" };
  expect(await api([entry]).library(handle, guest, "roaming", request, signal())).toEqual({ records: [entry] });
  await fails(api([entry]).library(handle, guest, "created", {}, signal()), "format");
  await fails(api([entry], { needLogin: true }).library(handle, guest, "roaming", request, signal()), "signIn");
  await fails(api(Array(4).fill(entry)).library(handle, guest, "roaming", request, signal()), "format");
});
