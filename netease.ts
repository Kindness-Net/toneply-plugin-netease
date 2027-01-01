import { batch, signal } from "nsh";
import { qualityRequest } from "./quality";
import { SourceError, type Stream } from "./host/audioSource";
import { cloudID, openID, trackSource, type Track } from "./host/media";
import type { NetEaseCatalog } from "./catalog";
import { CloudLibrary, type LibraryContext } from "./library";
import { ApiError, openSong, type NetEaseApi, type OpenSong } from "./neteaseApi";
import type { LyricDocument } from "./host/lyrics";
import type { MediaQuery, SourceActions, SourcePageRows } from "./host/source";
import { matchTrack } from "./matching";

type API = Pick<NetEaseApi, "guest" | "qr" | "poll" | "search" | "detail" | "stream" | "lyrics" | "library">;
type Access = { open(path: string): Promise<string>; close(handle: string): void; qr(text: string): string };
type Status = "disconnected" | "connecting" | "guest" | "member";
type Session = { handle: string; token: string; epoch: AbortController };
type Lookup = { promise: Promise<string>; controller: AbortController; users: number };

const noAccount = "未连接开放平台，仍可浏览公开曲库。";
const clean = (v: string) => v.trim().toLowerCase().replace(/\s+/g, " ");
function describe(e: unknown) {
  switch ((e as { code?: string } | null)?.code) {
    case "ERR_ACCESS_DENIED": return "授权文件无法读取，请重新选择本机 JSON 文件。";
    case "ERR_PROFILE_FORMAT": return "请检查授权文件大小和 appId、privateKey、device 字段。";
    case "ERR_PROFILE_KEY": return "私钥格式不支持，请核对应用授权文件。";
  }
  if (e instanceof ApiError) {
    if (e.reason === "denied" || e.reason === "signIn" || e.reason === "expired")
      return "平台未接受应用授权，请核对授权文件与设备信息。";
    return e.message;
  }
  return "无法连接网易云开放平台，请核对授权文件并重试。";
}

function live(signal: AbortSignal) {
  if (signal.aborted) throw new DOMException("操作已取消。", "AbortError");
}

function project(song: OpenSong): Track {
  const { title, artist, album, artwork, duration } = song;
  return { id: "netease-open:" + song.id, title, artist, album, duration, ...(artwork ? { artwork } : {}) };
}

// App credentials, the anonymous token and the optional personal session have
// different lifetimes. None of them belongs to the library, history or queue.
export class NetEaseSession {
  readonly status = signal<Status>("disconnected");
  // A computed created outside a mounted view belongs to the host's lifetime
  // and can retain this session after uninstall. Read the live signal directly.
  connected() {
    const status = this.status();
    return status === "guest" || status === "member";
  }
  readonly scanning = signal(false);
  readonly matrix = signal<string[]>([]);
  readonly notice = signal(noAccount);
  private pending?: AbortController;
  private auth?: Session;
  private guest = "";
  private expires = 0;
  private scan?: AbortController;
  private pollTimer?: number;
  private scanDeadline?: number;
  private library = new CloudLibrary();
  private readonly ids = new Map<number, string>();
  private readonly lookups = new Map<number, Lookup>();

  constructor(
    private readonly access: Access,
    private readonly api: API,
    private readonly changed: (expired?: boolean) => void,
    private readonly online: () => boolean,
    private readonly catalog?: Pick<NetEaseCatalog, "song">,
  ) {}

  async connect(path: string): Promise<void> {
    if (!path || !this.online()) return;
    this.disconnect();
    const request = this.pending = new AbortController();
    this.status.set("connecting");
    this.notice.set("正在验证应用授权…");
    let handle: string | undefined;
    try {
      handle = await this.access.open(path);
      live(request.signal);
      if (!this.online()) return;
      const token = await this.api.guest(handle, request.signal);
      live(request.signal);
      if (!this.online()) return;
      if (!token) throw new ApiError("format");
      this.guest = token;
      this.auth = { handle, token, epoch: new AbortController() };
      handle = undefined;
      batch(() => {
        this.status.set("guest");
        this.notice.set("已连接开放平台，当前以游客身份使用。");
      });
      this.changed();
    } catch (e) {
      if (!request.signal.aborted) this.notice.set(describe(e));
    } finally {
      if (handle) this.access.close(handle);
      if (this.pending === request) {
        this.pending = undefined;
        if (!this.auth) {
          this.status.set("disconnected");
          if (!this.online()) this.notice.set(noAccount);
        }
      }
    }
  }

  cancelScan() {
    clearTimeout(this.pollTimer);
    clearTimeout(this.scanDeadline);
    this.scan?.abort();
    this.scan = undefined;
    batch(() => {
      this.matrix.set([]);
      if (this.scanning()) this.notice.set("已取消扫码，仍以游客身份使用。");
      this.scanning.set(false);
    });
  }

  async startScan(): Promise<void> {
    const auth = this.auth;
    if (!auth || !this.online() || this.status() !== "guest" || this.scanning()) return;
    const scan = this.scan = new AbortController();
    const current = () => this.scan === scan && this.auth === auth && !scan.signal.aborted;
    const stop = (message: string) => {
      if (!current()) return;
      this.cancelScan();
      this.notice.set(message);
    };
    const expired = "二维码已过期，请重新扫码。";
    const failed = "本次扫码未完成，请重试。";
    const failure = (e: unknown) => {
      if (!current()) return;
      if (e instanceof ApiError && e.reason === "expired") this.expire(auth);
      else stop(failed);
    };
    this.scanning.set(true);
    this.notice.set("正在获取二维码…");
    const until = Date.now() + 300000;
    this.scanDeadline = setTimeout(() => stop(expired), 300000);
    try {
      const { key, url } = await this.api.qr(auth.handle, this.guest, scan.signal);
      if (!current()) return;
      if (!this.online() || Date.now() >= until) return stop(expired);
      const rows = this.access.qr(url).split("\n");
      const size = rows.length;
      if (size < 21 || size > 177 || (size - 21) % 4 !== 0 ||
          rows.some(row => row.length !== size || /[^01]/.test(row))) return stop(failed);
      this.matrix.set(rows);
      this.notice.set("请用网易云音乐 App 扫码。");
      const poll = async () => {
        if (!current()) return;
        if (!this.online() || Date.now() >= until) return stop(expired);
        try {
          const reply = await this.api.poll(auth.handle, this.guest, key, scan.signal);
          if (!current()) return;
          if (!this.online() || Date.now() >= until || reply.status === 800) return stop(expired);
          if (reply.status === 803 && reply.token) {
            this.cancelScan();
            this.swap(auth.handle, reply.token, "member", "已扫码登录，可播范围以网易云授权为准。", reply.expiresIn);
            return;
          }
          if (reply.status !== 801 && reply.status !== 802) return stop(failed);
          this.notice.set(reply.status === 802 ? "已扫码，请在手机上确认。" : "请用网易云音乐 App 扫码。");
          this.pollTimer = setTimeout(() => { void poll(); }, 2000);
        } catch (e) { failure(e); }
      };
      this.pollTimer = setTimeout(() => { void poll(); }, 2000);
    } catch (e) { failure(e); }
  }

  private clearRequests() {
    const previous = this.auth;
    this.auth = undefined;
    previous?.epoch.abort();
    for (const entry of this.lookups.values()) entry.controller.abort();
    this.lookups.clear();
    this.ids.clear();
    this.library.clear();
    this.library = new CloudLibrary();
    this.expires = 0;
    return previous;
  }

  private swap(handle: string, token: string, status: "guest" | "member", message: string, ttl?: number, expired = false) {
    this.clearRequests();
    this.auth = { handle, token, epoch: new AbortController() };
    this.expires = ttl ? Date.now() + ttl * 1000 : 0;
    batch(() => { this.status.set(status); this.notice.set(message); });
    this.changed(expired);
  }

  signOut() {
    this.cancelScan();
    if (this.auth && this.status() === "member")
      this.swap(this.auth.handle, this.guest, "guest", "已退出个人账号，继续以游客身份使用。");
  }

  disconnect(expired = false) {
    this.cancelScan();
    this.pending?.abort();
    this.pending = undefined;
    const previous = this.clearRequests();
    this.guest = "";
    if (previous) this.access.close(previous.handle);
    batch(() => { this.status.set("disconnected"); this.notice.set(noAccount); });
    if (previous) this.changed(expired);
  }

  private expire(auth: Session) {
    if (auth !== this.auth) return;
    if (this.status() === "member")
      this.swap(auth.handle, this.guest, "guest", "登录已过期，请重新扫码。", undefined, true);
    else {
      this.disconnect(true);
      this.notice.set("应用授权已失效，请重新选择授权文件。");
    }
  }

  private requireOnline(request: AbortSignal) {
    live(request);
    if (!this.online()) throw new SourceError("offline");
  }

  private async request<T>(signal: AbortSignal,
    job: (auth: Session, signal: AbortSignal) => Promise<T>): Promise<T> {
    live(signal);
    if (!this.online()) throw new SourceError("offline");
    const auth = this.auth;
    if (!auth) throw new SourceError("setup");
    if (this.expires && Date.now() >= this.expires) {
      this.expire(auth);
      throw new SourceError("expired");
    }
    const controller = new AbortController();
    const cancel = () => controller.abort();
    signal.addEventListener("abort", cancel, { once: true });
    auth.epoch.signal.addEventListener("abort", cancel, { once: true });
    try {
      const result = await job(auth, controller.signal);
      live(controller.signal);
      if (!this.online()) throw new SourceError("offline");
      return result;
    } catch (e) {
      live(controller.signal);
      if (e instanceof SourceError) throw e;
      if (e instanceof ApiError) {
        if (e.reason === "expired" || (e.reason === "signIn" && this.status() === "member")) this.expire(auth);
        throw new SourceError(e.reason);
      }
      throw new SourceError("network");
    } finally {
      signal.removeEventListener("abort", cancel);
      auth.epoch.signal.removeEventListener("abort", cancel);
    }
  }

  private cloud<T>(signal: AbortSignal, run: (lib: CloudLibrary, ctx: LibraryContext) => Promise<T>) {
    return this.request(signal, async (auth, child) => {
      const { handle, token } = auth;
      if (this.status() !== "member") throw new SourceError("signIn");
      const lib = this.library;
      return run(lib, {
        call: async (operation, payload) => {
          this.requireOnline(child);
          const data = await this.api.library(handle, token, operation, payload, child);
          this.requireOnline(child);
          return data;
        },
        songID: async id => {
          this.requireOnline(child);
          if (trackSource({ id }) !== "netease") throw new SourceError("unmatched");
          const token = openID({ id });
          if (token) return token;
          const number = cloudID({ id });
          if (!number) throw new SourceError("unmatched");
          const cached = this.ids.get(number);
          if (cached) return cached;
          if (!this.catalog) throw new SourceError("unmatched");
          const track = await this.catalog.song(number, child);
          this.requireOnline(child);
          if (track.id !== id) throw new SourceError("unmatched");
          return this.identify(auth, track, child);
        },
        track: raw => {
          this.requireOnline(child);
          const value = openSong(raw);
          if (!value) return;
          if (value.originalId) this.remember(value.originalId, value.id);
          return project(value);
        },
      });
    });
  }

  personalized(signal: AbortSignal) {
    return this.cloud(signal, (lib, ctx) => lib.personalized(ctx));
  }

  libraryActions(): SourceActions {
    return {
      profile: async (_, signal) => {
        live(signal);
        return this.status() === "member" ? this.cloud(signal, (lib, ctx) => lib.profile(ctx)) : null;
      },
      signOut: async (_, signal) => {
        live(signal);
        if (this.status() === "member") this.signOut();
        else this.disconnect();
      },
      fm: (_, signal) => this.cloud(signal, (lib, ctx) => lib.roaming(ctx)),
      stations: ({ offset }, signal) => this.cloud(signal, (lib, ctx) => lib.stations(ctx, offset)),
      stationNext: ({ id }, signal) => this.cloud(signal, (lib, ctx) => {
        if (!id) throw new SourceError("format");
        return lib.roaming(ctx, id);
      }),
      like: ({ id, on }, signal) => this.cloud(signal, (lib, ctx) => lib.like(ctx, id, on)),
      addToPlaylist: ({ id, trackId }, signal) => this.cloud(signal, (lib, ctx) => lib.edit(ctx, id, trackId)),
      removeFromPlaylist: ({ id, trackId, index }, signal) => this.cloud(signal, (lib, ctx) => {
        if (!Number.isSafeInteger(index)) throw new SourceError("format");
        return lib.edit(ctx, id, trackId, index);
      }),
      playlists: ({ offset }, signal) => this.cloud(signal, (lib, ctx) => lib.playlists(ctx, offset)),
      playlist: ({ id, offset }, signal) => this.cloud(signal, (lib, ctx) => lib.playlist(ctx, id, offset)),
      liked: ({ offset }, signal) => this.cloud(signal, (lib, ctx) => lib.liked(ctx, offset)),
      recent: ({ offset }, signal) => this.cloud(signal, (lib, ctx) => lib.recent(ctx, offset)),
    };
  }

  async search(keyword: string, offset: number, limit: number, signal: AbortSignal): Promise<SourcePageRows<Track>> {
    return this.request(signal, async ({ handle, token }, request) => {
      const { rows: songs, nextOffset, more } = await this.api.search(handle, token, keyword, offset, limit, request);
      this.requireOnline(request);
      for (const song of songs) if (song.originalId) this.remember(song.originalId, song.id);
      return { rows: songs.map(project), nextOffset, more };
    });
  }

  private remember(publicID: number, id: string) {
    this.ids.set(publicID, id);
    if (this.ids.size > 500) this.ids.delete(this.ids.keys().next().value!);
    return id;
  }

  private async lookup(auth: Session, track: Track, publicID: number, request: AbortSignal) {
    const { handle, token } = auth;
    const query = (track.title + " " + track.artist).trim().slice(0, 256);
    const { rows: songs } = await this.api.search(handle, token, query, 0, 20, request);
    this.requireOnline(request);
    const exact = songs.find(song => song.originalId === publicID);
    if (exact) return this.remember(publicID, exact.id);
    // Some search responses omit originalId. A similar name only qualifies
    // for a metadata check. It never authorizes choosing a different version.
    const candidates = songs.filter(song => !song.originalId && clean(song.title) === clean(track.title));
    candidates.sort((a, b) => + (clean(b.artist) === clean(track.artist)) - + (clean(a.artist) === clean(track.artist)));
    for (const candidate of candidates.slice(0, 3)) {
      const detail = await this.api.detail(handle, token, candidate.id, request);
      this.requireOnline(request);
      if (detail.originalId === publicID) return this.remember(publicID, candidate.id);
    }
    throw new SourceError("unmatched");
  }

  private async identify(auth: Session, track: Track, signal: AbortSignal): Promise<string> {
    // The same number (or opaque token) may identify an unrelated recording
    // in another enabled source. Check ownership before consulting this cache.
    if (trackSource(track) !== "netease") throw new SourceError("unmatched");
    const open = openID(track);
    if (open) return open;
    const publicID = cloudID(track);
    if (!publicID) throw new SourceError("unmatched");
    const cached = this.ids.get(publicID);
    if (cached) return cached;
    // Lyrics and audio may start together. Share only the identity lookup.
    // Each consumer still owns its own cancellation and signed network call.
    let item = this.lookups.get(publicID);
    if (!item) {
      const controller = new AbortController();
      item = { promise: this.lookup(auth, track, publicID, controller.signal), controller, users: 0 };
      this.lookups.set(publicID, item);
    }
    const entry = item;
    entry.users++;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      if (!--entry.users) {
        if (this.lookups.get(publicID) === entry) this.lookups.delete(publicID);
        entry.controller.abort();
      }
    };
    signal.addEventListener("abort", release, { once: true });
    try {
      const id = await entry.promise;
      live(signal);
      return id;
    } finally {
      signal.removeEventListener("abort", release);
      release();
    }
  }

  resolve(track: Track, signal: AbortSignal, quality?: string): Promise<Stream> {
    return this.request(signal, async (auth, request) => {
      if (quality !== undefined && !qualityRequest(quality)) throw new SourceError("unavailable");
      const id = await this.identify(auth, track, request);
      this.requireOnline(request);
      return this.api.stream(auth.handle, auth.token, id, request, quality);
    });
  }

  async publicID(trackId: string, signal: AbortSignal): Promise<number> {
    this.requireOnline(signal);
    const track = { id: trackId };
    if (trackSource(track) !== "netease") throw new SourceError("unmatched");
    const number = cloudID(track);
    if (number) return number;
    const key = openID(track);
    if (!key) throw new SourceError("unmatched");
    return this.request(signal, async ({ handle, token }, child) => {
      for (const [original, known] of this.ids) if (known === key) return original;
      const data = await this.api.detail(handle, token, key, child);
      this.requireOnline(child);
      if (!data.originalId) throw new SourceError("unmatched");
      this.remember(data.originalId, key);
      return data.originalId;
    });
  }

  async findLyrics(query: MediaQuery, signal: AbortSignal) {
    if (!this.online() || !this.auth) return;
    return this.request(signal, async ({ handle, token }, child) => {
      const match = await matchTrack(query, child, async (keyword, offset, limit) => {
        const page = await this.api.search(handle, token, keyword, offset, limit, child);
        return { ...page, rows: page.rows.map(project) };
      });
      this.requireOnline(child);
      const key = match && openID(match);
      if (key) return this.api.lyrics(handle, token, key, child);
    });
  }

  async lyrics(track: Track, signal: AbortSignal): Promise<LyricDocument | undefined> {
    if (!this.online() || !this.auth) return;
    return this.request(signal, async (auth, request) => {
      const key = await this.identify(auth, track, request);
      this.requireOnline(request);
      return this.api.lyrics(auth.handle, auth.token, key, request);
    });
  }
}
