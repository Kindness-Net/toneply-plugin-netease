// Only the isolated headless project in scripts/access-smoke.mjs mounts this
// view. Single-file drops exercise NSH's real per-VM grants without a dialog.
import { Text, View, signal } from "nsh";
import { fileURLToPath } from "url";
import { createAccess } from "../neteaseAccess";
import { NetEaseApi } from "../neteaseApi";
import { NetEaseSession } from "../netease";

const guest = "synthetic-g", member = "synthetic-m", qrKey = "synthetic-scan";
const login = "https://music.163.com/login?uniKey=" + qrKey;
const query = "单测 + & =";
const algorithm = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
const bytes = (s: string) => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const abort = () => new AbortController().signal;
function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("probe check failed");
}

async function rejected(promise: Promise<unknown>, code: string, path: string) {
  const error = await promise.then(() => null, (e: unknown) => e);
  check(error instanceof Error && (error as Error & { code?: string }).code === code);
  const diagnostic = [error.message, String(error), JSON.stringify(error)].join(" ");
  for (const value of [path, "fixture-private", "PRIVATE KEY", guest, member, "accessToken", "appId="])
    check(!diagnostic.includes(value));
}

// Verify inside this VM with the fixture public key and original fields. Neither
// the signed body nor its signature is passed to the runner or its logs.
async function verify(body: string, spki: string, app: string, token: string) {
  const fields = new URLSearchParams(body);
  const signature = fields.get("sign");
  check(signature && fields.getAll("sign").length === 1);
  fields.delete("sign");
  fields.sort();
  check([...fields.keys()].join() === (token ? "accessToken," : "") + "appId,bizContent,device,signType,timestamp");
  check(fields.get("appId") === app && fields.get("signType") === "RSA_SHA256");
  check(Math.abs(Number(fields.get("timestamp")) - Date.now()) < 60000);
  check(fields.get("accessToken") === (token || null));
  check(JSON.parse(fields.get("device")!).deviceId === "device-" + app);
  const message = [...fields].map(([k, v]) => k + "=" + v).join("&");
  const key = await crypto.subtle.importKey("spki", bytes(spki), algorithm, false, ["verify"]);
  check(await crypto.subtle.verify(algorithm, key, bytes(signature), new TextEncoder().encode(message)));
  return JSON.parse(fields.get("bizContent")!) as Record<string, unknown>;
}

export function AccessProbe({ keys }: { keys: string[] }) {
  const label = signal("ready");
  const NeteaseAccess = createAccess();
  const handles: string[] = [];
  const access = {
    async open(path: string) {
      const handle = await NeteaseAccess.open(path);
      check(/^[0-9a-f]{32}$/.test(handle) && !handles.includes(handle));
      handles.push(handle);
      return handle;
    },
    close: (handle: string) => NeteaseAccess.close(handle),
    qr: (text: string) => NeteaseAccess.qr(text),
  };

  const songId = "open-test";
  const cases = [
    ["oauth2/login/anonymous", ""],
    ["user/oauth2/qrcodekey/get/v2", guest],
    ["oauth2/device/login/qrcode/get", guest],
    ["search/song/get/v3", member],
    ["user/profile/get/v2", member],
    ["playlist/song/like/v2", member],
    ["song/playurl/get/v2", member],
    ["song/lyric/word/by/word/get", member],
    ["search/song/get/v3", guest],
    ["oauth2/login/anonymous", ""],
    ["search/song/get/v3", guest],
  ];
  let sent = 0;
  const fake: typeof fetch = async (url, options) => {
    const [path, token] = cases[sent];
    const index = sent < cases.length - 2 ? 0 : 1, app = "test-" + index;
    check(url === "https://openapi.music.163.com/openapi/music/basic/" + path);
    check(options?.method === "POST" && options.credentials === "omit" && options.redirect === "error");
    check(typeof options.body === "string");
    const biz = await verify(options.body, keys[index], app, token);
    let data;
    if (!token) {
      check(biz.clientId === app);
      data = { accessToken: guest };
    } else if (sent === 1) {
      check(biz.type === 2 && biz.expiredKey === "300");
      data = { uniKey: qrKey, qrCodeUrl: login };
    } else if (sent === 2) {
      check(biz.key === qrKey && biz.clientId === app);
      data = { status: 803, accessToken: { accessToken: member, expireTime: 120 } };
    } else if (path === "user/profile/get/v2") {
      check(!Object.keys(biz).length);
      data = { nickname: "Fixture" };
    } else if (path === "playlist/song/like/v2") {
      check(biz.isLike === true && biz.songId === songId);
      data = true;
    } else if (path === "song/playurl/get/v2") {
      check(biz.bitrate === 999 && biz.songId === songId && !("quality" in biz));
      data = { songId, url: "https://m1.music.126.net/fixture-only", level: "lossless", type: "FLAC" };
    } else if (path === "song/lyric/word/by/word/get") {
      check(biz.songId === songId && Object.keys(biz).length === 1);
      data = { songId, noLyric: true };
    } else {
      check(biz.qualityFlag === true && biz.keyword === query && biz.offset === 0 && biz.limit === 5);
      data = { records: [] };
    }
    sent++;
    return Response.json({ code: 200, data });
  };
  let changed!: () => void;
  const authenticated = new Promise<void>(done => { changed = done; });
  const session = new NetEaseSession(access, new NetEaseApi(NeteaseAccess, fake), () => {
    if (session.status() === "member") changed();
  }, () => true);
  const sign = (handle: string) => NeteaseAccess.form(handle, "guest", "{}", "");
  const search = () => session.search(query, 0, 5, abort());

  async function run(uris: string[]) {
    check(uris.length === 1);
    const path = fileURLToPath(uris[0]);
    if (label() === "ready") {
      const other = fileURLToPath(new URL("first.json", uris[0]));
      await rejected(NeteaseAccess.open(other), "ERR_ACCESS_DENIED", other);
      await rejected(NeteaseAccess.open(path), "ERR_PROFILE_FORMAT", path);
      label.set("format");
    } else if (label() === "format") {
      await rejected(NeteaseAccess.open(path), "ERR_PROFILE_KEY", path);
      label.set("key");
    } else if (label() === "key") {
      await rejected(NeteaseAccess.open(path), "ERR_PROFILE_KEY", path);
      label.set("limit");
    } else if (label() === "limit") {
      await session.connect(path);
      check(session.status() === "guest" && sent === 1);
      await rejected(NeteaseAccess.form(handles[0], "arbitrary", "{}", guest), "ERR_PROFILE_REQUEST", path);
      await session.startScan();
      const rows = session.matrix();
      check(rows.length >= 21 && (rows.length - 21) % 4 === 0 && rows[0].startsWith("11111110"));
      check(rows.every(row => row.length === rows.length && /^[01]+$/.test(row)));
      await authenticated;
      check(!session.scanning() && !session.matrix().length);
      await search();
      const actions = session.libraryActions();
      check((await actions.profile!({}, abort()))?.name === "Fixture");
      const track = { id: "netease-open:" + songId, title: "Test", artist: "Fixture", album: "Unit", duration: 60 };
      await actions.like!({ id: track.id, on: true }, abort());
      const stream = await session.resolve(track, abort(), "lossless");
      check(stream.quality === "lossless" && stream.format === "flac");
      check(await session.lyrics(track, abort()) === undefined);
      session.switchToGuest();
      check(session.status() === "guest");
      await search();
      label.set("first");
    } else {
      check(label() === "first");
      await session.connect(path);
      check(session.status() === "guest" && handles.length === 2);
      await rejected(sign(handles[0]), "ERR_ACCESS_DENIED", path);
      NeteaseAccess.close(handles[0]);
      await search();
      session.disconnect();
      await rejected(sign(handles[1]), "ERR_ACCESS_DENIED", path);
      check(session.status() === "disconnected" && sent === cases.length);
      label.set("done");
    }
  }

  return <View class="flex-1" testID="access"
    onFileDrop={event => void run(event.uris).catch(() => { session.disconnect(); label.set("failed"); })}>
    <Text>{label()}</Text>
  </View>;
}
