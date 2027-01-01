import { afterAll, beforeAll, expect, test } from "nsh/test";
import { SourceError, type Issue } from "./host/audioSource";
import { LyricDocument } from "./host/lyrics";
import type { Track } from "./host/media";
import { NetEaseSession } from "./netease";
import { ApiError, type OpenSong } from "./neteaseApi";

// Even an accidental fallback from the injected API must stay offline.
const originalFetch = globalThis.fetch;
let unexpected = 0;
beforeAll(() => {
  globalThis.fetch = async () => { unexpected++; throw new Error("Unexpected network request"); };
});
afterAll(() => { globalThis.fetch = originalFetch; expect(unexpected).toBe(0); });

type Access = ConstructorParameters<typeof NetEaseSession>[0];
type API = ConstructorParameters<typeof NetEaseSession>[1];
type Poll = Awaited<ReturnType<API["poll"]>>;
const signal = () => new AbortController().signal;
const file = "/fixture/private-unit.json", guest = "guest-unit", member = "member-unit";
const leak = new Error(file + ": private-unit-key " + guest + " " + member);
const id = "_A+b/08==";
const publicTrack: Track = { id: "netease:57", title: "模拟曲目", artist: "测试者", album: "单测", duration: 90 };
const openTrack: Track = { ...publicTrack, id: "netease-open:" + id };
const song = (key: string, extra: Partial<OpenSong> = {}): OpenSong =>
  ({ ...publicTrack, id: key, playable: true, ...extra });
const stream = { url: "fixture://unit/transient", preview: { start: 12, end: 25 } };
const document = new LyricDocument("[00:01]测试文本");
const qr = { key: "unit-key", url: "https://x.test" };
// Version-1 QR encoding the reserved test URL. No generation service is needed.
const matrix = `111111100101101111111
100000100001001000001
101110100011101011101
101110100101001011101
101110100100101011101
100000101100001000001
111111101010101111111
000000000111000000000
100101101110110100000
101110011010101110001
011011111101100000101
111111010011101011011
100100111100110101000
000000001100101100001
111111100010100011110
100000101110010110011
101110100111110011000
101110101010100010011
101110100111100010101
100000100001010000000
111111101100111010010`;

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function fixture() {
  const opened: string[] = [], closed: string[] = [], calls: string[] = [], changes: string[] = [];
  const expirations: string[] = [];
  const net = { online: true };
  const access: Access = {
    open: async path => { opened.push(path); return "h" + opened.length; },
    close: handle => { closed.push(handle); },
    qr: url => url === qr.url ? matrix : "",
  };
  const api: API = {
    library: async () => { throw new Error("unexpected library request"); },
    guest: async handle => { calls.push("guest " + handle); return guest; },
    qr: async (_, token) => { calls.push("qr " + token); return qr; },
    poll: async (_, token, key) => { calls.push("poll " + token + " " + key); return { status: 803, token: member }; },
    search: async () => { calls.push("search"); return { rows: [song(id, { originalId: 57 })] }; },
    detail: async (_, __, key) => { calls.push("detail " + key); return {}; },
    stream: async (_, token, key) => { calls.push("stream " + token + " " + key); return stream; },
    lyrics: async (_, token, key) => { calls.push("lyrics " + token + " " + key); return document; },
  };
  const session = new NetEaseSession(access, api, expired => {
    changes.push(session.status());
    if (expired) expirations.push(session.status());
  }, () => net.online);
  return { session, access, api, opened, closed, calls, changes, expirations, net };
}

function sanitized(message: string) {
  expect(message.length).toBeGreaterThan(0);
  for (const marker of [file, "private-unit-key", guest, member, qr.key, qr.url, stream.url]) {
    expect(message.includes(marker)).toBe(false);
  }
}

async function fails(promise: Promise<unknown>, reason: Issue | "abort") {
  const error = await promise.then(() => undefined, (e: unknown) => e);
  if (!(error instanceof Error)) throw new Error("Expected a safe failure");
  if (reason === "abort") expect(error.name).toBe("AbortError");
  else {
    expect(error instanceof SourceError).toBe(true);
    expect((error as SourceError).reason).toBe(reason);
  }
  sanitized(error.message);
}

// NSH isolates each file and runs its cases serially. Drive only this VM's
// timers and always restore the originals, even after a failed assertion.
const timer = globalThis.setTimeout;
const turn = () => new Promise<void>(resolve => timer(resolve, 0));
async function withClock(run: (advance: (ms: number) => Promise<void>) => Promise<void>) {
  const clear = globalThis.clearTimeout, now = Date.now;
  let time = now(), counter = 0;
  const jobs = new Map<number, { due: number; fire(): void }>();
  Date.now = () => time;
  globalThis.setTimeout = (fn, delay, ...args) => {
    jobs.set(++counter, { due: time + (delay ?? 0), fire: () => fn(...args) });
    return counter;
  };
  globalThis.clearTimeout = n => { if (n !== undefined) jobs.delete(n); };
  try {
    await run(async ms => {
      const until = time + ms;
      await turn();
      while (jobs.size) {
        const [key, job] = [...jobs].sort((a, b) => a[1].due - b[1].due)[0];
        if (job.due > until) break;
        time = job.due;
        jobs.delete(key);
        job.fire();
        await turn();
      }
      time = until;
    });
  } finally {
    Date.now = now;
    globalThis.setTimeout = timer;
    globalThis.clearTimeout = clear;
  }
}

test("disconnected and offline playback never starts authorization or an API request", async () => {
  const { session, opened, net, calls } = fixture();
  expect(session.status()).toBe("disconnected");
  expect(session.connected()).toBe(false);
  await fails(session.resolve(openTrack, signal()), "setup");
  await session.startScan();
  net.online = false;
  await session.connect(file);
  await fails(session.resolve(publicTrack, signal()), "offline");
  expect(opened).toEqual([]);
  net.online = true;
  await session.connect(file);
  const cancelled = new AbortController();
  cancelled.abort(leak);
  await fails(session.search("test", 0, 1, cancelled.signal), "abort");
  await fails(session.resolve(openTrack, cancelled.signal), "abort");
  net.online = false;
  await session.startScan();
  await fails(session.search("test", 0, 10, signal()), "offline");
  await fails(session.resolve(openTrack, signal()), "offline");
  expect(await session.lyrics(openTrack, signal())).toBeUndefined();
  expect(calls).toEqual(["guest h1"]);
});

test("a stale profile selection or guest reply cannot replace a newer session", async () => {
  const { session, access, api, closed, calls, changes } = fixture();
  const slow = deferred<string>();
  const open = access.open;
  access.open = path => path === "old" ? slow.promise : open(path);
  const first = session.connect("old");
  expect(session.status()).toBe("connecting");
  await session.connect(file);
  const notice = session.notice();
  slow.resolve("old-handle");
  await first;
  expect(calls).toEqual(["guest h1"]);
  expect(closed).toEqual(["old-handle"]);
  expect(session.notice()).toBe(notice);
  expect(session.connected()).toBe(true);

  const reply = deferred<string>();
  let waiting: AbortSignal | undefined;
  api.guest = (_, request) => { waiting = request; return reply.promise; };
  const next = session.connect(file);
  await turn();
  session.disconnect();
  expect(waiting?.aborted).toBe(true);
  reply.resolve(guest);
  await next;
  expect(session.status()).toBe("disconnected");
  expect(changes).toEqual(["guest", "disconnected"]);
  expect(closed).toEqual(["old-handle", "h1", "h2"]);
});

test("going offline while guest authorization is pending clears the connecting notice and handle", async () => {
  const { session, api, net, closed } = fixture();
  const pending = deferred<string>();
  api.guest = () => pending.promise;
  const connecting = session.connect(file);
  await turn();
  const notice = session.notice();
  net.online = false;
  pending.resolve(guest);
  await connecting;
  expect(closed).toEqual(["h1"]);
  expect(session.status()).toBe("disconnected");
  expect(session.notice() === notice).toBe(false);
});

test("open and guest failures are safe to display and release any acquired handle", async () => {
  const { session, access, api, closed } = fixture();
  const open = access.open;
  for (const code of ["ERR_ACCESS_DENIED", "ERR_PROFILE_FORMAT", "ERR_PROFILE_KEY", "OTHER"]) {
    access.open = async () => { throw { code, message: leak.message }; };
    await session.connect(file);
    sanitized(session.notice());
    expect(session.status()).toBe("disconnected");
  }
  access.open = open;
  api.guest = async () => { throw leak; };
  await session.connect(file);
  sanitized(session.notice());
  expect(session.connected()).toBe(false);
  expect(closed).toEqual(["h1"]);
});

test("QR waits two seconds after each completed poll and sign-out restores guest access", () => withClock(async advance => {
  const { session, api, changes, calls, closed, expirations } = fixture();
  await session.connect(file);
  const first = deferred<Poll>(), poll = api.poll;
  let polls = 0;
  api.poll = (...args) => {
    polls++;
    if (polls === 1) return first.promise;
    if (polls === 2) return Promise.resolve({ status: 802 });
    return poll(...args);
  };
  await session.startScan();
  await session.startScan();
  expect(session.matrix()).toEqual(matrix.split("\n"));
  expect(session.scanning()).toBe(true);
  await advance(1999);
  expect(polls).toBe(0);
  await advance(1);
  await advance(5000);
  expect(polls).toBe(1);
  first.resolve({ status: 801 });
  await advance(1999);
  expect(polls).toBe(1);
  await advance(1);
  expect(polls).toBe(2);
  expect(session.status()).toBe("guest");
  await advance(2000);
  expect(session.status()).toBe("member");
  expect(session.matrix()).toEqual([]);
  expect(session.scanning()).toBe(false);
  sanitized(session.notice());
  await session.resolve(openTrack, signal());
  session.switchToGuest();
  expect(session.status()).toBe("guest");
  await session.resolve(openTrack, signal());
  expect(calls).toEqual(["guest h1", "qr " + guest, "poll " + guest + " " + qr.key,
    "stream " + member + " " + id, "stream " + guest + " " + id]);
  session.disconnect();
  expect(changes).toEqual(["guest", "member", "guest", "disconnected"]);
  expect(expirations).toEqual([]);
  expect(closed).toEqual(["h1"]);
}));

test("cancelling a scan rejects both a stale QR and a late successful login", () => withClock(async advance => {
  const { session, api } = fixture();
  await session.connect(file);
  const pending = deferred<typeof qr>(), login = deferred<Poll>();
  let polls = 0;
  api.qr = () => pending.promise;
  const starting = session.startScan();
  session.cancelScan();
  pending.resolve(qr);
  await starting;
  expect(session.matrix()).toEqual([]);
  api.qr = async () => qr;
  api.poll = () => { polls++; return login.promise; };
  await session.startScan();
  await advance(2000);
  session.cancelScan();
  const notice = session.notice();
  login.resolve({ status: 803, token: member });
  await advance(300000);
  expect(polls).toBe(1);
  expect(session.status()).toBe("guest");
  expect(session.notice()).toBe(notice);
  expect(session.scanning()).toBe(false);
  expect(session.matrix()).toEqual([]);
}));

test("expired, denied and malformed QR scans disappear without losing guest access", () => withClock(async advance => {
  const { session, api, access } = fixture();
  await session.connect(file);
  for (const status of [800, 804] as const) {
    api.poll = async () => ({ status });
    await session.startScan();
    await advance(2000);
    expect(session.status()).toBe("guest");
    expect(session.scanning()).toBe(false);
    expect(session.matrix()).toEqual([]);
  }
  let attempts = 0;
  api.poll = async () => { attempts++; throw leak; };
  await session.startScan();
  await advance(2000);
  sanitized(session.notice());
  access.qr = () => matrix.replace("0", "x");
  await session.startScan();
  expect(session.scanning()).toBe(false);
  expect(session.matrix()).toEqual([]);
  await advance(2000);
  expect(attempts).toBe(1);
}));

test("expired guest credentials during QR setup or polling revoke access, unlike QR expiry", () => withClock(async advance => {
  for (const stage of ["qr", "poll"] as const) {
    const { session, api, closed, expirations } = fixture();
    await session.connect(file);
    api[stage] = async () => { throw new ApiError("expired"); };
    await session.startScan();
    await advance(2000);
    expect(session.status()).toBe("disconnected");
    expect(expirations).toEqual(["disconnected"]);
    expect(session.scanning()).toBe(false);
    expect(session.matrix()).toEqual([]);
    expect(closed).toEqual(["h1"]);
  }
}));

test("a pending QR login cannot outlive the five-minute deadline", () => withClock(async advance => {
  const { session, api } = fixture();
  await session.connect(file);
  const reply = deferred<Poll>();
  let waiting: AbortSignal | undefined;
  api.poll = (_, __, ___, stop) => { waiting = stop; return reply.promise; };
  await session.startScan();
  await advance(299999);
  expect(session.scanning()).toBe(true);
  await advance(1);
  expect(waiting?.aborted).toBe(true);
  expect(session.matrix()).toEqual([]);
  reply.resolve({ status: 803, token: member });
  await advance(1);
  expect(session.status()).toBe("guest");
  expect(session.scanning()).toBe(false);
}));

test("expired member sessions never continue as a guest on later requests", () => withClock(async advance => {
  for (const reason of ["ttl", "expired", "signIn"] as const) {
    const { session, api, calls, closed, expirations } = fixture();
    await session.connect(file);
    api.poll = async () => ({ status: 803, token: member, expiresIn: 10 });
    await session.startScan();
    await advance(2000);
    expect(session.status()).toBe("member");
    const serve = api.stream;
    if (reason === "ttl") await advance(10000);
    else api.stream = async () => { throw new ApiError(reason); };
    await fails(session.resolve(openTrack, signal()), reason === "ttl" ? "expired" : reason);
    expect(session.status()).toBe("disconnected");
    expect(closed).toEqual(["h1"]);
    expect(expirations).toEqual(["disconnected"]);
    api.stream = serve;
    await fails(session.resolve(openTrack, signal()), "setup");
    expect(await session.lyrics(openTrack, signal())).toBeUndefined();
    expect(calls.filter(call => call.startsWith("stream "))).toEqual([]);
  }
}));

test("a guest may sign in after a sign-in challenge but expiry revokes the profile", async () => {
  const { session, api, closed } = fixture();
  await session.connect(file);
  api.stream = async () => { throw new ApiError("signIn"); };
  await fails(session.resolve(openTrack, signal()), "signIn");
  expect(session.status()).toBe("guest");
  api.search = async () => { throw new ApiError("expired"); };
  await fails(session.search("test", 0, 1, signal()), "expired");
  expect(session.status()).toBe("disconnected");
  expect(closed).toEqual(["h1"]);
  await fails(session.resolve(openTrack, signal()), "setup");
});

test("search projects only stable metadata and shares verified IDs until the profile changes", async () => {
  const { session, api, calls } = fixture();
  await session.connect(file);
  const artwork = "fixture://tile";
  const requests: unknown[][] = [];
  api.search = async (handle, token, query, offset, limit) => {
    requests.push([handle, token, query, offset, limit]);
    return { rows: [song(id, { originalId: 57, artwork })], nextOffset: 15, more: true };
  };
  const { rows: tracks, more, nextOffset } = await session.search("模拟", 10, 5, signal());
  expect(more).toBe(true);
  expect(nextOffset).toBe(15);
  expect(tracks).toEqual([{ ...openTrack, artwork }]);
  expect(await session.resolve(tracks[0], signal())).toEqual(stream);
  expect(await session.resolve(publicTrack, signal())).toEqual(stream);
  expect(await session.lyrics(publicTrack, signal())).toBe(document);
  expect(requests).toEqual([["h1", guest, "模拟", 10, 5]]);
  expect(calls).toContain("lyrics " + guest + " " + id);
  await session.connect("replacement");
  api.search = async () => ({ rows: [song("other", { originalId: 57 })] });
  await session.resolve(publicTrack, signal());
  expect(calls.at(-1)).toBe("stream " + guest + " other");
});

test("public links prefer verified original IDs and never use a title as authorization", async () => {
  const { session, api, calls } = fixture();
  await session.connect(file);
  api.search = async () => ({ rows: [
    song("similar"), song("wrong", { originalId: 99 }), song("confirmed", { originalId: 57 }),
  ] });
  await session.resolve(publicTrack, signal());
  expect(calls).toEqual(["guest h1", "stream " + guest + " confirmed"]);
  for (const bad of ["local:1", "netease-open:", "netease-open:bad key", "netease:0"]) {
    await fails(session.resolve({ ...publicTrack, id: bad }, signal()), "unmatched");
  }
  expect(calls.length).toBe(2);
});

test("missing original IDs need an exact detail match among at most three same-title candidates", async () => {
  const { session, api, calls } = fixture();
  await session.connect(file);
  api.search = async () => ({ rows: [
    song("wrong-title", { title: "另一版本" }), song("known-other", { originalId: 2 }),
    song("other-artist", { artist: "乙" }), song("one"), song("two"), song("three"), song("four"),
  ] });
  await fails(session.resolve(publicTrack, signal()), "unmatched");
  expect(calls).toEqual(["guest h1", "detail one", "detail two", "detail three"]);
  api.detail = async (_, __, key) => ({ originalId: key === "two" ? 57 : 999 });
  await session.resolve(publicTrack, signal());
  expect(calls.at(-1)).toBe("stream " + guest + " two");
});

test("audio and text share an identity lookup but cancelling one does not cancel its sibling", async () => {
  const { session, api, calls } = fixture();
  await session.connect(file);
  const query = deferred<OpenSong[]>(), play = new AbortController();
  const signals: AbortSignal[] = [];
  api.search = (_, __, ___, _o, _l, stop) => { signals.push(stop); return query.promise.then(rows => ({ rows })); };
  const audio = fails(session.resolve(publicTrack, play.signal), "abort");
  const text = session.lyrics(publicTrack, signal());
  play.abort(leak);
  expect(signals.length).toBe(1);
  expect(signals[0].aborted).toBe(false);
  query.resolve([song(id, { originalId: 57 })]);
  await audio;
  expect(await text).toBe(document);
  expect(calls).toEqual(["guest h1", "lyrics " + guest + " " + id]);
});

test("the last cancellation frees an in-flight lookup and its late reply cannot poison the next one", async () => {
  const { session, api, calls } = fixture();
  await session.connect(file);
  const query = deferred<OpenSong[]>(), stop = new AbortController();
  let waiting: AbortSignal | undefined;
  api.search = (_, __, ___, _o, _l, request) => { waiting = request; return query.promise.then(rows => ({ rows })); };
  const old = fails(session.resolve(publicTrack, stop.signal), "abort");
  stop.abort(leak);
  expect(waiting?.aborted).toBe(true);
  api.search = async () => ({ rows: [song("current", { originalId: 57 })] });
  await session.resolve(publicTrack, signal());
  query.resolve([song("obsolete", { originalId: 57 })]);
  await old;
  await session.resolve(publicTrack, signal());
  expect(calls).toEqual(["guest h1", "stream " + guest + " current", "stream " + guest + " current"]);
});

test("going offline during identity search prevents a subsequent request for audio or text", async () => {
  for (const action of ["resolve", "lyrics"] as const) {
    const { session, api, calls, net } = fixture();
    await session.connect(file);
    const reply = deferred<OpenSong[]>();
    api.search = () => reply.promise.then(rows => ({ rows }));
    const result = fails(session[action](publicTrack, signal()), "offline");
    await turn();
    net.online = false;
    reply.resolve([song(id, { originalId: 57 })]);
    await result;
    expect(calls).toEqual(["guest h1"]);
  }
});

test("late streams are rejected after a disconnect or explicit guest switch", () => withClock(async advance => {
  for (const action of ["disconnect", "switchToGuest"] as const) {
    const { session, api } = fixture();
    await session.connect(file);
    if (action === "switchToGuest") {
      await session.startScan();
      await advance(2000);
      expect(session.status()).toBe("member");
    }
    const response = deferred<typeof stream>();
    let waiting: AbortSignal | undefined;
    api.stream = (_, __, ___, stop) => { waiting = stop; return response.promise; };
    const old = fails(session.resolve(openTrack, signal()), "abort");
    await turn();
    session[action]();
    expect(waiting?.aborted).toBe(true);
    response.resolve(stream);
    await old;
    expect(session.status()).toBe(action === "disconnect" ? "disconnected" : "guest");
  }
}));

test("unexpected search and stream errors cannot expose credentials, paths or provider responses", async () => {
  const { session, api } = fixture();
  await session.connect(file);
  api.search = async () => { throw leak; };
  api.stream = async () => { throw new Error(leak.message + stream.url); };
  await fails(session.search("test", 0, 1, signal()), "network");
  await fails(session.resolve(openTrack, signal()), "network");
  sanitized(session.notice());
  expect(session.status()).toBe("guest");
});

test("foreign public and opaque IDs cannot use NetEase's cached matches or authorization", async () => {
  const { session, calls } = fixture();
  expect(await session.lyrics(publicTrack, signal())).toBeUndefined();
  await session.connect(file);
  await session.search("模拟", 0, 5, signal());
  for (const foreign of ["qqmusic:57", "kugou:57", "qqmusic-open:" + id, "neteasex-open:" + id]) {
    const track = { ...publicTrack, id: foreign };
    await fails(session.resolve(track, signal()), "unmatched");
    await fails(session.lyrics(track, signal()), "unmatched");
  }
  await fails(session.resolve(publicTrack, signal(), "invalid"), "unavailable");
  expect(calls).toEqual(["guest h1", "search"]);
  session.disconnect();
  expect(await session.lyrics(publicTrack, signal())).toBeUndefined();
  expect(calls).toEqual(["guest h1", "search"]);
});

test("a quality restriction ends playback without another request or a new session", async () => {
  const { session, api, calls } = fixture();
  await session.connect(file);
  api.stream = async (_, __, ___, ____, tier) => {
    calls.push("requested " + tier);
    throw new ApiError("denied");
  };
  await fails(session.resolve({ ...publicTrack, id: "netease-open:" + id }, signal(), "lossless"), "denied");
  expect(calls).toEqual(["guest h1", "requested lossless"]);
  expect(session.status()).toBe("guest");
  session.disconnect();
});

test("explicit lyric matching retains the same session and rejects ambiguous editions", async () => {
  const { session, api, calls } = fixture();
  const input = { title: "示例", artist: "艺术家", duration: 61, album: "专辑" };
  expect(await session.findLyrics(input, signal())).toBeUndefined();
  await session.connect(file);
  api.search = async () => ({ rows: [song(id, input), song("other", input)] });
  expect(await session.findLyrics(input, signal())).toBeUndefined();
  expect(calls).toEqual(["guest h1"]);
  api.search = async () => ({ rows: [song(id, input)] });
  expect(await session.findLyrics(input, signal())).toBe(document);
  expect(calls).toEqual(["guest h1", "lyrics " + guest + " " + id]);
  session.disconnect();
});

async function signedIn(advance: (ms: number) => Promise<void>) {
  const fixtureData = fixture();
  await fixtureData.session.connect(file);
  await fixtureData.session.startScan();
  await advance(2000);
  expect(fixtureData.session.status()).toBe("member");
  return { ...fixtureData, actions: fixtureData.session.libraryActions() };
}
const sampleRecord = { id, name: "条目", artists: [{ name: "甲" }], album: { name: "合集" },
  duration: 25000, originalId: 57, playUrl: "PRIVATE", coverImgUrl: "https://invalid.example/img.png" };

test("guest profile and library reads do not initiate an account flow", async () => {
  const { session, calls } = fixture();
  const actions = session.libraryActions();
  expect(await actions.profile!({}, signal())).toBeNull();
  await session.connect(file);
  expect(await actions.profile!({}, signal())).toBeNull();
  for (const name of ["playlists", "liked", "recent"] as const)
    await fails(actions[name]!({ offset: 0 }, signal()), "signIn");
  expect(calls).toEqual(["guest h1"]);
  expect(session.scanning()).toBe(false);
  session.disconnect();
});

test("created, fixed and subscribed lists retain identity across raw offsets and never leak account fields", () => withClock(async advance => {
  const { session, api, actions } = await signedIn(advance);
  const operations: string[] = [];
  const hearts = { id: "star", name: "红心", specialType: 5, trackCount: 2 };
  api.library = async (_, token, op, data) => {
    expect(token).toBe(member);
    operations.push(op);
    if (op === "profile") return { nickname: "示例用户", signature: "简短介绍", id: "PRIVATE",
      fullVipDetail: [{ type: 15, expireTime: 1 }, { type: 6, expireTime: Date.now() + 60_000 }] };
    if (op === "created") return { recordCount: 3, records: [
      { id: "list", name: "自建", trackCount: 3, creatorId: "PRIVATE" }, { id: "bad#", name: "隐藏" }, hearts,
    ] };
    if (op === "collected") {
      expect(data.offset).toBe(0);
      return { recordCount: 2, records: [hearts, { id: "other", name: "收藏", trackCount: 90 }] };
    }
    if (op === "listTracks") return { id: data.playlistId, trackCount: 4, tracks: [
      sampleRecord, { ...sampleRecord, id: "hidden", visible: false }, sampleRecord,
    ] };
    throw leak;
  };
  expect(await actions.profile!({}, signal())).toEqual({ name: "示例用户", bio: "简短介绍", membership: "黑胶 VIP" });
  const mine = await actions.playlists!({ offset: 0 }, signal());
  expect(mine).toEqual({ nextOffset: 3, more: true, rows: [
    { id: "list", title: "自建", count: 3, owned: true, fixed: false },
    { id: "star", title: "红心", count: 2, owned: true, fixed: true },
  ] });
  const saved = await actions.playlists!({ offset: 3 }, signal());
  expect(saved).toEqual({ nextOffset: 5, more: false, rows: [
    { id: "other", title: "收藏", count: 90, owned: false, fixed: true },
  ] });
  const tracks = await actions.playlist!({ id: "list", offset: 0 }, signal());
  expect(tracks.rows.length).toBe(1);
  expect(tracks.rows[0]).toMatchObject({ id: "netease-open:" + id, title: "条目", duration: 25 });
  expect(tracks).toMatchObject({ more: true, nextOffset: 3 });
  expect(JSON.stringify(tracks)).not.toContain("PRIVATE");
  expect(operations).toEqual(["profile", "created", "collected", "listTracks"]);
  session.disconnect();
}));

test("recent and heart tracks retain opaque IDs and reject a different playlist", () => withClock(async advance => {
  const { session, api, actions } = await signedIn(advance);
  let stars = 0;
  api.library = async (_, __, op, payload) => {
    if (op === "star") { stars++; return { id: "hearts" }; }
    if (op === "recent") return { songListVo: [{ ...sampleRecord, artists: null, artistName: "乙" }] };
    return { id: "hearts", tracks: [sampleRecord], trackCount: 2 };
  };
  const a = await actions.liked!({ offset: 0 }, signal());
  expect(a.rows[0].id).toBe("netease-open:" + id);
  expect((await actions.liked!({ offset: 1 }, signal())).more).toBe(false);
  expect(stars).toBe(1);
  expect((await actions.recent!({ offset: 0 }, signal())).rows[0].artist).toBe("乙");
  await fails(actions.playlist!({ id: "wrong", offset: 0 }, signal()), "unmatched");
  await fails(actions.playlist!({ id: "bad?value", offset: 0 }, signal()), "format");
  session.disconnect();
}));

test("a logout cancels cloud work and the next account cannot resume a previous cursor", () => withClock(async advance => {
  const { session, api, actions } = await signedIn(advance);
  const pending = deferred<Record<string, unknown>>();
  let child: AbortSignal | undefined;
  api.library = async (_, __, op, ___, signal) => {
    if (op === "created") return { records: [{ id: "one", name: "一" }], recordCount: 2 };
    child = signal;
    return pending.promise;
  };
  const first = await actions.playlists!({ offset: 0 }, signal());
  const job = actions.recent!({ offset: 0 }, signal());
  await actions.signOut!({}, signal());
  expect(child?.aborted).toBe(true);
  pending.resolve({ songListVo: [sampleRecord] });
  await fails(job, "abort");
  expect(session.status()).toBe("disconnected");
  await session.connect(file);
  await session.startScan();
  await advance(2000);
  await fails(actions.playlists!({ offset: first.nextOffset! }, signal()), "unavailable");
  session.disconnect();
}));

test("cloud actions use exact recordings, reject fixed lists and invalidate the displayed order after editing", () => withClock(async advance => {
  const { session, api, actions } = await signedIn(advance);
  const mutations: unknown[] = [];
  api.library = async (_, token, op, data) => {
    expect(token).toBe(member);
    if (op === "created") return { records: [{ id: "own", name: "我的歌单" }, { id: "star", name: "红心", specialType: 5 }] };
    if (op === "collected") return { records: [{ id: "other", name: "收藏" }] };
    if (op === "listTracks") return { id: "own", tracks: [{ ...sampleRecord, visible: false }, sampleRecord] };
    mutations.push([op, data]);
    return {};
  };
  const form = { id: "own", trackId: openTrack.id };
  await fails(actions.addToPlaylist!(form, signal()), "denied");
  await actions.playlists!({ offset: 0 }, signal());
  await actions.playlists!({ offset: 2 }, signal());
  for (const key of ["star", "other", "unknown"])
    await fails(actions.addToPlaylist!({ ...form, id: key }, signal()), "denied");
  await fails(actions.like!({ id: "qqmusic:57", on: true }, signal()), "unmatched");
  await fails(actions.like!({ id: "netease:57", on: true }, signal()), "unmatched");
  await actions.playlist!({ id: "own", offset: 0 }, signal());
  await fails(actions.removeFromPlaylist!({ ...form, index: 1 }, signal()), "unmatched");
  await fails(actions.removeFromPlaylist!({ ...form, trackId: "netease-open:other", index: 0 }, signal()), "unmatched");
  expect(mutations).toEqual([]);
  await actions.removeFromPlaylist!({ ...form, index: 0 }, signal());
  await fails(actions.removeFromPlaylist!({ ...form, index: 0 }, signal()), "unmatched");
  await actions.addToPlaylist!(form, signal());
  await actions.like!({ id: "netease:57", on: true }, signal());
  await actions.like!({ id: openTrack.id, on: false }, signal());
  expect(mutations).toEqual([
    ["removeSong", { playlistId: "own", songId: id }], ["addSong", { playlistId: "own", songId: id }],
    ["like", { songId: id, isLike: true }], ["like", { songId: id, isLike: false }],
  ]);
  session.disconnect();
}));

test("cloud writes cannot use guest credentials or repeat a denied change", () => withClock(async advance => {
  const { session, api, actions } = await signedIn(advance);
  const tokens: string[] = [];
  api.library = async (_, token) => { tokens.push(token); throw new ApiError("denied"); };
  const like = () => actions.like!({ id: openTrack.id, on: true }, signal());
  await fails(like(), "denied");
  expect(session.status()).toBe("member");
  session.switchToGuest();
  await fails(like(), "signIn");
  expect(tokens).toEqual([member]);
  session.disconnect();
}));

test("personalized picks, default FM and explicit scene selection share the member session, never media URLs", () => withClock(async advance => {
  const { session, api, actions } = await signedIn(advance);
  const chosen: unknown[] = [];
  api.library = async (_, token, op, payload) => {
    expect(token).toBe(member);
    if (op === "stations") return { categoryList: [
      { type: "mode", detailList: [{ code: "DEFAULT", title: "默认" }] },
      { type: "scene", detailList: [{ code: "RELAX", title: "放松", subTitle: "片刻" },
        { code: "RELAX", title: "重复" }, { code: "untrusted?", title: "不可用" }] },
    ] };
    if (op === "personalized") return { title: "私人推荐", songListVos: [sampleRecord] };
    chosen.push(payload);
    return { records: [sampleRecord, sampleRecord, { ...sampleRecord, id: "removed", visible: false }] };
  };
  expect((await session.personalized(signal())).sections[0].tracks?.length).toBe(1);
  await fails(actions.stationNext!({ id: "scene-RELAX" }, signal()), "unavailable");
  const stations = await actions.stations!({ offset: 0 }, signal());
  expect(stations.rows.map(item => item.id)).toEqual(["mode-DEFAULT", "scene-RELAX"]);
  const next = await actions.stationNext!({ id: "scene-RELAX" }, signal());
  expect(next.length).toBe(1);
  expect(JSON.stringify(next)).not.toContain("PRIVATE");
  expect((await actions.fm!({}, signal()))[0].id).toBe(openTrack.id);
  expect(chosen).toEqual([{ type: "scene", code: "RELAX" }, { type: "mode", code: "DEFAULT" }]);
  session.switchToGuest();
  await fails(actions.fm!({}, signal()), "signIn");
  await fails(session.personalized(signal()), "signIn");
  session.disconnect();
}));

test("public comments never expose or coerce an open ID and only an exact mapping is accepted", async () => {
  const { session, api, calls } = fixture();
  expect(await session.publicID("netease:57", signal())).toBe(57);
  await fails(session.publicID("qqmusic:57", signal()), "unmatched");
  await fails(session.publicID("netease-open:57", signal()), "setup");
  expect(calls.length).toBe(0);
  await session.connect(file);
  api.detail = async (_, __, key) => { calls.push("mapped " + key); return key === "57" ? { originalId: 86 } : {}; };
  expect(await session.publicID("netease-open:57", signal())).toBe(86);
  expect(await session.publicID("netease-open:57", signal())).toBe(86);
  await fails(session.publicID(openTrack.id, signal()), "unmatched");
  expect(calls).toEqual(["guest h1", "mapped 57", "mapped " + id]);
  session.disconnect();
});
