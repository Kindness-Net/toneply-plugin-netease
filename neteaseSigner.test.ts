import { expect, test } from "nsh/test";
import { NetEaseSigner } from "./neteaseSigner";

// Use a fresh in-memory WebCrypto key. Nothing is read from disk or the network.
const algorithm = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
const encode = (s: string) => new TextEncoder().encode(s);
const device = {
  channel: "unit", deviceId: "simulator-1", deviceType: "fixture", appVer: "1.2.3",
  os: "test", osVer: "1", brand: "测试 + &", model: "case", clientIp: "192.0.2.1", netStatus: "offline",
};
const appId = "sample-app", path = "/unit/private-test.json", token = "sample-token+/";
const keyPair = (modulusLength = 2048) => crypto.subtle.generateKey(
  { ...algorithm, modulusLength, publicExponent: new Uint8Array([1, 0, 1]) }, true, ["sign", "verify"],
);
type Pair = Awaited<ReturnType<typeof keyPair>>;
const profile = (privateKey: string, extra = {}) => JSON.stringify({ appId, privateKey, device, ...extra });

async function material(pair: Pair, pkcs1 = false, pem = false) {
  const bytes = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  try {
    // WebCrypto exports a version-0 PrivateKeyInfo with rsaEncryption
    // and a two-octet length on the privateKey OCTET STRING.
    if (pkcs1 && !(bytes[22] === 4 && bytes[23] === 130 && bytes[26] === 48))
      throw new Error("Unexpected WebCrypto encoding");
    const body = btoa(String.fromCharCode(...bytes.subarray(pkcs1 ? 26 : 0)));
    if (!pem) return body;
    const label = pkcs1 ? "RSA PRIVATE KEY" : "PRIVATE KEY";
    return "-----BEGIN " + label + "-----\r\n" + body.match(/.{1,64}/g)!.join("\r\n") +
      "\r\n-----END " + label + "-----";
  } finally {
    bytes.fill(0);
  }
}

async function rejected(promise: Promise<unknown>, code: string) {
  const caught = await promise.then(() => null, (error: unknown) => error);
  if (!(caught instanceof Error)) throw new Error("Expected a safe profile error");
  expect((caught as Error & { code?: string }).code).toBe(code);
  const display = [caught.message, String(caught), JSON.stringify(caught)].join(" ");
  for (const sample of [path, appId, device.deviceId, "bad-secret", token, "PRIVATE KEY", "accessToken="])
    expect(display.includes(sample)).toBe(false);
}

async function verify(pair: Pair, body: string, expected: object, access = "") {
  const fields = new URLSearchParams(body);
  const keys = ["appId", "bizContent", "device", "signType", "timestamp"];
  if (access) keys.unshift("accessToken");
  expect([...fields.keys()]).toEqual([...keys, "sign"]);
  expect(fields.get("accessToken") === (access || null)).toBe(true);
  expect(fields.get("appId")).toBe(appId);
  expect(fields.get("signType")).toBe("RSA_SHA256");
  expect(Math.abs(Number(fields.get("timestamp")) - Date.now())).toBeLessThan(60000);
  expect(JSON.parse(fields.get("bizContent")!)).toEqual(expected);
  expect(JSON.parse(fields.get("device")!)).toEqual(device);
  const data = encode(keys.map(k => k + "=" + fields.get(k)).join("&"));
  const signature = Uint8Array.from(atob(fields.get("sign")!), c => c.charCodeAt(0));
  try {
    expect(await crypto.subtle.verify(algorithm, pair.publicKey, signature, data)).toBe(true);
  } finally {
    signature.fill(0);
    data.fill(0);
  }
}

test("PKCS#1 and PKCS#8 accept Base64 or PEM and clear the selected bytes immediately", async () => {
  const pair = await keyPair();
  for (const pkcs1 of [false, true]) for (const pem of [false, true]) {
    const input = encode(profile(await material(pair, pkcs1, pem)));
    const signer = new NetEaseSigner(async () => input);
    const handle = await signer.open(path);
    expect(input.every(value => !value)).toBe(true);
    expect(/^[a-f0-9]{32}$/.test(handle)).toBe(true);
    expect(JSON.stringify(signer)).toBe("{}");
    await verify(pair, await signer.form(handle, "guest", "{}", ""), { clientId: appId });
    signer.close(handle);
  }
});

test("OpenAPI operations sign sorted UTF-8 fields before form encoding", async () => {
  const pair = await keyPair();
  const input = encode(profile(await material(pair)));
  const signer = new NetEaseSigner(async () => input);
  const handle = await signer.open(path);
  const songId = "AA_-98+/==", keyword = '测试 + & = % "键": 值';
  const options = { keyword, limit: 25, offset: 50 };
  for (const [operation, payload, expected] of [
    ["guest", {}, { clientId: appId }],
    ["qr", {}, { type: 2, expiredKey: "300" }],
    ["poll", { key: "poll_1" }, { key: "poll_1", clientId: appId }],
    ["search", options, { ...options, qualityFlag: true }],
    ["personalized", {}, { limit: 12, qualityFlag: true }],
    ["stations", {}, { categoryMode: "moreScene" }],
    ["roaming", { type: "scene", code: "RELAX" }, { type: "scene", code: "RELAX", limit: 3, withPlayUrl: false }],
    ["like", { songId, isLike: true }, { songId, isLike: true }],
    ["like", { songId, isLike: false }, { songId, isLike: false }],
    ["addSong", { playlistId: "abc", songId }, { playlistId: "abc", songIdList: [songId] }],
    ["removeSong", { playlistId: "abc", songId }, { playlistId: "abc", songIdList: [songId] }],
    ["profile", {}, {}], ["star", {}, {}],
    ["recent", {}, { limit: 300, qualityFlag: true }],
    ["created", { limit: 30, offset: 0 }, { limit: 30, offset: 0 }],
    ["collected", { limit: 30, offset: 30 }, { limit: 30, offset: 30 }],
    ["listTracks", { playlistId: "abc", limit: 30, offset: 0 },
      { playlistId: "abc", limit: 30, offset: 0, qualityFlag: true }],
    ["detail", { songId }, { songId, withUrl: false }],
    ["stream", { songId, quality: "standard" }, { songId, bitrate: 128 }],
    ["stream", { songId, quality: "higher" }, { songId, bitrate: 192 }],
    ["stream", { songId, quality: "exhigh" }, { songId, bitrate: 320 }],
    ["stream", { songId, quality: "lossless" }, { songId, bitrate: 999 }],
    ["stream", { songId, quality: "hires" }, { songId, bitrate: 1999 }],
    ...["jymaster", "jyeffect", "sky", "vivid"].map(level => ["stream", { songId, quality: level }, { songId, level }] as const),
    ["lyrics", { songId }, { songId }],
  ] as const) {
    const access = operation === "guest" ? "" : token;
    const body = await signer.form(handle, operation, JSON.stringify(payload), access);
    await verify(pair, body, expected, access);
  }
  signer.close(handle);
});

test("the 64 KiB profile limit includes the BOM, whitespace and every input byte", async () => {
  const pair = await keyPair(), key = await material(pair);
  const json = encode("\uFEFF" + profile(key, { device: { ...device, clientIp: "2001:db8::1" } }));
  const max = new Uint8Array(65536).fill(32);
  max.set(json);
  json.fill(0);
  const oversize = new Uint8Array(65537).fill(32);
  oversize.set(max);
  const signer = new NetEaseSigner(async file => file === path ? max : oversize);
  await rejected(signer.open("oversize"), "ERR_PROFILE_FORMAT");
  expect(oversize.every(b => b === 0)).toBe(true);
  const handle = await signer.open(path);
  expect(max.every(b => b === 0)).toBe(true);
  signer.close(handle);
});

test("profile syntax, unknown and duplicate fields and invalid device data are rejected before import", async () => {
  const invalid = [
    "", "null", "[]", "{}", "{not JSON", profile("bad-secret", { appId: "" }),
    profile("bad-secret", { extra: 1 }), profile("bad-secret", { privateKey: 123 }),
    profile("bad-secret", { device: Object.values(device) }),
    profile("bad-secret").replace("{", '{"appId":"a",'),
    profile("bad-secret").replace('"model":', '"model":"a","model":'),
    ...[{ deviceId: "" }, { channel: null }, { brand: "bad\nvalue" }, { manufacturer: "x" },
      { appVer: "1.2" }, { appVer: "12345.1.2" }, { appVer: "1.a.2" }, { clientIp: "example.test" },
      { clientIp: "256.0.0.1" }, { clientIp: "::xyz" }].map(bad => profile("bad-secret", { device: { ...device, ...bad } })),
  ];
  for (const bytes of [...invalid.map(encode), new Uint8Array([0xff, 0x80])]) {
    const signer = new NetEaseSigner(async () => bytes);
    await rejected(signer.open(path), "ERR_PROFILE_FORMAT");
    expect(bytes.every(b => b === 0)).toBe(true);
  }
});

test("an invalid key, mismatched PEM label or short public modulus cannot sign", async () => {
  const pair = await keyPair();
  const pem = await material(pair, false, true);
  const small = await material(await keyPair(2047));
  const keys = ["", "bad-secret", "QUJD", "-----BEGIN ENCRYPTED PRIVATE KEY-----",
    pem.replaceAll("PRIVATE KEY", "RSA PRIVATE KEY"), pem + "bad-secret", small];
  for (const key of keys) {
    const bytes = encode(profile(key));
    const signer = new NetEaseSigner(async () => bytes);
    await rejected(signer.open(path), "ERR_PROFILE_KEY");
    expect(bytes.every(b => b === 0)).toBe(true);
  }
});

// The upper key-size limit is exercised with disposable keys generated by
// scripts/access-smoke.mjs, outside NSH's synchronous JS execution budget.
test("file reader exceptions never leak a path or inherit arbitrary error codes", async () => {
  for (const code of ["ERR_ACCESS_DENIED", "ERR_PROFILE_FORMAT", "ERR_PROFILE_KEY", "OTHER", undefined]) {
    const signer = new NetEaseSigner(async () => {
      throw Object.assign(new Error(path + " bad-secret " + token), { code });
    });
    await rejected(signer.open(path), code === "ERR_PROFILE_FORMAT" ? code : "ERR_ACCESS_DENIED");
  }
});

test("a stale file read or close cannot overwrite a newer key, and a pending signature is revocable", async () => {
  const pair = await keyPair();
  const input = encode(profile(await material(pair)));
  const delayed = input.slice();
  let release!: (data: Uint8Array) => void;
  const waiting = new Promise<Uint8Array>(resolve => { release = resolve; });
  const signer = new NetEaseSigner(file => file === "slow" ? waiting : Promise.resolve(input.slice()));
  const previous = await signer.open(path);
  const slow = signer.open("slow");
  const current = await signer.open(path);
  input.fill(0);
  release(delayed);
  await rejected(slow, "ERR_ACCESS_DENIED");
  expect(delayed.every(b => b === 0)).toBe(true);
  expect(previous === current).toBe(false);
  signer.close(previous);
  const guest = (handle: string) => signer.form(handle, "guest", "{}", "");
  await rejected(guest(previous), "ERR_ACCESS_DENIED");
  await verify(pair, await guest(current), { clientId: appId });
  const pending = guest(current);
  signer.close(current);
  signer.close(current);
  await rejected(pending, "ERR_ACCESS_DENIED");
  await rejected(guest(current), "ERR_ACCESS_DENIED");
});

test("the signer accepts no extra fields, arbitrary messages or caller-supplied playback parameters", async () => {
  const key = await material(await keyPair());
  const signer = new NetEaseSigner(async () => encode(profile(key)));
  const handle = await signer.open(path);
  for (const [op, payload] of [
    ["other", "{}"], ["constructor", "{}"], ["guest", "[]"], ["guest", '{"clientId":"other"}'],
    ["qr", '{"type":1}'], ["poll", '{"key":""}'], ["poll", '{"key":"x","key":"y"}'],
    ["like", '{"songId":"x","isLike":"true"}'], ["like", '{"songId":"x","isLike":1}'],
    ["addSong", '{"playlistId":"x","songIdList":["x","y"]}'], ["removeSong", '{"playlistId":"x","songId":"y#"}'],
    ["roaming", '{"type":"other","code":"DEFAULT"}'], ["roaming", '{"type":"mode","code":"bad?"}'],
    ["roaming", '{"type":"scene","code":"X","withPlayUrl":true}'], ["personalized", '{"limit":40}'],
    ["profile", '{"uid":"x"}'], ["recent", '{"limit":2048}'], ["star", '{"offset":1}'],
    ["created", '{"limit":30,"offset":-1}'], ["collected", '{"limit":31,"offset":0}'],
    ["listTracks", '{"playlistId":"#","limit":30,"offset":0}'],
    ["detail", '{"songId":"x","withUrl":true}'], ["stream", '{"songId":"x","bitrate":128}'],
    ["stream", '{"songId":"x","quality":"bad"}'], ["stream", '{"songId":"x","quality":"sky","effects":"abc"}'],
    ["lyrics", '{"songId":33}'], ["lyrics", '{"songId":"x&y"}'], ["lyrics", '{"songId":""}'],
    ["lyrics", JSON.stringify({ songId: "x".repeat(257) })], ["guest", "{}".padEnd(4097)],
    ...[{ keyword: "" }, { offset: 1.2 }, { offset: -1 }, { offset: 2147483648 },
      { limit: 0 }, { limit: 101 }, { qualityFlag: false }].map(bad =>
      ["search", JSON.stringify({ keyword: "unit", offset: 0, limit: 2, ...bad })]),
  ]) {
    await rejected(signer.form(handle, op, payload, op === "guest" ? "" : token), "ERR_PROFILE_REQUEST");
  }
  await rejected(signer.form(handle, "guest", "{}", token), "ERR_PROFILE_REQUEST");
  for (const invalid of ["", "bad\nvalue", "other&appId=fake", "x".repeat(8193)])
    await rejected(signer.form(handle, "qr", "{}", invalid), "ERR_PROFILE_REQUEST");
  signer.close(handle);
});
