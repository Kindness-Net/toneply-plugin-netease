import { SourceError } from "./host/audioSource";
import type { CollectionRef, Track } from "./host/media";
import type { CloudList, Show, SourceActions, SourcePageRows } from "./host/source";
import { NetEaseCatalog } from "./catalog";
import { list, positive, row, text } from "./eapi";
import { mapSong, songIdOf, type NetEaseSession } from "./netease";

const pageSize = 50;

function validNumericId(raw: string): number {
  const n = positive(raw);
  if (!n) throw new SourceError("unavailable");
  return n;
}

function validOffset(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new SourceError("format");
  return value;
}

function validTitle(value: string): string {
  const clean = text(value, 80);
  if (!clean) throw new SourceError("format");
  return clean;
}

async function fetchSongDetails(session: NetEaseSession, ids: number[], signal: AbortSignal): Promise<Track[]> {
  if (!ids.length) return [];
  const unique = [...new Set(ids)];
  const found = new Map<number, Track>();
  for (let at = 0; at < unique.length; at += 100) {
    const batch = unique.slice(at, at + 100);
    const body = await session.call("/api/v3/song/detail", {
      c: JSON.stringify(batch.map(id => ({ id }))),
    }, signal);
    for (const item of list(body.songs)) {
      const track = mapSong(item);
      const id = track && songIdOf(track.id);
      if (track && id) found.set(id, track);
    }
  }
  return ids.map(id => found.get(id)).filter((t): t is Track => !!t);
}

function mapCloudList(raw: unknown, uid: number): CloudList | undefined {
  const item = row(raw);
  const id = positive(item.id);
  const title = text(item.name, 200);
  if (!id || !title) return;
  const creatorId = positive(row(item.creator).userId ?? item.userId);
  const owned = creatorId === uid;
  const fixed = owned && Number(item.specialType) === 5;
  return {
    id: String(id),
    title,
    count: positive(item.trackCount) ?? 0,
    owned,
    ...(fixed ? { fixed: true } : {}),
  };
}

function mapAlbumCollection(raw: unknown): CollectionRef | undefined {
  const item = row(raw);
  const id = positive(item.id);
  const title = text(item.name, 200);
  if (!id || !title) return;
  const artists = list(item.artists).map(a => text(row(a).name)).filter(Boolean).join(" / ");
  return {
    source: "netease",
    kind: "album",
    id,
    title,
    subtitle: artists || "网易云音乐",
    count: positive(item.size) ?? 0,
    artwork: NetEaseCatalog.artworkURL(text(item.picUrl)),
  };
}

function mapShow(raw: unknown, subscribed = true): Show | undefined {
  const item = row(raw);
  const id = positive(item.id);
  const title = text(item.name, 160);
  if (!id || !title) return;
  const subtitle = text(row(item.dj).nickname || item.desc, 160) || undefined;
  return {
    id: String(id),
    title,
    ...(subtitle ? { subtitle } : {}),
    subscribed: item.subed !== undefined ? Boolean(item.subed) : subscribed,
  };
}

function mapEpisode(raw: unknown): Track | undefined {
  const program = row(raw);
  const main = row(program.mainSong);
  const id = positive(main.id);
  const title = text(program.name) || text(main.name);
  if (!id || !title) return;
  const radio = row(program.radio);
  const artist = text(row(program.dj).nickname) || text(radio.name) || "网易云播客";
  const pic = text(program.coverUrl ?? radio.picUrl ?? row(main.album).picUrl);
  const durationMs = positive(program.duration ?? main.duration) ?? 0;
  return {
    id: `netease:${id}`,
    title,
    artist,
    album: text(radio.name),
    artwork: NetEaseCatalog.artworkURL(pic),
    duration: durationMs / 1000,
  };
}

export function createLibraryActions(session: NetEaseSession): Partial<SourceActions> {
  let likeCache: { uid: number; at: number; ids: number[] } | undefined;

  async function likedIds(signal: AbortSignal): Promise<number[]> {
    const me = session.requireMember();
    if (likeCache && likeCache.uid === me.uid && Date.now() - likeCache.at < 60_000) {
      return likeCache.ids;
    }
    const body = await session.call("/api/song/like/get", { uid: me.uid }, signal, true);
    const ids = list(body.ids).map(positive).filter((n): n is number => !!n);
    if (session.account()?.uid === me.uid) likeCache = { uid: me.uid, at: Date.now(), ids };
    return ids;
  }

  return {
    async profile(_, signal) {
      return session.refreshProfile(signal);
    },

    async signOut(_, signal) {
      likeCache = undefined;
      await session.signOut(signal);
    },

    async playlists({ offset }, signal): Promise<SourcePageRows<CloudList>> {
      const me = session.requireMember();
      const start = validOffset(offset);
      const body = await session.call("/api/user/playlist", {
        uid: me.uid, limit: pageSize, offset: start, includeVideo: false,
      }, signal, true);
      const rawRows = list(body.playlist);
      const rows = rawRows.map(item => mapCloudList(item, me.uid)).filter((x): x is CloudList => !!x);
      return {
        rows,
        more: Boolean(body.more) && rawRows.length > 0,
        nextOffset: start + rawRows.length,
      };
    },

    async playlist({ id, offset }, signal): Promise<SourcePageRows<Track>> {
      session.requireMember();
      const pid = validNumericId(id);
      const start = validOffset(offset);
      const body = await session.call("/api/v6/playlist/detail", { id: pid, n: 100_000, s: 0 }, signal, true);
      const pl = row(body.playlist);
      if (!positive(pl.id)) throw new SourceError("unavailable");
      const allIds = list(pl.trackIds).map(item => positive(row(item).id)).filter((n): n is number => !!n);
      if (allIds.length) {
        const slice = allIds.slice(start, start + pageSize);
        const rows = await fetchSongDetails(session, slice, signal);
        return { rows, more: start + slice.length < allIds.length, nextOffset: start + slice.length };
      }
      const fallback = list(pl.tracks).map(item => mapSong(item)).filter((t): t is Track => !!t);
      const rows = fallback.slice(start, start + pageSize);
      return { rows, more: start + rows.length < fallback.length, nextOffset: start + rows.length };
    },

    async createPlaylist({ title }, signal): Promise<CloudList> {
      const me = session.requireMember();
      const name = validTitle(title);
      const body = await session.call("/api/playlist/create", {
        name, privacy: "0", type: "NORMAL",
      }, signal, true);
      const created = mapCloudList(body.playlist, me.uid);
      if (!created) throw new SourceError("format");
      return { ...created, owned: true };
    },

    async renamePlaylist({ id, title }, signal) {
      session.requireMember();
      await session.call("/api/playlist/update/name", {
        id: validNumericId(id), name: validTitle(title),
      }, signal, true);
    },

    async deletePlaylist({ id }, signal) {
      session.requireMember();
      await session.call("/api/playlist/remove", {
        ids: JSON.stringify([validNumericId(id)]),
      }, signal, true);
    },

    async addToPlaylist({ id, trackId }, signal) {
      session.requireMember();
      const pid = validNumericId(id);
      const sid = songIdOf(trackId);
      if (!sid) throw new SourceError("unmatched");
      await session.call("/api/playlist/manipulate/tracks", {
        pid, trackIds: JSON.stringify([sid]), op: "add", imme: "true",
      }, signal, true);
    },

    async removeFromPlaylist({ id, trackId }, signal) {
      session.requireMember();
      const pid = validNumericId(id);
      const sid = songIdOf(trackId);
      if (!sid) throw new SourceError("unmatched");
      await session.call("/api/playlist/manipulate/tracks", {
        pid, trackIds: JSON.stringify([sid]), op: "del", imme: "true",
      }, signal, true);
    },

    async movePlaylistTrack({ id, from, to }, signal) {
      session.requireMember();
      const pid = validNumericId(id);
      const body = await session.call("/api/v6/playlist/detail", { id: pid, n: 100_000, s: 0 }, signal, true);
      const pl = row(body.playlist);
      const ids = list(pl.trackIds).map(item => positive(row(item).id)).filter((n): n is number => !!n);
      if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < 0 || from >= ids.length || to >= ids.length) {
        throw new SourceError("format");
      }
      if (from === to) return;
      const [moved] = ids.splice(from, 1);
      ids.splice(to, 0, moved);
      await session.call("/api/playlist/manipulate/tracks", {
        pid, trackIds: JSON.stringify(ids), op: "update",
      }, signal, true);
    },

    async liked({ offset }, signal): Promise<SourcePageRows<Track>> {
      const start = validOffset(offset);
      const ids = await likedIds(signal);
      const slice = ids.slice(start, start + pageSize);
      const rows = await fetchSongDetails(session, slice, signal);
      return { rows, more: start + slice.length < ids.length, nextOffset: start + slice.length };
    },

    async like({ id, on }, signal) {
      session.requireMember();
      const sid = songIdOf(id);
      if (!sid) throw new SourceError("unmatched");
      await session.call("/api/radio/like", {
        trackId: sid, like: Boolean(on), alg: "itembased", time: "3",
      }, signal, true);
      likeCache = undefined;
    },

    async recent({ offset }, signal): Promise<SourcePageRows<Track>> {
      session.requireMember();
      const start = validOffset(offset);
      const body = await session.call("/api/play-record/song/list", { limit: 100 }, signal, true);
      const all = list(row(body.data).list)
        .map(entry => mapSong(row(entry).data))
        .filter((t): t is Track => !!t);
      const rows = all.slice(start, start + pageSize);
      return { rows, more: start + rows.length < all.length, nextOffset: start + rows.length };
    },

    async saveAlbum({ id, on }, signal) {
      session.requireMember();
      await session.call("/api/album/" + (on ? "sub" : "unsub"), { id: validNumericId(id) }, signal, true);
    },

    async savedAlbums({ offset }, signal): Promise<SourcePageRows<CollectionRef>> {
      session.requireMember();
      const start = validOffset(offset);
      const body = await session.call("/api/album/sublist", {
        offset: start, limit: pageSize, total: true,
      }, signal, true);
      const rawRows = list(body.data);
      const rows = rawRows.map(mapAlbumCollection).filter((c): c is CollectionRef => !!c);
      const total = positive(body.count) ?? 0;
      const more = typeof body.hasMore === "boolean" ? body.hasMore : start + rawRows.length < total;
      return { rows, more, nextOffset: start + rawRows.length };
    },

    async followArtist({ id, on }, signal) {
      session.requireMember();
      const aid = validNumericId(id);
      await session.call("/api/artist/" + (on ? "sub" : "unsub"), {
        artistId: aid, artistIds: JSON.stringify([aid]),
      }, signal, true);
    },

    async fm(_, signal) {
      return session.fm(signal);
    },

    async stations({ offset }): Promise<SourcePageRows<Show>> {
      session.requireMember();
      const start = validOffset(offset);
      if (start > 0) return { rows: [], more: false, nextOffset: start };
      return {
        rows: [{ id: "personal-fm", title: "私人 FM", subtitle: "根据你的听歌口味持续推荐" }],
        more: false,
        nextOffset: 1,
      };
    },

    async stationNext({ id }, signal) {
      if (id !== "personal-fm") throw new SourceError("unavailable");
      return session.fm(signal);
    },

    async shows({ offset }, signal): Promise<SourcePageRows<Show>> {
      session.requireMember();
      const start = validOffset(offset);
      const body = await session.call("/api/djradio/get/subed", {
        offset: start, limit: pageSize, total: true,
      }, signal, true);
      const rawRows = list(body.djRadios);
      const rows = rawRows.map(item => mapShow(item, true)).filter((s): s is Show => !!s);
      return { rows, more: Boolean(body.hasMore) && rawRows.length > 0, nextOffset: start + rawRows.length };
    },

    async show({ id, offset }, signal): Promise<SourcePageRows<Track>> {
      const rid = validNumericId(id);
      const start = validOffset(offset);
      const body = await session.call("/api/dj/program/byradio", {
        radioId: rid, offset: start, limit: pageSize, asc: false,
      }, signal);
      const rawRows = list(body.programs);
      const rows = rawRows.map(mapEpisode).filter((t): t is Track => !!t);
      const total = positive(body.count) ?? 0;
      const more = typeof body.more === "boolean" ? body.more : start + rawRows.length < total;
      return { rows, more, nextOffset: start + rawRows.length };
    },

    async subscribeShow({ id, on }, signal) {
      session.requireMember();
      await session.call("/api/djradio/" + (on ? "sub" : "unsub"), { id: validNumericId(id) }, signal, true);
    },

    async likeComment({ trackId, id, on }, signal) {
      session.requireMember();
      const sid = songIdOf(trackId);
      if (!sid) throw new SourceError("unmatched");
      const cid = validNumericId(id);
      await session.call("/api/v1/comment/" + (on ? "like" : "unlike"), {
        threadId: `R_SO_4_${sid}`, commentId: cid,
      }, signal, true);
    },
  };
}
