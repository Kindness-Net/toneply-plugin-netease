import type { CollectionKind, CollectionRef, Track } from "./host/media";
import type { SourceCatalog, SourceComment, SourcePageRows } from "./host/source";
import { matchingLabels, suggestionText } from "./suggestions";

export type NetEaseLink = { kind: CollectionKind | "song"; id: number };
type Row = Record<string, unknown>;
type Fetcher = (url: string, options: RequestInit) => Promise<Response>;

const origin = "https://music.163.com";
export const shareHosts = ["music.163.com", "y.music.163.com", "m.music.163.com", "163cn.tv"] as const;
const pageSize = 100;
const maxBytes = 4 * 1024 * 1024;
const maxRows = 5_000;
const searchTypes = { song: 1, album: 10, artist: 100, playlist: 1000 };
const searchFields = { song: "songs", album: "albums", artist: "artists", playlist: "playlists" };

const reasons = {
  network: "network", timeout: "network", missing: "unavailable", restricted: "denied",
  busy: "limit", invalid: "format", size: "limit", offline: "offline",
} as const;

export class CatalogError extends Error {
  readonly code: keyof typeof reasons;
  readonly reason: typeof reasons[keyof typeof reasons];

  constructor(code: CatalogError["code"], message: string) {
    super(message);
    this.name = "CatalogError";
    this.code = code;
    this.reason = reasons[code];
  }
}

function failure(code?: number): CatalogError {
  if (code === 404) return new CatalogError("missing", "网易云音乐上没有找到这条内容。");
  if (code === 401 || code === 403 || code === 301 || code === -462) {
    return new CatalogError("restricted", "暂时无法公开查看，请在网易云音乐中打开。");
  }
  if (code === 429 || code === -460 || code === 503) {
    return new CatalogError("busy", "网易云音乐繁忙，请稍后重试。");
  }
  return new CatalogError("invalid", "网易云音乐没有返回可读的目录，请稍后重试。");
}

function oversized(): CatalogError {
  return new CatalogError("size", "目录内容过大，请换一个较小的歌单。");
}

function row(value: unknown): Row {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Row : {};
}

function text(value: unknown, limit = 500): string {
  return typeof value === "string" ? value.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]+/g, " ")
    .trim().slice(0, limit) : "";
}

function positive(value: unknown): number | undefined {
  const n = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  return typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

// Offsets count raw records, including entries omitted from the public view.
export function searchCursor(start: number, size: number, consumed: number, more: unknown, total: unknown) {
  const nextOffset = start + consumed;
  const count = total === 0 || total === "0" ? 0 : positive(total);
  return { nextOffset, more: consumed > 0 && (typeof more === "boolean" ? more :
    count !== undefined ? nextOffset < count : consumed === size) };
}

function credits(item: Row): Row[] {
  const artists = item.artists ?? item.ar;
  return Array.isArray(artists) && artists.length ? artists.slice(0, 32).map(row) : [row(item.artist)];
}

function byline(artists: Row[]): string {
  return text(artists.map(artist => text(artist.name)).filter(Boolean).join(" / "));
}

// Project only catalog fields. Audio links, account identifiers and tracking parameters
// from provider responses never enter the library.
function tracks(value: unknown, albumFallback?: Row): Track[] {
  if (!Array.isArray(value)) throw failure();
  if (value.length > maxRows) throw oversized();
  const result: Track[] = [];
  for (const entry of value) {
    const item = row(entry);
    const id = positive(item.id);
    const title = text(item.name);
    if (!id || !title) continue;
    const artists = credits(item);
    const album = row(item.album ?? item.al);
    result.push({
      id: `netease:${id}`,
      title,
      artist: byline(artists) || "未知歌手",
      artistID: positive(artists[0]?.id),
      album: text(album.name) || text(albumFallback?.name),
      albumID: positive(album.id) ?? positive(albumFallback?.id),
      artwork: NetEaseCatalog.artworkURL(text(album.picUrl ?? item.coverImgUrl ?? albumFallback?.picUrl)),
      duration: (positive(item.duration ?? item.dt) ?? 0) / 1000,
    });
  }
  return result;
}

function collections(value: unknown, kind: CollectionKind, limit = pageSize): CollectionRef[] {
  if (!Array.isArray(value)) throw failure();
  if (value.length > maxRows) throw oversized();
  const result: CollectionRef[] = [];
  for (const entry of value) {
    const item = row(entry);
    const id = positive(item.id);
    const title = text(item.name);
    if (!id || !title) continue;
    const count = positive(item.trackCount ?? item.musicSize ?? item.size) ?? 0;
    const subtitle = kind === "album" ? byline(credits(item)) :
      kind === "artist" ? (count ? `${count} 首单曲` : "歌手") :
        text(item.updateFrequency) || text(row(item.creator).nickname) || "网易云音乐";
    // A chart's summary provides titles and credits, never a playable id.
    const top = row(Array.isArray(item.tracks) ? item.tracks[0] : null);
    const lead = kind === "playlist" ? text(top.first) : "";
    result.push({ source: "netease", kind, id, title, subtitle, count,
      ...(lead ? { leader: text([lead, text(top.second)].filter(Boolean).join(" · "), 240) } : {}),
      artwork: NetEaseCatalog.artworkURL(text(item.coverImgUrl ?? item.picUrl)) });
    if (result.length >= limit) break;
  }
  return result;
}

function shareURL(value: string): URL | undefined {
  if (value.length > 4096) return;
  const match = /https?:\/\/[^\s<>"“”‘’「」《》【】（）。，！？、]+/i.exec(value);
  if (!match || (match.index && /[a-z0-9+.:/@=?&]/i.test(value[match.index - 1]))) return;
  const token = match[0].replace(/[),!.]+$/, "");
  const authority = /^https?:\/\/([a-z0-9.-]+)\//i.exec(token)?.[1].toLowerCase();
  if (!authority || !shareHosts.some(host => host === authority) ||
      /[\\\x00-\x1f]|\/\.{1,2}(?:\/|$)|%2e/i.test(token)) return;
  try { return new URL(token); } catch { return; }
}

function shortCode(value: string): string | undefined {
  const url = shareURL(value);
  if (url?.hostname === "163cn.tv" && /^\/[a-z0-9_-]{1,64}$/i.test(url.pathname)) return url.pathname;
}

async function readJSON(response: Response, signal: AbortSignal): Promise<Row> {
  if (Number(response.headers.get("content-length")) > maxBytes) throw oversized();
  // Several live endpoints serve JSON as text/plain.
  const mime = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (mime && mime !== "application/json" && mime !== "text/plain") throw failure();
  if (!response.body) throw failure();
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  const chunks: string[] = [];
  const stop = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", stop, { once: true });
  let bytes = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      signal.throwIfAborted();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > maxBytes) throw oversized();
      chunks.push(decoder.decode(chunk.value, { stream: true }));
    }
    chunks.push(decoder.decode());
  } finally {
    signal.removeEventListener("abort", stop);
    reader.releaseLock();
  }
  let payload: Row;
  try { payload = row(JSON.parse(chunks.join(""))); } catch { throw failure(); }
  if (payload.code !== 200 && payload.code !== "200") throw failure(Number(payload.code));
  return payload;
}

/** Read-only, anonymous NetEase catalog. Availability here says nothing about playback rights. */
export class NetEaseCatalog implements SourceCatalog {
  describe(error: unknown) {
    return error instanceof CatalogError ? error.message : undefined;
  }
  highlight(lists: CollectionRef[]) {
    return lists.find(list => list.title === "新歌榜") ?? lists[0];
  }

  private readonly pending = new Map<AbortController, number>();
  private generation = 0;
  private readonly discussion = new Map<number, { next: number; ids: string[] }>();

  constructor(private readonly fetcher: Fetcher = fetch, private readonly online: () => boolean = () => true) {}

  cancelAll() {
    this.generation++;
    this.discussion.clear();
    for (const [controller, timer] of this.pending) {
      clearTimeout(timer);
      controller.abort();
    }
    this.pending.clear();
  }

  private assertOnline(signal?: AbortSignal, generation = this.generation) {
    signal?.throwIfAborted();
    if (generation !== this.generation || !this.online()) throw new CatalogError("offline", "该音乐来源已关闭。");
  }

  static artworkURL(value?: string): string | undefined {
    if (!value || value.length > 2048 || !/^https?:\/\/p[12]\.music\.126\.net\//i.test(value) ||
        /[\s\\]/.test(value)) return;
    try {
      const url = new URL(value);
      if (!/\.(jpe?g|png|webp)$/i.test(url.pathname)) return;
      return `https://${url.hostname}${url.pathname}`;
    } catch { return; }
  }

  static parseShare(value: string): NetEaseLink | undefined {
    let url = shareURL(value);
    if (!url || url.hostname === "163cn.tv") return;
    if (url.hash.startsWith("#/") && /^\/(m\/?)?$/.test(url.pathname)) {
      if (url.hash.startsWith("#//") || url.searchParams.has("id")) return;
      url = new URL(url.hash.slice(1), origin);
    }
    const path = url.pathname.replace(/^\/m\//, "/").replace(/^\/discover\/toplist\/?$/, "/playlist");
    const parts = /^\/(song|playlist|artist|album)(?:\/(\d+))?\/?$/.exec(path);
    if (!parts) return;
    const ids = url.searchParams.getAll("id");
    if (parts[2]) ids.push(parts[2]);
    const id = positive(ids[0]);
    if (ids.length === 1 && id) return { kind: parts[1] as NetEaseLink["kind"], id };
  }

  static isShortShare(value: string): boolean {
    return !!shortCode(value);
  }

  async resolveShare(value: string, signal?: AbortSignal): Promise<NetEaseLink | undefined> {
    signal?.throwIfAborted();
    const code = shortCode(value);
    if (!code) return NetEaseCatalog.parseShare(value);
    // Never follow a redirect or request the target. Only extract a catalog ID.
    const location = await this.request(`https://163cn.tv${code}`, "HEAD", signal, async response => {
      if (![301, 302, 303, 307, 308].includes(response.status)) throw failure(response.status);
      return response.headers.get("location");
    });
    return location?.startsWith("https://") ? NetEaseCatalog.parseShare(location) : undefined;
  }

  async featured(kind: "album" | "artist", signal: AbortSignal) {
    const data = kind === "album"
      ? await this.get("album/new", { area: "ALL", offset: "0", limit: "12" }, signal)
      : await this.get("artist/top", { offset: "0", limit: "12" }, signal);
    return collections(kind === "album" ? data.albums : data.artists, kind, 12);
  }

  async comments(song: number, offset: number, signal: AbortSignal): Promise<SourcePageRows<SourceComment>> {
    if (!positive(song) || !Number.isSafeInteger(offset) || offset < 0 || offset > 100_000) throw failure(404);
    const generation = this.generation;
    const data = await this.get("v1/resource/comments/R_SO_4_" + song,
      { limit: "30", offset: String(offset) }, signal);
    this.assertOnline(signal, generation);
    const recent = data.comments;
    const highlights = offset ? [] : data.hotComments ?? [];
    if (!Array.isArray(recent) || !Array.isArray(highlights)) throw failure();
    if (recent.length > 100 || highlights.length > 100) throw oversized();
    const prior = this.discussion.get(song);
    const ids = new Set(offset && prior?.next === offset ? prior.ids : []);
    const rows: SourceComment[] = [];
    for (const value of [...highlights, ...recent]) {
      const item = row(value), key = positive(item.commentId);
      const body = text(item.content, 2000);
      if (!key || !body || ids.has(String(key)) || item.deleted || item.visible === false || item.blocked) continue;
      const id = String(key);
      ids.add(id);
      rows.push({ id, text: body, author: text(row(item.user).nickname, 80) || "匿名",
        likes: positive(item.likedCount) ?? 0, liked: item.liked === true });
    }
    // Pinned comments do not consume positions in the recent-comment feed.
    const cursor = searchCursor(offset, 30, recent.length, data.more, data.total);
    this.discussion.delete(song);
    if (cursor.more && rows.length) {
      this.discussion.set(song, { next: cursor.nextOffset, ids: Array.from(ids).slice(-300) });
      if (this.discussion.size > 16) this.discussion.delete(this.discussion.keys().next().value!);
    }
    return { rows, ...cursor };
  }

  async charts(signal?: AbortSignal): Promise<CollectionRef[]> {
    return collections((await this.get("toplist/detail", {}, signal)).list, "playlist");
  }

  async recommendations(limit = 12, category = "全部", signal?: AbortSignal): Promise<CollectionRef[]> {
    const size = Math.min(positive(limit) ?? 12, pageSize);
    const data = await this.get("playlist/list", {
      cat: text(category).slice(0, 64) || "全部", order: "hot", limit: String(size), offset: "0",
    }, signal);
    return collections(data.playlists, "playlist", size);
  }

  async songs(inCollection: CollectionRef, signal?: AbortSignal,
              onCollection?: (details: CollectionRef) => void): Promise<Track[]> {
    const generation = this.generation;
    const { kind, id, source } = inCollection;
    if (!positive(id) || (source !== undefined && source !== "netease")) throw failure(404);
    // A pasted share only supplies a kind and an ID. Use the same response
    // for its header and tracks, including the total when rows are restricted.
    const result = (item: Row, rows: unknown) => {
      this.assertOnline(signal, generation);
      if (item.id != null && positive(item.id) !== id) throw failure(404);
      const songs = tracks(rows, kind === "album" ? item : undefined);
      if (onCollection) {
        const details = collections([{ ...item, id }], kind, 1)[0];
        if (details) onCollection({
          ...inCollection, ...details,
          artwork: details.artwork ?? inCollection.artwork,
          count: details.count || inCollection.count || songs.length,
          subtitle: details.subtitle || inCollection.subtitle,
        });
      }
      this.assertOnline(signal, generation);
      return songs;
    };
    if (kind === "playlist") {
      const data = await this.get("playlist/detail", { id: String(id) }, signal);
      const list = row(data.result ?? data.playlist);
      const index = list.trackIds;
      if (!Array.isArray(index) || !index.length) return result(list, list.tracks);
      if (index.length > 10_000) throw oversized();
      const known = result({ ...list, trackCount: positive(list.trackCount) ?? index.length }, list.tracks ?? []);
      const order = new Set<number>();
      for (const entry of index) {
        const key = positive(row(entry).id);
        if (key) order.add(key);
      }
      if (!order.size) return known;
      const byID = new Map(known.map(track => [Number(track.id.slice(8)), track]));
      const missing = Array.from(order).filter(key => !byID.has(key));
      // A provider can send a complete index with only a preview of the tracks.
      // Request missing public metadata in bounded batches, never media URLs.
      for (let start = 0; start < missing.length; start += 100) {
        this.assertOnline(signal, generation);
        const batch = missing.slice(start, start + 100);
        const records = await this.details(batch, signal);
        this.assertOnline(signal, generation);
        const wanted = new Set(batch);
        for (const track of records) {
          const key = Number(track.id.slice(8));
          if (wanted.delete(key)) byID.set(key, track);
        }
      }
      return Array.from(order).flatMap(key => byID.get(key) ?? []);
    }
    if (kind === "artist") {
      const data = await this.get(`artist/${id}`, {}, signal);
      return result(row(data.artist), data.hotSongs);
    }
    const data = await this.get(`album/${id}`, {}, signal);
    const album = row(data.album);
    return result(album, album.songs ?? data.songs);
  }

  async searchSongs(keyword: string, offset = 0, limit = 30, signal?: AbortSignal,
                    onRows?: (songs: Track[]) => void): Promise<SourcePageRows<Track>> {
    const generation = this.generation;
    const { rows, ...cursor } = await this.search(keyword, "song", offset, limit, signal);
    this.assertOnline(signal, generation);
    const songs = tracks(rows);
    // Search omits most cover URLs. A single optional batch preserves order and avoids N+1 calls.
    const missing = songs.filter(song => !song.artwork).map(song => Number(song.id.slice(8)));
    if (missing.length) {
      // A view can show the first response immediately while the optional batch is in flight.
      onRows?.(songs);
      this.assertOnline(signal, generation);
      try {
        const details = await this.details([...new Set(missing)], signal, 1800);
        this.assertOnline(signal, generation);
        const covers = new Map(details.map(track => [track.id, track.artwork]));
        return { ...cursor, rows: songs.map(song => song.artwork ? song : { ...song, artwork: covers.get(song.id) }) };
      } catch {
        this.assertOnline(signal, generation);
        // Keep successful search results if optional artwork is unavailable.
      }
    }
    return { ...cursor, rows: songs };
  }

  async suggest(keyword: string, signal: AbortSignal) {
    const generation = this.generation, query = suggestionText(keyword);
    const result = await this.search(query, "song", 0, 8, signal);
    this.assertOnline(signal, generation);
    // Never run the cover lookup, open an account or request a second page.
    const items = tracks(result.rows);
    return matchingLabels(query, items.map(item =>
      [item.title, item.artist === "未知歌手" ? "" : item.artist, item.album]));
  }

  async searchCollections(keyword: string, kind: CollectionKind, offset = 0, limit = 30,
                          signal?: AbortSignal): Promise<SourcePageRows<CollectionRef>> {
    const { rows, ...cursor } = await this.search(keyword, kind, offset, limit, signal);
    return { ...cursor, rows: collections(rows, kind) };
  }

  async song(id: number, signal?: AbortSignal): Promise<Track> {
    if (!positive(id)) throw failure(404);
    const track = (await this.details([id], signal)).find(entry => entry.id === `netease:${id}`);
    if (!track) throw failure(404);
    return track;
  }

  private async details(ids: number[], signal?: AbortSignal, timeout?: number): Promise<Track[]> {
    return tracks((await this.get("song/detail/", { ids: JSON.stringify(ids) }, signal, timeout)).songs);
  }

  private async search(keyword: string, kind: NetEaseLink["kind"], offset: number, limit: number,
                       signal?: AbortSignal): Promise<SourcePageRows<unknown>> {
    const generation = this.generation;
    this.assertOnline(signal);
    const s = text(keyword).slice(0, 128);
    const start = positive(offset) ?? 0, size = Math.min(positive(limit) ?? 0, pageSize);
    if (!s || !size || !Number.isSafeInteger(start + size)) return { rows: [], nextOffset: start, more: false };
    const data = await this.get("search/get", {
      s, type: String(searchTypes[kind]), limit: String(size), offset: String(start),
    }, signal);
    this.assertOnline(signal, generation);
    const result = row(data.result), items = result[searchFields[kind]] ?? [];
    if (!Array.isArray(items)) throw failure();
    if (items.length > maxRows) throw oversized();
    const rows = items.slice(0, size);
    return { rows, ...searchCursor(start, size, rows.length, result.hasMore, result[kind + "Count"]) };
  }

  private get(path: string, query: Record<string, string>, signal?: AbortSignal, timeout?: number): Promise<Row> {
    const params = new URLSearchParams(query).toString();
    const url = `${origin}/api/${path}${params ? "?" + params : ""}`;
    return this.request(url, "GET", signal, (response, active) => {
      if (!response.ok) throw failure(response.status);
      return readJSON(response, active);
    }, timeout);
  }

  private async request<T>(url: string, method: "GET" | "HEAD", signal: AbortSignal | undefined,
                           read: (response: Response, active: AbortSignal) => Promise<T>, budget = 10_000): Promise<T> {
    this.assertOnline(signal);
    const generation = this.generation;
    const controller = new AbortController();
    const cancel = () => controller.abort();
    signal?.addEventListener("abort", cancel, { once: true });
    const timeout = setTimeout(cancel, budget);
    this.pending.set(controller, timeout);
    let response: Response | undefined;
    try {
      response = await this.fetcher(url, {
        method, signal: controller.signal, redirect: "manual", credentials: "omit", cache: "no-store",
        headers: { Accept: "application/json, text/plain" },
      });
      controller.signal.throwIfAborted();
      if (response.redirected) throw failure();
      const result = await read(response, controller.signal);
      controller.signal.throwIfAborted();
      this.assertOnline(signal, generation);
      return result;
    } catch (error) {
      this.assertOnline(signal, generation);
      if (controller.signal.aborted) throw new CatalogError("timeout", "网易云音乐响应超时，请重试。");
      if (error instanceof CatalogError) throw error;
      throw new CatalogError("network", "无法连接网易云音乐，请检查网络后重试。");
    } finally {
      clearTimeout(timeout);
      this.pending.delete(controller);
      signal?.removeEventListener("abort", cancel);
      if (response?.body && !response.body.locked) void response.body.cancel().catch(() => {});
    }
  }
}
