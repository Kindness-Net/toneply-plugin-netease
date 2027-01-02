import { createHash, randomBytes } from "crypto";
import { SourceError } from "./host/audioSource";

export type Row = Record<string, unknown>;
export type Fetcher = (url: string, options: RequestInit) => Promise<Response>;

const apiOrigin = "https://interface.music.163.com";
const siteOrigin = "https://music.163.com";
const eapiKey = new TextEncoder().encode("e82ckenh8dichen8");
export const userAgent =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36 NeteaseMusicDesktop/3.1.17.204416";
const maxResponseBytes = 4 * 1024 * 1024;
const requestTimeoutMs = 15_000;

// Standard FIPS-197 AES-128 S-box and round constants for NetEase EAPI (AES-128-ECB + PKCS7).
const sbox = new Uint8Array([
  0x63,0x7c,0x77,0x7b,0xf2,0x6b,0x6f,0xc5,0x30,0x01,0x67,0x2b,0xfe,0xd7,0xab,0x76,
  0xca,0x82,0xc9,0x7d,0xfa,0x59,0x47,0xf0,0xad,0xd4,0xa2,0xaf,0x9c,0xa4,0x72,0xc0,
  0xb7,0xfd,0x93,0x26,0x36,0x3f,0xf7,0xcc,0x34,0xa5,0xe5,0xf1,0x71,0xd8,0x31,0x15,
  0x04,0xc7,0x23,0xc3,0x18,0x96,0x05,0x9a,0x07,0x12,0x80,0xe2,0xeb,0x27,0xb2,0x75,
  0x09,0x83,0x2c,0x1a,0x1b,0x6e,0x5a,0xa0,0x52,0x3b,0xd6,0xb3,0x29,0xe3,0x2f,0x84,
  0x53,0xd1,0x00,0xed,0x20,0xfc,0xb1,0x5b,0x6a,0xcb,0xbe,0x39,0x4a,0x4c,0x58,0xcf,
  0xd0,0xef,0xaa,0xfb,0x43,0x4d,0x33,0x85,0x45,0xf9,0x02,0x7f,0x50,0x3c,0x9f,0xa8,
  0x51,0xa3,0x40,0x8f,0x92,0x9d,0x38,0xf5,0xbc,0xb6,0xda,0x21,0x10,0xff,0xf3,0xd2,
  0xcd,0x0c,0x13,0xec,0x5f,0x97,0x44,0x17,0xc4,0xa7,0x7e,0x3d,0x64,0x5d,0x19,0x73,
  0x60,0x81,0x4f,0xdc,0x22,0x2a,0x90,0x88,0x46,0xee,0xb8,0x14,0xde,0x5e,0x0b,0xdb,
  0xe0,0x32,0x3a,0x0a,0x49,0x06,0x24,0x5c,0xc2,0xd3,0xac,0x62,0x91,0x95,0xe4,0x79,
  0xe7,0xc8,0x37,0x6d,0x8d,0xd5,0x4e,0xa9,0x6c,0x56,0xf4,0xea,0x65,0x7a,0xae,0x08,
  0xba,0x78,0x25,0x2e,0x1c,0xa6,0xb4,0xc6,0xe8,0xdd,0x74,0x1f,0x4b,0xbd,0x8b,0x8a,
  0x70,0x3e,0xb5,0x66,0x48,0x03,0xf6,0x0e,0x61,0x35,0x57,0xb9,0x86,0xc1,0x1d,0x9e,
  0xe1,0xf8,0x98,0x11,0x69,0xd9,0x8e,0x94,0x9b,0x1e,0x87,0xe9,0xce,0x55,0x28,0xdf,
  0x8c,0xa1,0x89,0x0d,0xbf,0xe6,0x42,0x68,0x41,0x99,0x2d,0x0f,0xb0,0x54,0xbb,0x16,
]);
const rcon = [0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80, 0x1b, 0x36];

function expandKey128(key: Uint8Array): Uint8Array {
  if (key.length !== 16) throw new Error("AES-128 key must be 16 bytes");
  const rk = new Uint8Array(176);
  rk.set(key);
  for (let i = 16, r = 0; i < 176; i += 4) {
    let t0 = rk[i - 4], t1 = rk[i - 3], t2 = rk[i - 2], t3 = rk[i - 1];
    if (i % 16 === 0) {
      const tmp = t0;
      t0 = sbox[t1] ^ rcon[r++];
      t1 = sbox[t2];
      t2 = sbox[t3];
      t3 = sbox[tmp];
    }
    rk[i] = rk[i - 16] ^ t0;
    rk[i + 1] = rk[i - 15] ^ t1;
    rk[i + 2] = rk[i - 14] ^ t2;
    rk[i + 3] = rk[i - 13] ^ t3;
  }
  return rk;
}

function xtime(a: number) { return ((a << 1) ^ ((a & 0x80) ? 0x1b : 0)) & 0xff; }

function encryptBlock(block: Uint8Array, offset: number, rk: Uint8Array, out: Uint8Array) {
  const s = new Uint8Array(16);
  for (let i = 0; i < 16; i++) s[i] = block[offset + i] ^ rk[i];
  for (let round = 1; round <= 10; round++) {
    for (let i = 0; i < 16; i++) s[i] = sbox[s[i]];
    // ShiftRows (column-major layout)
    let t = s[1]; s[1] = s[5]; s[5] = s[9]; s[9] = s[13]; s[13] = t;
    t = s[2]; s[2] = s[10]; s[10] = t; t = s[6]; s[6] = s[14]; s[14] = t;
    t = s[15]; s[15] = s[11]; s[11] = s[7]; s[7] = s[3]; s[3] = t;
    if (round < 10) {
      for (let c = 0; c < 16; c += 4) {
        const a0 = s[c], a1 = s[c + 1], a2 = s[c + 2], a3 = s[c + 3];
        const xor = a0 ^ a1 ^ a2 ^ a3;
        s[c] = a0 ^ xor ^ xtime(a0 ^ a1);
        s[c + 1] = a1 ^ xor ^ xtime(a1 ^ a2);
        s[c + 2] = a2 ^ xor ^ xtime(a2 ^ a3);
        s[c + 3] = a3 ^ xor ^ xtime(a3 ^ a0);
      }
    }
    const base = round * 16;
    for (let i = 0; i < 16; i++) s[i] ^= rk[base + i];
  }
  out.set(s, offset);
}

const eapiRoundKeys = expandKey128(eapiKey);

export function aes128EcbEncryptRaw(key: Uint8Array, data: Uint8Array): Uint8Array {
  const rk = key === eapiKey ? eapiRoundKeys : expandKey128(key);
  const pad = 16 - (data.length % 16);
  const padded = new Uint8Array(data.length + pad);
  padded.set(data);
  padded.fill(pad, data.length);
  const out = new Uint8Array(padded.length);
  for (let offset = 0; offset < padded.length; offset += 16) encryptBlock(padded, offset, rk, out);
  return out;
}

export function hexUpper(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, "0");
  return out.toUpperCase();
}

export function md5(text: string): string {
  return createHash("md5").update(text).digest("hex");
}

export function encodeEapi(path: string, payload: Record<string, unknown>): string {
  const json = JSON.stringify(payload);
  const digest = md5(`nobody${path}use${json}md5forencrypt`);
  const plain = `${path}-36cd479b6b5-${json}-36cd479b6b5-${digest}`;
  return hexUpper(aes128EcbEncryptRaw(eapiKey, new TextEncoder().encode(plain)));
}

export function parseCookies(text = ""): Record<string, string> {
  const values: Record<string, string> = {};
  for (const part of text.split(";")) {
    const pos = part.indexOf("=");
    if (pos <= 0) continue;
    const key = part.slice(0, pos).trim();
    const raw = part.slice(pos + 1).trim();
    if (!key) continue;
    try { values[key] = decodeURIComponent(raw); }
    catch { values[key] = raw; }
  }
  return values;
}

export function formatCookies(values: Record<string, string>): string {
  return Object.entries(values)
    .filter(([, v]) => v !== undefined && v !== "")
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join("; ");
}

export function extractSetCookies(headers: Headers): Record<string, string> {
  const withMulti = headers as Headers & { getSetCookie?: () => string[] };
  const rows = typeof withMulti.getSetCookie === "function"
    ? withMulti.getSetCookie()
    : (headers.get("set-cookie") ?? "").split(/,\s*(?=[A-Za-z0-9_-]+=)/);
  const out: Record<string, string> = {};
  for (const row of rows) {
    if (!row) continue;
    const pair = row.split(";", 1)[0];
    Object.assign(out, parseCookies(pair));
  }
  return out;
}

export function row(value: unknown): Row {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Row : {};
}

export function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function text(value: unknown, limit = 500): string {
  return typeof value === "string"
    ? value.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]+/g, " ").trim().slice(0, limit)
    : "";
}

export function positive(value: unknown): number | undefined {
  const n = typeof value === "string" && /^[1-9]\d*$/.test(value) ? Number(value) : value;
  return typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

export class EapiError extends SourceError {
  readonly code: number;
  readonly transient: boolean;
  constructor(reason: ConstructorParameters<typeof SourceError>[0], code = 0, transient = false) {
    super(reason);
    this.code = code;
    this.transient = transient;
  }
}

async function readBoundedJSON(response: Response, signal: AbortSignal): Promise<Row> {
  const size = response.headers.get("content-length");
  if (size !== null && (!/^\d+$/.test(size) || Number(size) > maxResponseBytes)) {
    throw new EapiError("limit");
  }
  if (!response.body) {
    const raw = await response.text();
    if (raw.length > maxResponseBytes) throw new EapiError("limit");
    return row(JSON.parse(raw));
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let used = 0;
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    for (;;) {
      const part = await reader.read();
      if (signal.aborted) throw new DOMException("已取消", "AbortError");
      if (part.done) break;
      used += part.value.length;
      if (used > maxResponseBytes) throw new EapiError("limit");
      chunks.push(part.value);
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
  const bytes = new Uint8Array(used);
  let at = 0;
  for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.length; }
  return row(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
}

export type EapiCallOptions = {
  signal?: AbortSignal;
  cookies?: Record<string, string>;
  allowCodes?: readonly number[];
  onCookies?: (cookies: Record<string, string>) => void;
  onExpired?: () => void;
};

export class EapiClient {
  private readonly deviceId: string;
  private readonly pending = new Set<AbortController>();

  constructor(private readonly transport: Fetcher = fetch, private readonly online: () => boolean = () => true) {
    this.deviceId = hexUpper(randomBytes(26));
  }

  cancelAll() {
    for (const controller of [...this.pending]) controller.abort();
    this.pending.clear();
  }

  async post(path: string, data: Record<string, unknown> = {}, options: EapiCallOptions = {}): Promise<Row> {
    if (!this.online()) throw new EapiError("offline");
    if (!path.startsWith("/api/")) throw new EapiError("format");
    if (options.signal?.aborted) throw new DOMException("已取消", "AbortError");

    const cookies = options.cookies ?? {};
    const header: Record<string, string> = {
      os: "pc",
      osver: "Microsoft-Windows-10-Professional-build-19045-64bit",
      appver: "3.1.17.204416",
      versioncode: "140",
      mobilename: "",
      deviceId: this.deviceId,
      channel: "netease",
      buildver: String(Math.floor(Date.now() / 1000)),
      resolution: "1920x1080",
      __csrf: cookies.__csrf ?? "",
      requestId: `${Date.now()}_${String(Math.floor(Math.random() * 10_000)).padStart(4, "0")}`,
    };
    for (const k of ["MUSIC_U", "MUSIC_A", "NMTID"]) {
      if (cookies[k]) header[k] = cookies[k];
    }

    const params = encodeEapi(path, { ...data, csrf_token: cookies.__csrf ?? "", e_r: false, header });
    const controller = new AbortController();
    this.pending.add(controller);
    const onAbort = () => controller.abort();
    options.signal?.addEventListener("abort", onAbort, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, requestTimeoutMs);

    try {
      const response = await this.transport(apiOrigin + "/eapi/" + path.slice(5), {
        method: "POST",
        redirect: "error",
        credentials: "omit",
        cache: "no-store",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "user-agent": userAgent,
          referer: siteOrigin + "/",
          cookie: formatCookies({ ...cookies, ...header }),
        },
        body: "params=" + params,
        signal: controller.signal,
      });

      if (!response.ok) {
        const retryable = response.status === 429 || response.status >= 500;
        if (response.status === 401 || response.status === 403) throw new EapiError("denied", response.status);
        if (response.status === 404) throw new EapiError("unavailable", response.status);
        if (response.status === 429) throw new EapiError("limit", response.status, true);
        throw new EapiError("network", response.status, retryable);
      }

      let body: Row;
      try { body = await readBoundedJSON(response, controller.signal); }
      catch (err) {
        if (err instanceof EapiError) throw err;
        if (controller.signal.aborted) throw err;
        throw new EapiError("format");
      }

      const code = typeof body.code === "number" ? body.code : 200;
      if (code === 301 || code === 302 || code === 401) {
        options.onExpired?.();
        throw new EapiError("signIn", code);
      }
      if (code !== 200 && !(options.allowCodes?.includes(code))) {
        if (code === -460 || code === 429 || code === 503) throw new EapiError("limit", code, true);
        if (code === 404) throw new EapiError("unavailable", code);
        if (code === -462 || code === 403) throw new EapiError("denied", code);
        throw new EapiError("unavailable", code);
      }

      const received = extractSetCookies(response.headers);
      if (Object.keys(received).length) options.onCookies?.(received);
      return body;
    } catch (error) {
      if (error instanceof EapiError) throw error;
      if (timedOut) throw new EapiError("network", 0, true);
      if (options.signal?.aborted || controller.signal.aborted) {
        throw new DOMException("已取消", "AbortError");
      }
      throw new EapiError("network", 0, true);
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      this.pending.delete(controller);
    }
  }
}

export async function withTransientRetry<T>(
  run: (attempt: number) => Promise<T>,
  signal?: AbortSignal,
  attempts = 3,
  delayMs = 250,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run(attempt);
    } catch (error) {
      if (signal?.aborted || !(error instanceof EapiError) || !error.transient || attempt >= attempts) throw error;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          signal?.removeEventListener("abort", cancel);
          resolve();
        }, attempt * delayMs);
        const cancel = () => {
          clearTimeout(timer);
          reject(new DOMException("已取消", "AbortError"));
        };
        signal?.addEventListener("abort", cancel, { once: true });
      });
    }
  }
}
