import type { CloudList, Show, SourceHome, SourcePageRows, SourceProfile } from "./host/source";
import type { Track } from "./host/media";
import { SourceError } from "./host/audioSource";
import type { LibraryOperation } from "./neteaseApi";

type Row = Record<string, unknown>;
const pageSize = 30;

export interface LibraryContext {
  call(operation: LibraryOperation, payload: Row): Promise<Row>;
  track(raw: unknown): Track | undefined;
  songID(id: string): Promise<string>;
}

function record(value: unknown) {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Row : {};
}
function entries(value: unknown, max = 500) {
  if (!Array.isArray(value) || value.length > max) throw new SourceError("format");
  return value;
}
function number(value: unknown) {
  const n = typeof value === "string" && /^[0-9]{1,15}$/.test(value) ? Number(value) : value;
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}
function start(value: number) {
  if (!Number.isSafeInteger(value) || value < 0 || value >= 100_000) throw new SourceError("format");
  return value;
}
function label(value: unknown, limit = 240) {
  return typeof value === "string" ? value.replace(/[\p{Cc}\p{Cs}\u202a-\u202e\u2066-\u2069]/gu, " ")
    .trim().slice(0, limit).replace(/[\uD800-\uDBFF]$/, "") : "";
}
function identifier(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_+/=-]{1,256}$/.test(value);
}
function hasMore(data: Row, consumed: number, offset: number, total: unknown) {
  if (!consumed) return false;
  if (typeof data.hasMore === "boolean") return data.hasMore;
  const count = number(total);
  return count === undefined ? consumed >= pageSize : offset + consumed < count;
}
function tracks(context: LibraryContext, data: unknown, max = 500) {
  const raw = entries(data, max);
  const rows: Track[] = [];
  const seen = new Set<string>();
  for (const value of raw) {
    const track = context.track(value);
    if (!track || seen.has(track.id)) continue;
    seen.add(track.id);
    rows.push(track);
  }
  return { rows, consumed: raw.length };
}

type LibraryCursor = { next: number; offset: number; owned: boolean };
export class CloudLibrary {
  private cursor?: LibraryCursor;
  private readonly lists = new Map<string, CloudList>();
  private star?: string;
  private scenes = new Map<string, { type: string; code: string }>();
  private displayed?: { list: string; ids: string[]; next: number };

  clear() {
    this.cursor = undefined;
    this.lists.clear();
    this.star = undefined;
    this.scenes.clear();
    this.displayed = undefined;
  }

  async personalized(ctx: LibraryContext): Promise<SourceHome> {
    const data = await ctx.call("personalized", {});
    const songs = tracks(ctx, data.songListVos, 12).rows;
    return { title: "私人定制", sections: [{ title: label(data.title) || "为你推荐", tracks: songs }] };
  }

  async stations(ctx: LibraryContext, offset: number): Promise<SourcePageRows<Show>> {
    if (start(offset)) return { rows: [], nextOffset: offset, more: false };
    const data = await ctx.call("stations", {});
    const rows: Show[] = [];
    const scenes = new Map<string, { type: string; code: string }>();
    for (const raw of entries(data.categoryList, 20)) {
      const group = record(raw), type = group.type;
      if (type !== "scene" && type !== "mode") continue;
      for (const value of entries(group.detailList, 150)) {
        const item = record(value), code = item.code, title = label(item.title);
        if (!title || typeof code !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(code)) continue;
        const id = type + "-" + code;
        if (scenes.has(id) || scenes.size >= 250) continue;
        scenes.set(id, { type, code });
        rows.push({ id, title, subtitle: label(item.subTitle) });
      }
    }
    this.scenes = scenes;
    return { rows, nextOffset: rows.length, more: false };
  }

  async roaming(ctx: LibraryContext, id?: string): Promise<Track[]> {
    const selection = id === undefined ? { type: "mode", code: "DEFAULT" } : this.scenes.get(id);
    if (!selection) throw new SourceError("unavailable");
    const data = await ctx.call("roaming", selection);
    return tracks(ctx, data.records, 3).rows;
  }

  async profile(ctx: LibraryContext): Promise<SourceProfile> {
    const data = await ctx.call("profile", {});
    const name = label(data.nickname, 80);
    if (!name) throw new SourceError("format");
    const bio = label(data.signature, 300);
    const memberships = Array.isArray(data.fullVipDetail) ? data.fullVipDetail.slice(0, 32).map(record) : [];
    const active = memberships.filter(item => (number(item.expireTime) ?? 0) > Date.now()).map(item => number(item.type));
    const membership = active.includes(15) ? "黑胶 SVIP" : active.includes(6) ? "黑胶 VIP" : undefined;
    return { name, ...(bio ? { bio } : {}), ...(membership ? { membership } : {}) };
  }

  async playlists(ctx: LibraryContext, offset: number): Promise<SourcePageRows<CloudList>> {
    const position = start(offset);
    const cursor = position ? this.cursor : { owned: true, next: 0, offset: 0 };
    if (!cursor || cursor.next !== position) throw new SourceError("unavailable");
    // The created and subscribed collections have independent offsets. Never
    // use a displayed row index when advancing either one.
    const rows: CloudList[] = [], seen = new Set<string>();
    let current = cursor, consumed = 0, next: LibraryCursor | undefined;
    for (let i = 0; i < 2; i++) {
      const { owned } = current;
      const data = await ctx.call(owned ? "created" : "collected", { limit: pageSize, offset: current.offset });
      const records = entries(data.records, pageSize + 1);
      for (const entry of records) {
        const raw = record(entry), id = raw.id, title = label(raw.name);
        if (!identifier(id) || !title || raw.deleted || raw.visible === false || seen.has(id) ||
            (position && this.lists.has(id))) continue;
        seen.add(id);
        const fixed = !owned || id === this.star || number(raw.specialType) === 5;
        rows.push({ id, title, count: number(raw.trackCount) ?? 0, owned, fixed });
      }
      // A full created page can be followed by the special hearts list.
      // It must not consume the first ordinary entry on the next page.
      const ordinary = records.length === pageSize + 1 && owned &&
        number(record(records[pageSize]).specialType) === 5 ? pageSize : records.length;
      consumed += records.length;
      if (hasMore(data, ordinary, current.offset, data.recordCount)) {
        next = { owned, next: position + consumed, offset: current.offset + ordinary };
        break;
      }
      if (!owned) break;
      current = { owned: false, next: position + consumed, offset: 0 };
      if (rows.length) { next = current; break; }
    }
    if (!position) this.lists.clear();
    for (const list of rows) this.lists.set(list.id, { ...list });
    while (this.lists.size > 5000) this.lists.delete(this.lists.keys().next().value!);
    this.cursor = next;
    return { rows, nextOffset: position + consumed, more: !!next };
  }

  async playlist(ctx: LibraryContext, id: string, offset: number): Promise<SourcePageRows<Track>> {
    if (!identifier(id)) throw new SourceError("format");
    const data = await ctx.call("listTracks", { playlistId: id, offset: start(offset), limit: pageSize });
    if (data.id !== id) throw new SourceError("unmatched");
    const page = tracks(ctx, data.tracks, pageSize);
    if (this.lists.get(id)?.owned && id !== this.star) {
      const old = this.displayed;
      const ids = offset === 0 ? [] : old?.list === id && old.next === offset ? old.ids : undefined;
      if (ids && ids.length + page.rows.length <= 5000) {
        ids.push(...page.rows.map(track => track.id));
        this.displayed = { list: id, ids, next: offset + page.consumed };
      } else this.displayed = undefined;
    }
    return { rows: page.rows, nextOffset: offset + page.consumed,
      more: hasMore(data, page.consumed, offset, data.trackCount) };
  }

  async like(ctx: LibraryContext, id: string, on: boolean) {
    if (typeof on !== "boolean") throw new SourceError("format");
    const songId = await ctx.songID(id);
    await ctx.call("like", { songId, isLike: on });
  }

  async edit(ctx: LibraryContext, id: string, trackId: string, removeAt?: number) {
    const list = this.lists.get(id);
    if (!list?.owned || list.fixed || id === this.star) throw new SourceError("denied");
    const view = this.displayed;
    if (removeAt !== undefined && (!Number.isSafeInteger(removeAt) || removeAt < 0 ||
        view?.list !== id || view.ids[removeAt] !== trackId)) throw new SourceError("unmatched");
    const songId = await ctx.songID(trackId);
    // Recheck after translating a public ID. The user may have reloaded or
    // switched lists before the platform supplied the recording identity.
    if (this.lists.get(id) !== list || list.fixed || (removeAt !== undefined && this.displayed !== view))
      throw new SourceError("unmatched");
    await ctx.call(removeAt === undefined ? "addSong" : "removeSong", { playlistId: id, songId });
    if (this.displayed?.list === id) this.displayed = undefined;
  }

  async liked(ctx: LibraryContext, offset: number) {
    start(offset);
    if (!this.star) {
      const star = await ctx.call("star", {});
      if (!identifier(star.id)) throw new SourceError("format");
      this.star = star.id;
      const known = this.lists.get(star.id);
      if (known) known.fixed = true;
    }
    return this.playlist(ctx, this.star, offset);
  }

  async recent(ctx: LibraryContext, offset: number): Promise<SourcePageRows<Track>> {
    // The service exposes a bounded history snapshot, not numbered pages.
    if (start(offset)) return { rows: [], more: false, nextOffset: offset };
    const data = await ctx.call("recent", {});
    const page = tracks(ctx, data.songListVo, 300);
    return { rows: page.rows, nextOffset: page.consumed, more: false };
  }
}
