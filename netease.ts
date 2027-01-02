import { signal } from "nsh";
import { SourceError, type Stream } from "./host/audioSource";
import type { LyricDocument } from "./host/lyrics";
import type { CollectionRef, Track } from "./host/media";
import type { AccountStatus, MediaQuery, SourceHome, SourceProfile } from "./host/source";
import { NetEaseCatalog } from "./catalog";
import { EapiClient, EapiError, list, positive, row, text, withTransientRetry, type Row } from "./eapi";
import { parseNetEaseLyrics } from "./lyrics";
import { matchTrack } from "./matching";
import { qr } from "./qr";
import { qualityRequest, rendition } from "./quality";

const qrOrigin = "https://music.163.com/login?codekey=";
const scanDeadlineMs = 240_000;
const pollIntervalMs = 2_000;
const idleNotice = "扫码登录网易云账号，解锁完整曲库、音质播放与个人歌单。";

const levelToBitrate: Record<string, number> = {
  standard: 128_000,
  higher: 192_000,
  exhigh: 320_000,
  lossless: 999_000,
  hires: 999_000,
  jyeffect: 999_000,
  jymaster: 999_000,
  sky: 999_000,
  vivid: 999_000,
};

const flacLevels = new Set(["lossless", "hires", "jyeffect", "jymaster", "sky", "vivid"]);
const allowedFormats = new Set(["mp3", "flac", "ogg", "wav", "m4a", "aac", "alac", "opus", "eac3", "ac4"]);

export type AccountIdentity = {
  uid: number;
  profile: SourceProfile;
};

export function songIdOf(trackId: string): number | undefined {
  const m = /^netease:([1-9]\d*)$/.exec(trackId);
  if (!m) return;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

export function normalizeMediaUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw.trim() || raw.length > 8192) return;
  const upgraded = raw.trim().replace(/^http:\/\//i, "https://");
  try {
    const parsed = new URL(upgraded);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.port || parsed.hash) return;
    const host = parsed.hostname.toLowerCase();
    if (!/(?:^|\.)(?:music\.126\.net|126\.net|163\.com)$/.test(host)) return;
    return parsed.href;
  } catch {
    return;
  }
}

export function mapSong(raw: unknown, albumFallback?: Row): Track | undefined {
  const item = row(raw);
  const id = positive(item.id);
  const title = text(item.name);
  if (!id || !title) return;
  const artistsRaw = list(item.ar ?? item.artists).map(row);
  const artistNames = artistsRaw.map(a => text(a.name)).filter(Boolean).join(" / ");
  const album = row(item.al ?? item.album);
  const pic = text(album.picUrl ?? item.picUrl ?? albumFallback?.picUrl);
  const durationMs = positive(item.dt ?? item.duration) ?? 0;
  return {
    id: `netease:${id}`,
    title,
    artist: artistNames || "未知歌手",
    artistID: positive(artistsRaw[0]?.id),
    album: text(album.name) || text(albumFallback?.name),
    albumID: positive(album.id) ?? positive(albumFallback?.id),
    artwork: NetEaseCatalog.artworkURL(pic),
    duration: durationMs / 1000,
  };
}

export function mapPlaylistCollection(raw: unknown): CollectionRef | undefined {
  const item = row(raw);
  const id = positive(item.id);
  const title = text(item.name);
  if (!id || !title) return;
  const count = positive(item.trackCount ?? item.songCount) ?? 0;
  const subtitle = text(item.copywriter) || text(row(item.creator).nickname) || "网易云音乐";
  const pic = text(item.picUrl ?? item.coverImgUrl);
  return {
    source: "netease",
    kind: "playlist",
    id,
    title,
    subtitle,
    count,
    artwork: NetEaseCatalog.artworkURL(pic),
  };
}

function profileFrom(body: Row): AccountIdentity | undefined {
  const p = row(body.profile);
  const uid = positive(p.userId);
  const name = text(p.nickname, 80);
  if (!uid || !name) return;
  const vipType = typeof p.vipType === "number" ? p.vipType : 0;
  const membership = vipType > 0 ? "黑胶 VIP" : undefined;
  const bio = text(p.signature, 300) || undefined;
  return { uid, profile: { name, ...(bio ? { bio } : {}), ...(membership ? { membership } : {}) } };
}

function connected(this: { status(): AccountStatus }): boolean {
  return this.status() === "member";
}

export class NetEaseSession {
  readonly status = signal<AccountStatus>("disconnected");
  readonly notice = signal(idleNotice);
  readonly matrix = signal<string[]>([]);
  readonly connected = connected;

  private cookies: Record<string, string> = {};
  private identity?: AccountIdentity;
  private epoch = 0;
  private scanController?: AbortController;
  private scanTimer?: ReturnType<typeof setTimeout>;
  private readonly pollMs: number;
  private readonly retryDelayMs: number;

  constructor(
    readonly api: EapiClient,
    private readonly onChanged: (expired: boolean) => void,
    private readonly online: () => boolean,
    private readonly catalog: NetEaseCatalog,
    options: { pollMs?: number; retryDelayMs?: number } = {},
  ) {
    this.pollMs = options.pollMs ?? pollIntervalMs;
    this.retryDelayMs = options.retryDelayMs ?? 250;
  }

  scanning(): boolean {
    return this.status() === "connecting";
  }

  account(): AccountIdentity | undefined {
    return this.status() === "member" ? this.identity : undefined;
  }

  requireMember(): AccountIdentity {
    if (!this.online()) throw new SourceError("offline");
    const me = this.account();
    if (!me || !this.cookies.MUSIC_U) throw new SourceError("signIn");
    return me;
  }

  sessionCookies(): Record<string, string> {
    return { ...this.cookies };
  }

  async call(path: string, data: Record<string, unknown> = {}, signal?: AbortSignal, auth = false): Promise<Row> {
    if (auth) this.requireMember();
    else if (!this.online()) throw new SourceError("offline");
    const generation = this.epoch;
    return this.api.post(path, data, {
      signal,
      cookies: this.cookies,
      onCookies: incoming => {
        if (generation === this.epoch && this.status() === "member") {
          Object.assign(this.cookies, incoming);
        }
      },
      onExpired: () => {
        if (generation === this.epoch && this.status() === "member") {
          this.reset(true, "登录已过期，请重新扫码登录。");
        }
      },
    });
  }

  private clearScan() {
    if (this.scanTimer) { clearTimeout(this.scanTimer); this.scanTimer = undefined; }
    if (this.scanController) { this.scanController.abort(); this.scanController = undefined; }
    this.matrix.set([]);
  }

  private reset(expired: boolean, message: string) {
    const wasConnected = this.status() === "member";
    this.epoch++;
    this.clearScan();
    this.api.cancelAll();
    this.cookies = {};
    this.identity = undefined;
    this.status.set("disconnected");
    this.notice.set(message);
    if (wasConnected) this.onChanged(expired);
  }

  cancelScan() {
    if (!this.scanning()) return;
    this.epoch++;
    this.clearScan();
    this.status.set("disconnected");
    this.notice.set(idleNotice);
  }

  disconnect() {
    this.reset(false, idleNotice);
  }

  async signOut(signal?: AbortSignal): Promise<void> {
    const oldCookies = { ...this.cookies };
    const wasOnline = this.online();
    this.disconnect();
    if (wasOnline && oldCookies.MUSIC_U) {
      try { await this.api.post("/api/logout", {}, { signal, cookies: oldCookies }); }
      catch { /* Local sign-out always succeeds. */ }
    }
  }

  async startScan(): Promise<void> {
    if (!this.online()) {
      this.notice.set("请先开启联网后再扫码登录。");
      return;
    }
    this.cancelScan();
    const generation = ++this.epoch;
    const controller = this.scanController = new AbortController();
    const jar: Record<string, string> = {};
    this.status.set("connecting");
    this.notice.set("正在获取网易云登录二维码…");

    try {
      const uni = await this.api.post("/api/login/qrcode/unikey", { type: 3 }, {
        signal: controller.signal,
        cookies: jar,
        onCookies: incoming => Object.assign(jar, incoming),
      });
      if (generation !== this.epoch || controller.signal.aborted) return;
      const key = text(uni.unikey, 256);
      if (!key) throw new EapiError("format");
      this.matrix.set(qr(qrOrigin + encodeURIComponent(key)).split("\n"));
      this.notice.set("请用网易云音乐 App 扫码登录。");

      const deadline = Date.now() + scanDeadlineMs;
      const poll = async () => {
        if (generation !== this.epoch || controller.signal.aborted) return;
        if (Date.now() >= deadline) {
          this.clearScan();
          this.status.set("disconnected");
          this.notice.set("二维码已过期，请重新点击扫码登录。");
          return;
        }
        try {
          const check = await this.api.post(
            "/api/login/qrcode/client/login",
            { key, type: 3 },
            {
              signal: controller.signal,
              cookies: jar,
              allowCodes: [800, 801, 802, 803],
              onCookies: incoming => Object.assign(jar, incoming),
            },
          );
          if (generation !== this.epoch || controller.signal.aborted) return;
          const code = Number(check.code);
          if (code === 800) {
            this.clearScan();
            this.status.set("disconnected");
            this.notice.set("二维码已过期，请重新点击扫码登录。");
            return;
          }
          if (code === 802) {
            this.notice.set("已扫码，请在手机上确认登录。");
          } else if (code === 803) {
            if (!jar.MUSIC_U) throw new EapiError("signIn");
            const acc = await this.api.post("/api/w/nuser/account/get", {}, {
              signal: controller.signal,
              cookies: jar,
              onCookies: incoming => Object.assign(jar, incoming),
            });
            if (generation !== this.epoch || controller.signal.aborted) return;
            const me = profileFrom(acc);
            if (!me) throw new EapiError("signIn");
            this.clearScan();
            this.cookies = { ...jar };
            this.identity = me;
            this.status.set("member");
            this.notice.set(`已登录：${me.profile.name}`);
            this.onChanged(false);
            return;
          }
          this.scanTimer = setTimeout(() => { void poll(); }, this.pollMs);
        } catch {
          if (generation !== this.epoch || controller.signal.aborted) return;
          this.clearScan();
          this.status.set("disconnected");
          this.notice.set("扫码登录未能完成，请重试。");
        }
      };

      this.scanTimer = setTimeout(() => { void poll(); }, this.pollMs);
    } catch {
      if (generation !== this.epoch || controller.signal.aborted) return;
      this.clearScan();
      this.status.set("disconnected");
      this.notice.set("无法获取登录二维码，请稍后重试。");
    }
  }

  async refreshProfile(signal: AbortSignal): Promise<SourceProfile | null> {
    if (!this.online()) throw new SourceError("offline");
    if (this.status() !== "member" || !this.cookies.MUSIC_U) return null;
    const generation = this.epoch;
    const body = await this.call("/api/w/nuser/account/get", {}, signal, true);
    if (generation !== this.epoch) return null;
    const me = profileFrom(body);
    if (!me) {
      this.reset(true, "登录已过期，请重新扫码登录。");
      return null;
    }
    this.identity = me;
    this.notice.set(`已登录：${me.profile.name}`);
    return me.profile;
  }

  async resolve(track: Track, signal: AbortSignal, quality?: string): Promise<Stream> {
    if (!this.online()) throw new SourceError("offline");
    const id = songIdOf(track.id);
    if (!id) throw new SourceError("unmatched");
    const requested = quality && qualityRequest(quality) ? quality : "exhigh";
    const encodeType = flacLevels.has(requested) ? "flac" : "mp3";

    let body: Row;
    try {
      body = await withTransientRetry(
        () => this.call("/api/song/enhance/player/url/v1", {
          ids: JSON.stringify([id]),
          level: requested,
          encodeType,
        }, signal),
        signal,
        3,
        this.retryDelayMs,
      );
    } catch (error) {
      if (!(error instanceof EapiError) || !error.transient) throw error;
      body = await withTransientRetry(
        () => this.call("/api/song/enhance/player/url", {
          ids: JSON.stringify([id]),
          br: levelToBitrate[requested] ?? 320_000,
        }, signal),
        signal,
        2,
        this.retryDelayMs,
      );
    }

    const items = list(body.data).map(row);
    const item = items.find(entry => positive(entry.id) === id) ?? items[0];
    if (!item) throw new SourceError("unavailable");
    const code = typeof item.code === "number" ? item.code : 200;
    const url = normalizeMediaUrl(item.url);
    if (!url || code !== 200) {
      throw new SourceError(this.status() === "member" ? "unavailable" : "signIn");
    }

    const format = text(item.type, 16).toLowerCase();
    if (format && !allowedFormats.has(format)) throw new SourceError("format");

    const info = rendition(item);
    if (!info.quality) info.quality = requested;
    if (!info.format && format) info.format = format;

    const trial = row(item.freeTrialInfo);
    const start = typeof trial.start === "number" ? trial.start : undefined;
    const end = typeof trial.end === "number" ? trial.end : undefined;
    const hasTrial = item.freeTrialInfo != null || row(item.freeTrialPrivilege).listenType === 1;
    if (hasTrial) {
      if (start !== undefined && end !== undefined && Number.isFinite(start) && Number.isFinite(end) &&
          start >= 0 && end > start && end <= 86_400) {
        return { url, ...info, preview: { start, end } };
      }
      throw new SourceError(this.status() === "member" ? "unavailable" : "signIn");
    }

    return { url, ...info };
  }

  async lyrics(track: Track, signal: AbortSignal): Promise<LyricDocument | undefined> {
    if (!this.online()) throw new SourceError("offline");
    const id = songIdOf(track.id);
    if (!id) return;
    const body = await this.call("/api/song/lyric/v1", {
      id, cp: false, lv: 0, tv: 0, rv: 0, kv: 0, yv: 0, ytv: 0, yrv: 0,
    }, signal);
    return parseNetEaseLyrics(body);
  }

  async findLyrics(query: MediaQuery, signal: AbortSignal): Promise<LyricDocument | undefined> {
    if (!this.online()) throw new SourceError("offline");
    const matched = await matchTrack(query, signal, this.catalog.searchSongs.bind(this.catalog));
    if (!matched) return;
    return this.lyrics(matched, signal);
  }

  async personalized(signal: AbortSignal): Promise<SourceHome> {
    this.requireMember();
    const [songsBody, playlistsBody] = await Promise.all([
      this.call("/api/v3/discovery/recommend/songs", {}, signal, true),
      this.call("/api/v1/discovery/recommend/resource", {}, signal, true),
    ]);
    const daily = list(row(songsBody.data).dailySongs ?? songsBody.recommend)
      .map(item => mapSong(item))
      .filter((t): t is Track => !!t);
    const lists = list(playlistsBody.recommend)
      .map(mapPlaylistCollection)
      .filter((c): c is CollectionRef => !!c);
    const sections = [];
    if (daily.length) sections.push({ title: "每日推荐", tracks: daily });
    if (lists.length) sections.push({ title: "推荐歌单", lists });
    return { title: "私人定制", sections };
  }

  async fm(signal: AbortSignal): Promise<Track[]> {
    this.requireMember();
    const body = await this.call("/api/v1/radio/get", {}, signal, true);
    return list(body.data).map(item => mapSong(item)).filter((t): t is Track => !!t);
  }
}
