import { expect, test } from "nsh/test";
import { cloudLyrics } from "./cloudLyrics";

// Every test injects its own synthetic response. No song is looked up.
const sample = {
  code: 200,
  lrc: { lyric: "[00:01.00]测试甲\n[00:04]测试乙" },
  tlyric: { lyric: "[00:01.05]Test A\n[00:04]Test B" },
};
const load = (data: unknown) => cloudLyrics(42, new AbortController().signal,
  async () => new Response(JSON.stringify(data), { headers: { "content-type": "text/plain" } }));

test("cloud lyrics request only public LRC and translation, without cookies or caching", async () => {
  const calls: [string, RequestInit | undefined][] = [];
  const controller = new AbortController();
  const request: typeof fetch = async (url, options) => {
    calls.push([String(url), options]);
    return Response.json(sample);
  };
  const doc = await cloudLyrics(3_111_000_004, controller.signal, request);
  expect(doc?.lines.map(line => [line.start, line.text, line.translation])).toEqual([
    [1, "测试甲", "Test A"], [4, "测试乙", "Test B"],
  ]);
  expect(calls.length).toBe(1);
  expect(calls[0][0]).toBe("https://music.163.com/api/song/lyric?id=3111000004&lv=-1&tv=-1");
  expect(calls[0][1]).toMatchObject({ method: "GET", redirect: "manual", credentials: "omit", cache: "no-store" });
  expect(new Headers(calls[0][1]?.headers).has("cookie")).toBe(false);
  expect(await cloudLyrics(3_111_000_004, controller.signal, request)).toBeDefined();
  expect(calls.length).toBe(2);
});

test("cloud lyrics reject unavailable, restricted, malformed or untimed documents", async () => {
  for (const value of [
    null, {}, { ...sample, code: -462 }, { ...sample, subCode: "10003" }, { ...sample, code: 404 },
    { ...sample, nolyric: true }, { ...sample, uncollected: true }, { ...sample, deleted: true },
    { ...sample, needLogin: true }, { ...sample, hasCopyright: false }, { ...sample, available: false },
    { ...sample, lrc: null }, { ...sample, lrc: { code: 403, lyric: sample.lrc.lyric } },
    { ...sample, lrc: { lyric: "测试文本" } }, { ...sample, lrc: { lyric: "[00:01]\n[00:03]" } },
    { ...sample, lrc: { lyric: "[00:70]时间无效" } }, { ...sample, lrc: { lyric: 42 } },
  ]) expect(await load(value)).toBeUndefined();
});

test("cloud lyrics keep the original when translations are absent or restricted", async () => {
  for (const tlyric of [null, {}, { ...sample.tlyric, code: 401 }, { ...sample.tlyric, restricted: true }]) {
    const doc = await load({ ...sample, tlyric });
    expect(doc?.lines[0].text).toBe("测试甲");
    expect(doc?.lines[0].translation).toBeUndefined();
  }
});

test("cloud lyrics reject invalid IDs before I/O and never follow redirects or consume HTML", async () => {
  const signal = new AbortController().signal;
  let calls = 0;
  for (const id of [0, -1, 0.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    expect(await cloudLyrics(id, signal, async () => { calls++; return Response.json(sample); })).toBeUndefined();
  }
  expect(calls).toBe(0);
  for (const status of [204, 301, 302, 401, 403, 404, 410, 429]) {
    const response = new Response(null, { status, headers: { location: "https://example.invalid" } });
    expect(await cloudLyrics(42, signal, async () => response)).toBeUndefined();
  }
  expect(await cloudLyrics(42, signal, async () => new Response("invalid"))).toBeUndefined();
  expect(await cloudLyrics(42, signal, async () =>
    new Response(JSON.stringify(sample), { headers: { "content-type": "text/html" } }))).toBeUndefined();
});

test("cloud lyrics enforce response and individual document bounds without relying on Content-Length", async () => {
  const signal = new AbortController().signal;
  const huge = { ...sample, lrc: { lyric: sample.lrc.lyric + "\n" + "x".repeat(1_048_576) } };
  expect(await load(huge)).toBeUndefined();
  const body = new Response(JSON.stringify(sample), { headers: { "content-length": "8000000" } });
  expect(await cloudLyrics(42, signal, async () => body)).toBeUndefined();
  const unbounded = new Response(JSON.stringify({ ...sample, extra: "a".repeat(2 * 1024 * 1024) }));
  expect(await cloudLyrics(42, signal, async () => unbounded)).toBeUndefined();
});

test("cloud lyrics do not leak error details and preserve explicit cancellation", async () => {
  const controller = new AbortController();
  for (const request of [async () => { throw new Error("private provider data"); },
    async () => new Response(null, { status: 503 })]) {
    await expect(cloudLyrics(42, controller.signal, request)).rejects.toMatchObject({
      message: "暂时无法连接网易云歌词服务，请稍后重试。",
    });
  }
  let calls = 0;
  const aborting: typeof fetch = async () => {
    calls++;
    controller.abort();
    return Response.json(sample);
  };
  await expect(cloudLyrics(42, controller.signal, aborting)).rejects.toMatchObject({ name: "AbortError" });
  await expect(cloudLyrics(42, controller.signal, aborting)).rejects.toMatchObject({ name: "AbortError" });
  expect(calls).toBe(1);
});

test("cloud lyrics stop an unfinished response when the selected song changes", async () => {
  const controller = new AbortController();
  let cancelled = false;
  const request: typeof fetch = async () => new Response(new ReadableStream<Uint8Array>({
    start(stream) { stream.enqueue(new TextEncoder().encode('{"code":200,')); },
    pull() { controller.abort(); },
    cancel() { cancelled = true; },
  }));
  await expect(cloudLyrics(42, controller.signal, request)).rejects.toMatchObject({ name: "AbortError" });
  expect(cancelled).toBe(true);
});
