import { LyricDocument } from "./host/lyrics";

// The parser independently enforces one MiB per LRC. Bound the response before
// JSON decoding too, including when the server streams without a Content-Length.
const maxBytes = 2 * 1024 * 1024;
type Fields = Record<string, unknown>;

function fields(value: unknown): Fields | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Fields : undefined;
}

function unavailable(data: Fields): boolean {
  const subCode = data.subCode ?? data.subcode;
  return (subCode !== undefined && subCode !== 200 && subCode !== "200") ||
    !!(data.nolyric || data.uncollected || data.noCopyright || data.restricted ||
      data.deleted || data.needLogin || data.offShelf) ||
    data.available === false || data.hasCopyright === false || data.playFlag === false;
}

function timedText(value: unknown): string | undefined {
  const part = fields(value);
  if (!part || unavailable(part) ||
      (part.code !== undefined && part.code !== 200 && part.code !== "200")) return;
  const source = part.lyric;
  if (typeof source === "string" && /^[ \t\uFEFF]*\[\d{1,3}:[0-5]\d(?:[.:]\d{1,3})?\]/m.test(source)) return source;
}

async function read(response: Response, signal: AbortSignal): Promise<LyricDocument | undefined> {
  if (!response.body || Number(response.headers.get("content-length")) > maxBytes) return;
  const mime = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (mime && mime !== "application/json" && mime !== "text/plain") return;
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  const decoder = new TextDecoder("utf-8");
  const chunks: string[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      signal.throwIfAborted();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > maxBytes) return;
      chunks.push(decoder.decode(chunk.value, { stream: true }));
    }
    chunks.push(decoder.decode());
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
  let data: Fields | undefined;
  try { data = fields(JSON.parse(chunks.join(""))); } catch { return; }
  if (!data || (data.code !== 200 && data.code !== "200") || unavailable(data)) return;
  const original = timedText(data.lrc);
  if (!original) return;
  const document = new LyricDocument(original, timedText(data.tlyric));
  return document.lines.length ? document : undefined;
}

/** For the selected song only. No account cookies, redirects, retry, storage or export. */
export async function cloudLyrics(
  id: number, signal: AbortSignal, request: typeof fetch = fetch,
): Promise<LyricDocument | undefined> {
  signal.throwIfAborted();
  if (!Number.isSafeInteger(id) || id <= 0) return;
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(abort, 6500);
  let response: Response | undefined;
  try {
    response = await request(`https://music.163.com/api/song/lyric?id=${id}&lv=-1&tv=-1`, {
      method: "GET", signal: controller.signal, redirect: "manual", cache: "no-store", credentials: "omit",
      headers: { Accept: "application/json, text/plain" },
    });
    controller.signal.throwIfAborted();
    if (response.status >= 500) throw new Error();
    if (response.status !== 200 || response.redirected) return;
    const document = await read(response, controller.signal);
    controller.signal.throwIfAborted();
    return document;
  } catch {
    signal.throwIfAborted();
    throw new Error("暂时无法连接网易云歌词服务，请稍后重试。");
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
    if (response?.body && !response.body.locked) void response.body.cancel().catch(() => {});
  }
}
