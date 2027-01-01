import type { Stream } from "./host/audioSource";
import { qualityRequest, rendition } from "./quality";
import { NetEaseCatalog, searchCursor } from "./catalog";
import type { SourcePageRows } from "./host/source";
import type { LyricDocument } from "./host/lyrics";
import { timedText } from "./timedText";

export type ApiReason = "denied" | "signIn" | "network" | "expired" | "format" | "unavailable" | "limit";

const messages: Record<ApiReason, string> = {
  denied: "网易云未授权此操作。",
  signIn: "请重新登录网易云音乐。",
  network: "暂时无法连接网易云音乐，请稍后重试。",
  expired: "网易云登录已过期。",
  format: "网易云请求或响应格式无效。",
  unavailable: "该内容暂不可用。",
  limit: "网易云请求超出限制，请稍后重试。",
};

export class ApiError extends Error {
  readonly reason: ApiReason;

  constructor(reason: ApiReason) {
    super(messages[reason]);
    this.name = "ApiError";
    this.reason = reason;
  }
}

export type OpenSong = {
  id: string;
  originalId?: number;
  title: string;
  artist: string;
  album: string;
  artwork?: string;
  duration: number;
  playable: boolean;
};

type Signer = { form(handle: string, operation: string, payload: string, token: string): Promise<string> };
type Row = Record<string, unknown>;
type Poll = { status: 800 | 801 | 802 | 803 | 804; token?: string; expiresIn?: number };
type Preview = { start: number; end: number };

const endpoint = "https://openapi.music.163.com/openapi/music/basic/";
const libraryPaths = {
  personalized: "recommend/style/songlist/get",
  stations: "private/fm/roaming/category",
  roaming: "private/fm/roaming/song/list",
  like: "playlist/song/like/v2",
  addSong: "playlist/song/batch/like",
  removeSong: "playlist/song/batch/delete",
  profile: "user/profile/get/v2",
  created: "playlist/created/get/v2",
  collected: "playlist/subed/get/v2",
  star: "playlist/star/get/v2",
  listTracks: "playlist/song/list/get/v5",
  recent: "song/play/record/list",
};
export type LibraryOperation = keyof typeof libraryPaths;

const paths = {
  ...libraryPaths,
  guest: "oauth2/login/anonymous",
  qr: "user/oauth2/qrcodekey/get/v2",
  poll: "oauth2/device/login/qrcode/get",
  search: "search/song/get/v3",
  detail: "song/detail/get/v2",
  stream: "song/playurl/get/v2",
  lyrics: "song/lyric/word/by/word/get",
};
type Operation = keyof typeof paths;
const maxBytes = 2 * 1024 * 1024;
const maxToken = 8192;
const maxKey = 1024;

function fail(reason: ApiReason): never {
  throw new ApiError(reason);
}

function active(signal: AbortSignal) {
  // The caller may have supplied a sensitive custom abort reason.
  if (signal.aborted) throw new DOMException("请求已取消。", "AbortError");
}

function row(value: unknown): Row | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Row : undefined;
}

function opaque(value: unknown, limit = 256): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= limit && !/[^A-Za-z0-9_+=/-]/.test(value);
}

function tokenOf(value: unknown): string {
  if (!opaque(value, maxToken)) fail("format");
  return value;
}

function numberCode(value: unknown): number {
  const n = typeof value === "string" && /^-?\d+$/.test(value) ? Number(value) : value;
  if (typeof n !== "number" || !Number.isSafeInteger(n)) fail("format");
  return n;
}

function failure(code: number, http = false): never {
  // An invalid token, like an expired one, must be discarded by the owner.
  if (code === 1406 || code === 1408) fail("expired");
  if (code === 1407 || (http && code === 401)) fail("signIn");
  if (code === 429 || code === 413 || [-444, -445, -446, -461].includes(code)) fail("limit");
  if (code === 300 || code === 403 || code === 10003 || code === 10004 ||
      (code >= 1402 && code <= 1405) || (code >= 2402 && code <= 2406) ||
      (code >= 2501 && code <= 2508)) fail("denied");
  if ((code >= 500 && code <= 599) || code === 408 || code === 10002 || code === 10005) fail("network");
  if (code === 404 || code === 410 || code === 10007) fail("unavailable");
  fail("format");
}

function subcodes(record: Row) {
  for (const value of [record.subCode, record.subcode]) {
    if (value == null) continue;
    const code = numberCode(value);
    if (code !== 200) failure(code);
  }
}

async function read(response: Response, signal: AbortSignal, operation: Operation): Promise<Row> {
  const length = response.headers.get("content-length");
  if (length !== null && !/^\d+$/.test(length)) fail("format");
  if (Number(length) > maxBytes) fail("limit");
  const mime = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (!response.body || (mime && mime !== "application/json" && mime !== "text/plain")) fail("format");
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  const chunks: string[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const part = await reader.read();
      active(signal);
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > maxBytes) fail("limit");
      try { chunks.push(decoder.decode(part.value, { stream: true })); } catch { fail("format"); }
    }
    try { chunks.push(decoder.decode()); } catch { fail("format"); }
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
  let envelope: Row | undefined;
  try { envelope = row(JSON.parse(chunks.join(""))); } catch { fail("format"); }
  if (!envelope) fail("format");
  const code = numberCode(envelope.code);
  if (code !== 200) failure(code);
  subcodes(envelope);
  if (envelope.needLogin) fail("signIn");
  if (!visible(envelope)) fail("denied");
  if (operation === "roaming") {
    if (envelope.data === null) fail("unavailable");
    if (!Array.isArray(envelope.data) || envelope.data.length > 3) fail("format");
    return { records: envelope.data };
  }
  if (operation === "like" || operation === "addSong" || operation === "removeSong") {
    if (envelope.failData != null || envelope.success === false) fail("denied");
    if (envelope.data === true || (operation === "like" && envelope.data === null)) return {};
    fail("unavailable");
  }
  if (operation === "lyrics" && envelope.data === null) return { noLyric: true };
  if (operation === "listTracks" && envelope.data === null) return { tracks: [], trackCount: 0 };
  const data = row(envelope.data);
  if (!data) fail(envelope.data === null ? "unavailable" : "format");
  subcodes(data);
  if (data.needLogin) fail("signIn");
  if (!visible(data)) fail("denied");
  return data;
}

function visible(item: Row) {
  return (item.visible === undefined || item.visible === true) && !item.deleted && !item.offShelf &&
    !item.noCopyright && !item.restricted && item.available !== false && item.hasCopyright !== false;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.replace(/[\p{Cc}\p{Cs}\u202a-\u202e\u2066-\u2069]+/gu, " ").trim()
    .slice(0, 500).replace(/[\uD800-\uDBFF]$/, "") : "";
}

function name(value: unknown): string {
  const data = row(value);
  return data && visible(data) ? text(data.name) : "";
}

function originalId(item: Row): { originalId?: number } {
  const raw = item.originalId;
  const id = typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : raw;
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0 ? { originalId: id } : {};
}

export function openSong(value: unknown): OpenSong | undefined {
  const item = row(value);
  if (!item || !visible(item) || !opaque(item.id)) return;
  const title = text(item.name);
  const ms = item.duration;
  if (!title || typeof ms !== "number" || !Number.isSafeInteger(ms) || ms <= 0 || ms > 86_400_000) return;
  const artists = Array.isArray(item.artists) ? item.artists.slice(0, 32).map(name).filter(Boolean) : [];
  const artwork = typeof item.coverImgUrl === "string" ? NetEaseCatalog.artworkURL(item.coverImgUrl) : undefined;
  return {
    id: item.id, ...originalId(item), title, artist: (artists.join(" / ") || text(item.artistName) || "未知歌手").slice(0, 500),
    album: name(item.album) || text(item.albumName), ...(artwork ? { artwork } : {}), duration: ms / 1000,
    playable: item.playFlag === true && item.plLevel !== "none",
  };
}

// Validate the raw authority before URL normalization. Even empty userinfo,
// encoded host labels, backslashes and control characters are not accepted.
function providerURL(value: unknown, limit: number): URL {
  if (typeof value !== "string" || value.length > limit || /[\s\\#\x00-\x1f\x7f]/.test(value) ||
      !/^https?:\/\/[a-z0-9.-]+(?::80|:443)?\//i.test(value)) fail("format");
  let url: URL;
  try { url = new URL(value); } catch { fail("format"); }
  if (url.username || url.password || url.port || url.pathname === "/") fail("format");
  return url;
}

function loginURL(value: unknown, key: string): string {
  const url = providerURL(value, 512);
  if (url.protocol !== "https:") fail("format");
  const short = url.hostname === "163cn.tv" && /^\/[a-zA-Z0-9_-]{1,128}$/.test(url.pathname);
  const login = url.hostname === "music.163.com" && url.pathname === "/login";
  if (!short && !login) fail("format");
  const params = [...url.searchParams];
  if (params.length === 0 && short) return url.href;
  if (params.length !== 1 || (params[0][0] !== "uniKey" && !(login && params[0][0] === "codekey")) ||
      params[0][1] !== key) fail("format");
  return url.href;
}

function audioURL(value: unknown): string {
  if (value == null || value === "") fail("unavailable");
  const url = providerURL(value, 8192);
  if (!/^(?:iot\d+|m(?:\d+[a-z]*|[a-z]+\d+))\.music\.126\.net$/.test(url.hostname)) fail("format");
  return "https://" + url.hostname + url.pathname + url.search;
}

// The published endpoint spells this freeTrail. Any positive indication of
// trial access must be accompanied by a complete, unambiguous interval.
function previewOf(item: Row): Preview | undefined {
  const flags = [item.freeTrailFlag, item.freeTrialFlag].filter(v => v != null);
  if (flags.some(v => typeof v !== "boolean")) fail("format");
  let result: Preview | undefined;
  for (const value of [item.freeTrail, item.freeTrial]) {
    if (value == null) continue;
    const range = row(value);
    const start = range?.start, end = range?.end;
    if (typeof start !== "number" || typeof end !== "number" || !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) || start < 0 || end <= start || end > 86400 ||
        (result && (result.start !== start || result.end !== end))) fail("format");
    result = { start, end };
  }
  if (flags.includes(true) && !result) fail("unavailable");
  if (flags.includes(false) && result) fail("format");
  return result;
}

export class NetEaseApi {
  private readonly signer: Signer;
  private readonly request: typeof fetch;

  constructor(signer: Signer, request: typeof fetch = fetch) {
    this.signer = signer;
    this.request = request;
  }

  private async call(handle: string, token: string, operation: Operation, payload: Row, signal: AbortSignal): Promise<Row> {
    active(signal);
    if (typeof handle !== "string" || !handle.trim() || handle.length > 1024) fail("denied");
    if (operation !== "guest" && !opaque(token, maxToken)) fail("signIn");
    const controller = new AbortController();
    // The signer has no abort API. Stop waiting immediately, then check again
    // before sending so a late signature cannot start a canceled request.
    let cancel!: () => void;
    const stopped = new Promise<never>((_, reject) => {
      cancel = () => { controller.abort(); reject(new ApiError("network")); };
    });
    signal.addEventListener("abort", cancel, { once: true });
    const timer = setTimeout(cancel, 10_000);
    const run = async () => {
      let body: string;
      try { body = await this.signer.form(handle, operation, JSON.stringify(payload), token); }
      catch { fail("denied"); }
      active(controller.signal);
      if (typeof body !== "string" || !body || /[\r\n]/.test(body)) fail("format");
      const url = endpoint + paths[operation];
      const response = await this.request(url, {
        method: "POST", body, signal: controller.signal, credentials: "omit", redirect: "error", cache: "no-store",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json, text/plain" },
      });
      try {
        active(controller.signal);
        if (response.redirected || (response.url && response.url !== url)) fail("format");
        if (response.status !== 200) failure(response.status, true);
        return await read(response, controller.signal, operation);
      } finally {
        if (response.body && !response.body.locked) void response.body.cancel().catch(() => {});
      }
    };
    try {
      const result = await Promise.race([run(), stopped]);
      active(signal);
      return result;
    } catch (error) {
      active(signal);
      if (!controller.signal.aborted && error instanceof ApiError) fail(error.reason);
      fail("network");
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
    }
  }

  async library(handle: string, token: string, operation: LibraryOperation, payload: Row, signal: AbortSignal) {
    if (!Object.hasOwn(libraryPaths, operation)) fail("format");
    const data = await this.call(handle, token, operation, payload, signal);
    if (operation === "listTracks" && data.id == null && Array.isArray(data.tracks) && !data.tracks.length)
      return { ...data, id: payload.playlistId };
    return data;
  }

  async guest(handle: string, signal: AbortSignal): Promise<string> {
    return tokenOf((await this.call(handle, "", "guest", {}, signal)).accessToken);
  }

  async qr(handle: string, token: string, signal: AbortSignal): Promise<{ key: string; url: string }> {
    const data = await this.call(handle, token, "qr", {}, signal);
    const key = data.uniKey;
    if (!opaque(key, maxKey)) fail("format");
    return { key, url: loginURL(data.qrCodeUrl, key) };
  }

  async poll(handle: string, token: string, key: string, signal: AbortSignal): Promise<Poll> {
    active(signal);
    if (!opaque(key, maxKey)) fail("format");
    const data = await this.call(handle, token, "poll", { key }, signal);
    const status = data.status;
    if (status === 800 || status === 801 || status === 802 || status === 804) return { status };
    if (status !== 803) fail("format");
    const granted = row(data.accessToken);
    const access = tokenOf(granted?.accessToken);
    if (granted?.expireTime == null) return { status, token: access };
    const expiresIn = numberCode(granted.expireTime);
    if (expiresIn <= 0 || !Number.isSafeInteger(Date.now() + expiresIn * 1000)) fail("format");
    return { status, token: access, expiresIn };
  }

  async search(handle: string, token: string, keyword: string, offset: number, limit: number,
    signal: AbortSignal): Promise<SourcePageRows<OpenSong>> {
    active(signal);
    if (typeof keyword !== "string" || !keyword || keyword !== keyword.trim() || keyword.length > 1024 ||
        /[\x00-\x1f\x7f-\x9f\uD800-\uDFFF]/u.test(keyword) || new TextEncoder().encode(keyword).length > 1024 ||
        !Number.isSafeInteger(offset) || offset < 0 || offset > 2_147_483_647 ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 100) fail("format");
    const data = await this.call(handle, token, "search", { keyword, limit, offset }, signal);
    if (!Array.isArray(data.records)) fail("format");
    const songs: OpenSong[] = [];
    let consumed = 0;
    for (const value of data.records) {
      consumed++;
      const song = openSong(value);
      if (song) songs.push(song);
      if (songs.length === limit) break;
    }
    const cursor = searchCursor(offset, limit, consumed, data.hasMore, data.total);
    if (consumed < data.records.length) cursor.more = true;
    return { rows: songs, ...cursor };
  }

  private async song(operation: "detail" | "stream" | "lyrics", handle: string, token: string, id: string,
    signal: AbortSignal, quality?: string) {
    active(signal);
    if (!opaque(id)) fail("format");
    const payload = operation === "stream" ? { songId: id, quality } : { songId: id };
    const data = await this.call(handle, token, operation, payload, signal);
    if ((data.songId != null && data.songId !== id) ||
        (operation === "detail" && data.id != null && data.id !== id)) fail("format");
    return data;
  }

  async detail(handle: string, token: string, id: string, signal: AbortSignal): Promise<{ originalId?: number }> {
    return originalId(await this.song("detail", handle, token, id, signal));
  }

  async stream(handle: string, token: string, id: string, signal: AbortSignal, quality = "exhigh"): Promise<Stream> {
    if (!qualityRequest(quality)) fail("unavailable");
    const data = await this.song("stream", handle, token, id, signal, quality);
    if ((data.playFlag !== undefined && data.playFlag !== true) || data.plLevel === "none") fail("denied");
    const preview = previewOf(data);
    const url = audioURL(data.url);
    return { url, ...rendition(data), ...(preview ? { preview } : {}) };
  }

  async lyrics(handle: string, token: string, id: string, signal: AbortSignal): Promise<LyricDocument | undefined> {
    const data = await this.song("lyrics", handle, token, id, signal);
    return timedText(data);
  }
}
