import { expect, test } from "nsh/test";
import { NetEaseApi } from "./neteaseApi";

// All transport and authorization here are synthetic. Even an error must not
// trigger a second, anonymous lyrics request.
const sample = {
  songId: "fixture",
  lyric: "[00:01.00]测试甲\n[00:04]测试乙",
  transLyric: "[00:01.05]Test A\n[00:04]Test B",
};
const response = (data: unknown) => Response.json({ code: 200, data });
const load = (request: typeof fetch, signal = new AbortController().signal, id = sample.songId) =>
  new NetEaseApi({ async form() { return "test-form"; } }, request).lyrics("fixture", "test-token", id, signal);

test("a request for authorized timed text uses only the granted API and carries no browser identity", async () => {
  const calls: [string, RequestInit | undefined][] = [];
  const request: typeof fetch = async (url, options) => {
    calls.push([String(url), options]);
    return response(sample);
  };
  const doc = await load(request);
  expect(doc?.lines.map(line => [line.start, line.text, line.translation])).toEqual([
    [1, "测试甲", "Test A"], [4, "测试乙", "Test B"],
  ]);
  expect(calls.length).toBe(1);
  expect(calls[0][0]).toBe("https://openapi.music.163.com/openapi/music/basic/song/lyric/get/v2");
  expect(calls[0][1]).toMatchObject({ method: "POST", redirect: "error", credentials: "omit", cache: "no-store" });
  expect(new Headers(calls[0][1]?.headers).has("cookie")).toBe(false);
  expect(await load(request)).toBeDefined();
  expect(calls.length).toBe(2);
});

test("restricted or mismatched lyrics never produce text or invoke another endpoint", async () => {
  for (const [data, reason] of [
    [{ ...sample, subCode: "10003" }, "denied"], [{ ...sample, deleted: true }, "denied"],
    [{ ...sample, needLogin: true }, "signIn"], [{ ...sample, hasCopyright: false }, "denied"],
    [{ ...sample, noCopyright: true }, "denied"], [{ ...sample, available: false }, "denied"],
    [{ ...sample, restricted: true }, "denied"], [{ ...sample, songId: "other" }, "format"],
  ] as const) {
    let calls = 0;
    await expect(load(async () => { calls++; return response(data); })).rejects.toMatchObject({ reason });
    expect(calls).toBe(1);
  }
  for (const data of [
    { ...sample, noLyric: true }, { ...sample, uncollected: true }, { ...sample, pureMusic: true },
    { ...sample, lyric: null }, { ...sample, lyric: "测试文本" }, { ...sample, lyric: "[00:01]\n[00:03]" },
    { ...sample, lyric: "[00:70]时间无效" }, { ...sample, lyric: 42 },
  ]) expect(await load(async () => response(data))).toBeUndefined();
});

test("missing, malformed and untimed translations do not replace the authorized original", async () => {
  for (const transLyric of [null, {}, { ...sample, restricted: true }, "没有时间戳"]) {
    const doc = await load(async () => response({ ...sample, transLyric }));
    expect(doc?.lines[0].text).toBe("测试甲");
    expect(doc?.lines[0].translation).toBeUndefined();
  }
});

test("invalid IDs fail before I/O and the transport rejects redirects, HTML and bad responses", async () => {
  let calls = 0;
  for (const id of ["", "not valid", "a&b", "\n", "x".repeat(257)]) {
    await expect(load(async () => { calls++; return response(sample); }, undefined, id))
      .rejects.toMatchObject({ reason: "format" });
  }
  expect(calls).toBe(0);
  for (const status of [204, 301, 302, 401, 403, 404, 410, 429]) {
    const reply = new Response(null, { status, headers: { location: "https://example.invalid" } });
    await expect(load(async () => reply)).rejects.toMatchObject({ name: "ApiError" });
  }
  await expect(load(async () => new Response("invalid"))).rejects.toMatchObject({ reason: "format" });
  await expect(load(async () => new Response(JSON.stringify(sample), { headers: { "content-type": "text/html" } })))
    .rejects.toMatchObject({ reason: "format" });
});

test("response and individual document sizes stay bounded without relying on Content-Length", async () => {
  const huge = { ...sample, lyric: sample.lyric + "\n" + "x".repeat(1_048_576) };
  expect(await load(async () => response(huge))).toBeUndefined();
  const body = new Response("{}", { headers: { "content-length": "8000000" } });
  await expect(load(async () => body)).rejects.toMatchObject({ reason: "limit" });
  const oversized = response({ ...sample, extra: "a".repeat(2 * 1024 * 1024) });
  await expect(load(async () => oversized)).rejects.toMatchObject({ reason: "limit" });
});

test("errors expose no remote text and cancellation prevents future requests", async () => {
  const controller = new AbortController();
  for (const request of [async () => { throw new Error("private provider data"); },
    async () => new Response(null, { status: 503 })]) {
    await expect(load(request)).rejects.toMatchObject({ message: "暂时无法连接网易云音乐，请稍后重试。" });
  }
  let calls = 0;
  const aborting: typeof fetch = async () => {
    calls++;
    controller.abort();
    return response(sample);
  };
  await expect(load(aborting, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
  await expect(load(aborting, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
  expect(calls).toBe(1);
});

test("changing the selected song cancels an unfinished body", async () => {
  const controller = new AbortController();
  let cancelled = false;
  const request: typeof fetch = async () => new Response(new ReadableStream<Uint8Array>({
    start(stream) { stream.enqueue(new TextEncoder().encode('{"code":200,')); },
    pull() { controller.abort(); },
    cancel() { cancelled = true; },
  }));
  await expect(load(request, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
  expect(cancelled).toBe(true);
});
