import { qualityRequest } from "./quality";

// The reader owns the user grant. This class never stores a path, key text,
// authentication token or completed request. WebCrypto owns the signing key.
const algorithm = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
const encoder = new TextEncoder();
const deviceFields = [
  "channel", "deviceId", "deviceType", "appVer", "os", "osVer", "brand", "model", "clientIp", "netStatus",
];
const messages = {
  ERR_ACCESS_DENIED: "请先选择一个授权文件",
  ERR_PROFILE_FORMAT: "授权文件格式不正确",
  ERR_PROFILE_KEY: "授权文件中的密钥无效",
  ERR_PROFILE_REQUEST: "请求参数无效",
  ERR_PROFILE_FAILED: "无法完成本次授权操作",
};

type Code = keyof typeof messages;
type Key = Awaited<ReturnType<typeof crypto.subtle.importKey>>;
type Session = { handle: string; app: string; device: string; key: Key };
type Row = Record<string, unknown>;

function fail(code: Code): never {
  throw Object.assign(new Error(messages[code]), { code });
}

function text(value: unknown, limit: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= limit &&
    value.trim() === value && !/[\p{Cc}\p{Cs}]/u.test(value) && encoder.encode(value).length <= limit;
}

function opaque(s: unknown, max: number): s is string {
  return typeof s === "string" && s.length > 0 && s.length <= max && !/[^A-Za-z0-9_+=/-]/.test(s);
}

function address(ip: string) {
  if (ip.includes(":")) {
    if (/[^0-9a-f:.]/i.test(ip)) return false;
    try { return new URL("https://[" + ip + "]/").hostname.startsWith("["); } catch { return false; }
  }
  const parts = ip.split(".");
  return parts.length === 4 && parts.every(p => /^(0|[1-9]\d{0,2})$/.test(p) && Number(p) <= 255);
}

function shape(value: unknown, keys: string[]): value is Row {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k));
}

// JSON.parse keeps only the last of two duplicate keys. These fixed schemas
// have a known total member count, including the single nested device object.
function object(json: string, keys: string[], extra = 0): Row {
  const code = extra ? "ERR_PROFILE_FORMAT" : "ERR_PROFILE_REQUEST";
  let row: unknown;
  try { row = JSON.parse(json); } catch { fail(code); }
  if (!shape(row, keys)) fail(code);
  let count = 0, quoted = false;
  for (let i = 0; i < json.length; i++) {
    if (quoted && json[i] === "\\") i++;
    else if (json[i] === '"') quoted = !quoted;
    else if (!quoted && json[i] === ":") count++;
  }
  if (count !== keys.length + extra) fail(code);
  return row;
}

function decodeKey(source: string) {
  let body = source.trim(), type: "auto" | "pkcs1" | "pkcs8" = "auto";
  if (body.startsWith("-----")) {
    const label = body.startsWith("-----BEGIN RSA PRIVATE KEY-----") ? "RSA PRIVATE KEY" : "PRIVATE KEY";
    const start = "-----BEGIN " + label + "-----", end = "-----END " + label + "-----";
    if (!body.startsWith(start) || !body.endsWith(end)) fail("ERR_PROFILE_KEY");
    body = body.slice(start.length, -end.length);
    type = label === "PRIVATE KEY" ? "pkcs8" : "pkcs1";
  }
  const encoded = body.replace(/[ \r\n\t\v\f]/g, "");
  if (encoded.length % 4 !== 0 || !/^[a-zA-Z0-9+/]+={0,2}$/.test(encoded)) fail("ERR_PROFILE_KEY");
  try {
    const binary = atob(encoded);
    if (btoa(binary) !== encoded) fail("ERR_PROFILE_KEY");
    return { der: Uint8Array.from(binary, c => c.charCodeAt(0)), type };
  } catch { fail("ERR_PROFILE_KEY"); }
}

function profile(bytes: Uint8Array) {
  if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > 65536) fail("ERR_PROFILE_FORMAT");
  let json: string;
  try { json = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { fail("ERR_PROFILE_FORMAT"); }
  const { appId: app, privateKey, device } = object(
    json.replace(/^\uFEFF/, ""), ["appId", "privateKey", "device"], deviceFields.length,
  );
  if (!text(app, 256) || app.includes("&") || typeof privateKey !== "string" ||
      !shape(device, deviceFields) || !deviceFields.every(k => text(device[k], 256)) ||
      !/^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(device.appVer as string) || !address(device.clientIp as string))
    fail("ERR_PROFILE_FORMAT");
  return { app, device: JSON.stringify(device), material: decodeKey(privateKey) };
}

// Slices only. All items in a bounded profile have DER lengths of at
// most two octets. WebCrypto remains responsible for key validation.
function item(data: Uint8Array, tag: number) {
  let start = 2, length = data[1];
  if (data[0] !== tag || length === 0x80 || length > 0x82) fail("ERR_PROFILE_KEY");
  if (length === 0x81) length = data[start++];
  else if (length === 0x82) length = data[start++] * 256 + data[start++];
  if (!length || start + length > data.length) fail("ERR_PROFILE_KEY");
  return [data.subarray(start, start + length), data.subarray(start + length)] as const;
}

function container(der: Uint8Array) {
  const [sequence, trailing] = item(der, 0x30);
  if (trailing.length) fail("ERR_PROFILE_KEY");
  let fields = item(sequence, 0x02)[1]; // skip version
  const pkcs8 = fields[0] === 0x30;
  if (pkcs8) {
    const octets = item(item(fields, 0x30)[1], 0x04)[0]; // AlgorithmIdentifier, privateKey
    const [rsa, rest] = item(octets, 0x30);
    if (rest.length) fail("ERR_PROFILE_KEY");
    fields = item(rsa, 0x02)[1];
  }
  // NSH 0.12 rounds modulusLength up to a byte. Check the actual public
  // modulus too. A DER positive INTEGER needs a sign byte if its top bit is set.
  const [modulus] = item(fields, 0x02);
  if (modulus[0] >= 128 || (modulus[0] === 0 && modulus[1] < 128)) fail("ERR_PROFILE_KEY");
  const unsigned = modulus.subarray(modulus[0] === 0 ? 1 : 0);
  if (unsigned.length < 256 || unsigned.length > 512 ||
      (unsigned.length === 256 && unsigned[0] < 128)) fail("ERR_PROFILE_KEY");
  return pkcs8 ? "pkcs8" : "pkcs1";
}

// RFC 5208 PrivateKeyInfo wraps an existing PKCS#1 RSAPrivateKey verbatim.
// For the permitted RSA sizes both DER lengths have two octets. No private
// integers are parsed here. Only WebCrypto validates and operates on keys.
function wrapPkcs1(der: Uint8Array) {
  const n = der.length, length = n + 22;
  if (n < 256 || length > 65535) fail("ERR_PROFILE_KEY");
  const bytes = new Uint8Array(n + 26);
  bytes.set([
    0x30, 0x82, length >> 8, length & 255, 0x02, 0x01, 0x00,
    0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00,
    0x04, 0x82, n >> 8, n & 255,
  ]);
  bytes.set(der, 26);
  return bytes;
}

async function importKey({ der, type }: ReturnType<typeof decodeKey>): Promise<Key> {
  let wrapped: Uint8Array | undefined;
  try {
    const format = container(der);
    if (type !== "auto" && type !== format) fail("ERR_PROFILE_KEY");
    if (format === "pkcs1") wrapped = wrapPkcs1(der);
    const key = await crypto.subtle.importKey("pkcs8", wrapped ?? der, algorithm, false, ["sign"]);
    const modulusLength = "modulusLength" in key.algorithm ? key.algorithm.modulusLength : undefined;
    if (key.type !== "private" || key.extractable || key.usages.length !== 1 || key.usages[0] !== "sign" ||
        typeof modulusLength !== "number" || !Number.isInteger(modulusLength) || modulusLength < 2048 || modulusLength > 4096) fail("ERR_PROFILE_KEY");
    return key;
  } catch { fail("ERR_PROFILE_KEY"); }
  finally { der.fill(0); wrapped?.fill(0); }
}

function business(app: string, operation: string, payload: string) {
  if (typeof payload !== "string" || payload.length > 4096 || encoder.encode(payload).length > 4096)
    fail("ERR_PROFILE_REQUEST");
  switch (operation) {
    case "personalized":
      object(payload, []);
      return { limit: 12, qualityFlag: true };
    case "stations":
      object(payload, []);
      return { categoryMode: "moreScene" };
    case "roaming": {
      const { type, code } = object(payload, ["type", "code"]);
      if ((type !== "mode" && type !== "scene") || typeof code !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(code))
        fail("ERR_PROFILE_REQUEST");
      return { type, code, limit: 3, withPlayUrl: false };
    }
    case "like": {
      const { songId, isLike } = object(payload, ["songId", "isLike"]);
      if (!opaque(songId, 256) || typeof isLike !== "boolean") fail("ERR_PROFILE_REQUEST");
      return { songId, isLike };
    }
    case "addSong":
    case "removeSong": {
      const { songId, playlistId } = object(payload, ["songId", "playlistId"]);
      if (!opaque(songId, 256) || !opaque(playlistId, 256)) fail("ERR_PROFILE_REQUEST");
      return { playlistId, songIdList: [songId] };
    }
    case "profile":
    case "star":
      return object(payload, []);
    case "recent":
      object(payload, []);
      return { limit: 300, qualityFlag: true };
    case "created":
    case "collected":
    case "listTracks": {
      const fields = operation === "listTracks" ? ["playlistId", "limit", "offset"] : ["limit", "offset"];
      const { playlistId, limit, offset } = object(payload, fields);
      if (limit !== 30 || typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0 || offset > 100_000)
        fail("ERR_PROFILE_REQUEST");
      if (operation !== "listTracks") return { limit, offset };
      if (!opaque(playlistId, 256)) fail("ERR_PROFILE_REQUEST");
      return { playlistId, limit, offset, qualityFlag: true };
    }
    case "guest":
    case "qr":
      object(payload, []);
      return operation === "guest" ? { clientId: app } : { type: 2, expiredKey: "300" };
    case "poll": {
      const { key } = object(payload, ["key"]);
      if (!opaque(key, 1024)) fail("ERR_PROFILE_REQUEST");
      return { key, clientId: app };
    }
    case "search": {
      const { keyword, limit, offset } = object(payload, ["keyword", "limit", "offset"]);
      if (!text(keyword, 1024) || typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 100 ||
          typeof offset !== "number" || !Number.isInteger(offset) || offset < 0 || offset > 2147483647)
        fail("ERR_PROFILE_REQUEST");
      return { keyword, limit, offset, qualityFlag: true };
    }
    case "stream": {
      const { songId, quality } = object(payload, ["songId", "quality"]);
      const spec = qualityRequest(quality);
      if (!opaque(songId, 256) || !spec) fail("ERR_PROFILE_REQUEST");
      return { songId, ...spec };
    }
    case "detail":
    case "lyrics": {
      const { songId } = object(payload, ["songId"]);
      if (!opaque(songId, 256)) fail("ERR_PROFILE_REQUEST");
      if (operation === "detail") return { songId, withUrl: false };
      return { songId };
    }
    default: fail("ERR_PROFILE_REQUEST");
  }
}

export class NetEaseSigner {
  #serial = 0;
  #session?: Session;

  constructor(private readonly read: (path: string) => Promise<Uint8Array>) {}

  async open(path: string): Promise<string> {
    const serial = ++this.#serial;
    let bytes: Uint8Array;
    try { bytes = await this.read(path); }
    catch (e) {
      if ((e as { code?: string } | null)?.code === "ERR_PROFILE_FORMAT") fail("ERR_PROFILE_FORMAT");
      fail("ERR_ACCESS_DENIED");
    }
    let parsed: ReturnType<typeof profile>;
    try {
      if (serial !== this.#serial) fail("ERR_ACCESS_DENIED");
      parsed = profile(bytes);
    } finally {
      if (bytes instanceof Uint8Array) bytes.fill(0);
    }
    const key = await importKey(parsed.material);
    if (serial !== this.#serial) fail("ERR_ACCESS_DENIED");
    const random = new Uint8Array(16);
    try { crypto.getRandomValues(random); } catch { fail("ERR_PROFILE_FAILED"); }
    const handle = Array.from(random, b => b.toString(16).padStart(2, "0")).join("");
    this.#session = { handle, app: parsed.app, device: parsed.device, key };
    return handle;
  }

  close(handle: string) {
    if (this.#session?.handle === handle) this.#session = undefined;
  }

  async form(handle: string, operation: string, payload: string, token: string): Promise<string> {
    const current = this.#session;
    if (!current || current.handle !== handle) fail("ERR_ACCESS_DENIED");
    if (operation === "guest" ? token !== "" : !opaque(token, 8192)) fail("ERR_PROFILE_REQUEST");
    const fields = new URLSearchParams();
    if (token) fields.set("accessToken", token);
    fields.set("appId", current.app);
    fields.set("bizContent", JSON.stringify(business(current.app, operation, payload)));
    fields.set("device", current.device);
    fields.set("signType", "RSA_SHA256");
    fields.set("timestamp", String(Date.now()));
    fields.sort();
    // Sign the ordered original UTF-8 values. URL encoding happens only
    // after the signature has been appended to this exact set of fields.
    const message = encoder.encode([...fields].map(([k, v]) => k + "=" + v).join("&"));
    let signature: Uint8Array | undefined;
    try {
      try { signature = new Uint8Array(await crypto.subtle.sign(algorithm, current.key, message)); }
      catch { fail("ERR_PROFILE_FAILED"); }
      if (current !== this.#session) fail("ERR_ACCESS_DENIED");
      fields.append("sign", btoa(String.fromCharCode(...signature)));
      return fields.toString();
    } finally {
      message.fill(0);
      signature?.fill(0);
    }
  }
}
