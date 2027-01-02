import { expect, test } from "nsh/test";
import { NetEaseCatalog } from "./catalog";
import { EapiClient } from "./eapi";
import { createLibraryActions } from "./library";
import { NetEaseSession, normalizeMediaUrl } from "./netease";

const signal = () => new AbortController().signal;
const track = { id: "netease:1001", title: "潮汐", artist: "示例", album: "海湾", duration: 120 };

function harness(handler: (path: string, init: RequestInit) => Response | Promise<Response>) {
  let online = true;
  let changes: boolean[] = [];
  const fetcher = async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    return handler(path, init);
  };
  const catalog = new NetEaseCatalog(fetcher, () => online);
  const api = new EapiClient(fetcher, () => online);
  const session = new NetEaseSession(api, expired => changes.push(expired), () => online, catalog, {
    pollMs: 5, retryDelayMs: 1,
  });
  const actions = createLibraryActions(session);
  return {
    session, actions, catalog,
    changes: () => changes,
    setOnline: (v: boolean) => { online = v; },
  };
}

test("normalizeMediaUrl upgrades http to https and restricts hosts to NetEase media domains", () => {
  expect(normalizeMediaUrl("http://m701.music.126.net/2027/track.flac"))
    .toBe("https://m701.music.126.net/2027/track.flac");
  expect(normalizeMediaUrl("https://m8.music.126.net/a.mp3?token=1"))
    .toBe("https://m8.music.126.net/a.mp3?token=1");
  for (const bad of [
    "", "ftp://m7.music.126.net/a.mp3", "https://evil.example/a.mp3",
    "https://user@m7.music.126.net/a.mp3", "https://m7.music.126.net:8443/a.mp3",
    "https://m7.music.126.net/a.mp3#frag",
  ]) {
    expect(normalizeMediaUrl(bad)).toBeUndefined();
  }
});

test("QR sign-in polls 801 -> 802 -> 803, loads account profile, and signs out cleanly", async () => {
  let pollStep = 0;
  let logoutCalls = 0;
  const h = harness(path => {
    if (path === "/eapi/login/qrcode/unikey") return Response.json({ code: 200, unikey: "qr-key-123" });
    if (path === "/eapi/login/qrcode/client/login") {
      pollStep++;
      if (pollStep === 1) return Response.json({ code: 801 });
      if (pollStep === 2) return Response.json({ code: 802 });
      return new Response(JSON.stringify({ code: 803 }), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "set-cookie": "MUSIC_U=secret_u; Path=/, __csrf=tok_c; Path=/",
        },
      });
    }
    if (path === "/eapi/w/nuser/account/get") {
      return Response.json({ code: 200, profile: { userId: 42, nickname: "听海", signature: "hi", vipType: 11 } });
    }
    if (path === "/eapi/logout") {
      logoutCalls++;
      return Response.json({ code: 200 });
    }
    return Response.json({ code: 404 });
  });

  await h.session.startScan();
  expect(h.session.scanning()).toBe(true);
  expect(h.session.matrix().length).toBeGreaterThan(20);
  await new Promise(done => setTimeout(done, 80));
  expect(h.session.status()).toBe("member");
  expect(h.session.connected()).toBe(true);
  expect(h.session.account()?.uid).toBe(42);
  expect(h.session.account()?.profile).toEqual({ name: "听海", bio: "hi", membership: "黑胶 VIP" });
  expect(h.changes()).toEqual([false]);

  await h.actions.signOut!({}, signal());
  expect(h.session.status()).toBe("disconnected");
  expect(h.session.connected()).toBe(false);
  expect(logoutCalls).toBe(1);
});

test("QR sign-in handles expiration (800) and explicit cancelScan", async () => {
  let code = 800;
  const h = harness(path => {
    if (path === "/eapi/login/qrcode/unikey") return Response.json({ code: 200, unikey: "exp-key" });
    if (path === "/eapi/login/qrcode/client/login") return Response.json({ code });
    return Response.json({ code: 404 });
  });
  await h.session.startScan();
  await new Promise(done => setTimeout(done, 30));
  expect(h.session.status()).toBe("disconnected");
  expect(h.session.notice()).toContain("过期");

  code = 801;
  await h.session.startScan();
  expect(h.session.scanning()).toBe(true);
  h.session.cancelScan();
  expect(h.session.status()).toBe("disconnected");
  expect(h.session.matrix()).toEqual([]);
});

test("resolve handles normal playback, -460 fallback to older endpoint, and freeTrialInfo preview", async () => {
  let mode: "ok" | "fallback" | "trial" | "blocked" = "ok";
  let v1Hits = 0, oldHits = 0;
  const h = harness(path => {
    if (path === "/eapi/song/enhance/player/url/v1") {
      v1Hits++;
      if (mode === "fallback") return Response.json({ code: -460 });
      if (mode === "blocked") return Response.json({ code: 200, data: [{ id: 1001, code: -110, url: null }] });
      if (mode === "trial") {
        return Response.json({
          code: 200,
          data: [{
            id: 1001, code: 200, url: "http://m701.music.126.net/trial.mp3",
            br: 128000, type: "mp3", level: "standard", freeTrialInfo: { start: 15, end: 45 },
          }],
        });
      }
      return Response.json({
        code: 200,
        data: [{ id: 1001, code: 200, url: "http://m8.music.126.net/full.flac", br: 999000, type: "flac", level: "lossless" }],
      });
    }
    if (path === "/eapi/song/enhance/player/url") {
      oldHits++;
      return Response.json({
        code: 200,
        data: [{ id: 1001, code: 200, url: "https://m8.music.126.net/fallback.mp3", br: 320000, type: "mp3" }],
      });
    }
    return Response.json({ code: 404 });
  });

  const full = await h.session.resolve(track, signal(), "lossless");
  expect(full).toEqual({
    url: "https://m8.music.126.net/full.flac",
    quality: "lossless", bitrate: 999000, format: "flac",
  });

  mode = "trial";
  const preview = await h.session.resolve(track, signal(), "standard");
  expect(preview.preview).toEqual({ start: 15, end: 45 });
  expect(preview.url).toBe("https://m701.music.126.net/trial.mp3");

  mode = "fallback";
  v1Hits = 0; oldHits = 0;
  const fb = await h.session.resolve(track, signal(), "exhigh");
  expect(v1Hits).toBe(3);
  expect(oldHits).toBe(1);
  expect(fb.url).toBe("https://m8.music.126.net/fallback.mp3");

  mode = "blocked";
  await expect(h.session.resolve(track, signal(), "standard")).rejects.toMatchObject({ reason: "signIn" });
});

test("library, personal discovery, FM, podcasts and cloud mutations work after QR login", async () => {
  const calls: string[] = [];
  const songRow = { id: 1001, name: "潮汐", ar: [{ id: 7, name: "海风" }], al: { id: 9, name: "夜航", picUrl: "https://p1.music.126.net/c.jpg" }, dt: 180000 };
  const h = harness(path => {
    calls.push(path);
    switch (path) {
      case "/eapi/login/qrcode/unikey": return Response.json({ code: 200, unikey: "k1" });
      case "/eapi/login/qrcode/client/login":
        return new Response(JSON.stringify({ code: 803 }), {
          status: 200, headers: { "content-type": "application/json", "set-cookie": "MUSIC_U=u1; Path=/" },
        });
      case "/eapi/w/nuser/account/get":
        return Response.json({ code: 200, profile: { userId: 42, nickname: "听海" } });
      case "/eapi/user/playlist":
        return Response.json({
          code: 200, more: false,
          playlist: [
            { id: 10, name: "我喜欢的音乐", trackCount: 5, specialType: 5, creator: { userId: 42 } },
            { id: 11, name: "自建歌单", trackCount: 2, specialType: 0, creator: { userId: 42 } },
            { id: 12, name: "收藏歌单", trackCount: 8, specialType: 0, creator: { userId: 99 } },
          ],
        });
      case "/eapi/v6/playlist/detail":
        return Response.json({ code: 200, playlist: { id: 11, trackIds: [{ id: 1001 }, { id: 1002 }] } });
      case "/eapi/v3/song/detail":
        return Response.json({ code: 200, songs: [songRow, { ...songRow, id: 1002, name: "灯塔" }] });
      case "/eapi/playlist/create":
        return Response.json({ code: 200, playlist: { id: 88, name: "新歌单", trackCount: 0, creator: { userId: 42 } } });
      case "/eapi/playlist/update/name":
      case "/eapi/playlist/remove":
      case "/eapi/playlist/manipulate/tracks":
      case "/eapi/radio/like":
      case "/eapi/album/sub":
      case "/eapi/artist/sub":
      case "/eapi/djradio/sub":
      case "/eapi/v1/comment/like":
        return Response.json({ code: 200 });
      case "/eapi/song/like/get":
        return Response.json({ code: 200, ids: [1001] });
      case "/eapi/play-record/song/list":
        return Response.json({ code: 200, data: { list: [{ data: songRow }] } });
      case "/eapi/album/sublist":
        return Response.json({ code: 200, hasMore: false, count: 1, data: [{ id: 9, name: "夜航", size: 6, artists: [{ name: "海风" }], picUrl: "https://p2.music.126.net/a.jpg" }] });
      case "/eapi/v3/discovery/recommend/songs":
        return Response.json({ code: 200, data: { dailySongs: [songRow] } });
      case "/eapi/v1/discovery/recommend/resource":
        return Response.json({ code: 200, recommend: [{ id: 30, name: "每日推荐歌单", trackCount: 20, picUrl: "https://p1.music.126.net/p.jpg" }] });
      case "/eapi/v1/radio/get":
        return Response.json({ code: 200, data: [songRow] });
      case "/eapi/djradio/get/subed":
        return Response.json({ code: 200, hasMore: false, djRadios: [{ id: 50, name: "夜航电台", dj: { nickname: "主播" } }] });
      case "/eapi/dj/program/byradio":
        return Response.json({ code: 200, more: false, count: 1, programs: [{ name: "第一期", duration: 60000, mainSong: { id: 9001 }, radio: { name: "夜航电台" } }] });
      default:
        return Response.json({ code: 404 });
    }
  });

  await h.session.startScan();
  await new Promise(done => setTimeout(done, 40));
  expect(h.session.connected()).toBe(true);

  const pls = await h.actions.playlists!({ offset: 0 }, signal());
  expect(pls.rows).toEqual([
    { id: "10", title: "我喜欢的音乐", count: 5, owned: true, fixed: true },
    { id: "11", title: "自建歌单", count: 2, owned: true },
    { id: "12", title: "收藏歌单", count: 8, owned: false },
  ]);
  const pl = await h.actions.playlist!({ id: "11", offset: 0 }, signal());
  expect(pl.rows.map(r => r.id)).toEqual(["netease:1001", "netease:1002"]);

  const created = await h.actions.createPlaylist!({ title: "新歌单" }, signal());
  expect(created).toEqual({ id: "88", title: "新歌单", count: 0, owned: true });
  await h.actions.renamePlaylist!({ id: "88", title: "改名" }, signal());
  await h.actions.addToPlaylist!({ id: "88", trackId: "netease:1001" }, signal());
  await h.actions.removeFromPlaylist!({ id: "88", trackId: "netease:1001", index: 0 }, signal());
  await h.actions.movePlaylistTrack!({ id: "11", trackId: "netease:1001", from: 0, to: 1 }, signal());
  await h.actions.deletePlaylist!({ id: "88" }, signal());

  const liked = await h.actions.liked!({ offset: 0 }, signal());
  expect(liked.rows.map(r => r.id)).toEqual(["netease:1001"]);
  await h.actions.like!({ id: "netease:1001", on: true }, signal());
  const recent = await h.actions.recent!({ offset: 0 }, signal());
  expect(recent.rows.map(r => r.id)).toEqual(["netease:1001"]);
  await h.actions.saveAlbum!({ id: "9", on: true }, signal());
  const albums = await h.actions.savedAlbums!({ offset: 0 }, signal());
  expect(albums.rows[0].title).toBe("夜航");
  await h.actions.followArtist!({ id: "7", on: true }, signal());

  const home = await h.session.personalized(signal());
  expect(home.sections.map(s => s.title)).toEqual(["每日推荐", "推荐歌单"]);
  const stations = await h.actions.stations!({ offset: 0 }, signal());
  expect(stations.rows[0].id).toBe("personal-fm");
  const fm = await h.actions.stationNext!({ id: "personal-fm" }, signal());
  expect(fm[0].id).toBe("netease:1001");

  const shows = await h.actions.shows!({ offset: 0 }, signal());
  expect(shows.rows[0].id).toBe("50");
  const episodes = await h.actions.show!({ id: "50", offset: 0 }, signal());
  expect(episodes.rows[0].id).toBe("netease:9001");
  await h.actions.subscribeShow!({ id: "50", on: true }, signal());
  await h.actions.likeComment!({ trackId: "netease:1001", id: "555", on: true }, signal());
  expect(calls).toContain("/eapi/v1/comment/like");
});
