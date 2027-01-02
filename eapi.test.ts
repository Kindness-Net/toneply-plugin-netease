import { expect, test } from "nsh/test";
import {
  aes128EcbEncryptRaw, EapiClient, EapiError, encodeEapi, extractSetCookies,
  formatCookies, hexUpper, parseCookies, withTransientRetry,
} from "./eapi";

test("AES-128-ECB matches the NIST FIPS-197 Appendix B test vector", () => {
  const key = new Uint8Array([
    0x2b, 0x7e, 0x15, 0x16, 0x28, 0xae, 0xd2, 0xa6,
    0xab, 0xf7, 0x15, 0x88, 0x09, 0xcf, 0x4f, 0x3c,
  ]);
  const plain = new Uint8Array([
    0x32, 0x43, 0xf6, 0xa8, 0x88, 0x5a, 0x30, 0x8d,
    0x31, 0x31, 0x98, 0xa2, 0xe0, 0x37, 0x07, 0x34,
  ]);
  const encrypted = aes128EcbEncryptRaw(key, plain);
  // First 16 bytes are the FIPS-197 ciphertext; second 16 bytes are PKCS7 0x10 padding block.
  expect(encrypted.length).toBe(32);
  expect(hexUpper(encrypted.subarray(0, 16))).toBe("3925841D02DC09FBDC118597196A0B32");
});

test("encodeEapi produces uppercase hex ciphertext with multiple of 32 hex chars", () => {
  const params = encodeEapi("/api/login/qrcode/unikey", { type: 3, e_r: false });
  expect(params).toMatch(/^[0-9A-F]+$/);
  expect(params.length % 32).toBe(0);
});

test("cookie helpers parse, format and extract Set-Cookie headers", () => {
  const parsed = parseCookies("MUSIC_U=abc%2B1; __csrf=xyz; ignored");
  expect(parsed).toEqual({ MUSIC_U: "abc+1", __csrf: "xyz" });
  expect(formatCookies(parsed)).toBe("MUSIC_U=abc%2B1; __csrf=xyz");
  const headers = new Headers();
  headers.append("set-cookie", "MUSIC_U=tok123; Path=/; HttpOnly");
  headers.append("set-cookie", "__csrf=csrf456; Path=/");
  expect(extractSetCookies(headers)).toEqual({ MUSIC_U: "tok123", __csrf: "csrf456" });
});

test("EapiClient sends POST form params, updates cookies, handles expiry and transient -460", async () => {
  const requests: Array<{ url: string; method?: string; body?: string; cookie?: string }> = [];
  let reply: () => Response = () => new Response(JSON.stringify({ code: 200, ok: true }), {
    status: 200,
    headers: { "content-type": "application/json", "set-cookie": "MUSIC_U=newtok; Path=/" },
  });
  let online = true;
  const client = new EapiClient(async (url, init) => {
    const h = new Headers(init.headers);
    requests.push({ url, method: init.method, body: String(init.body ?? ""), cookie: h.get("cookie") ?? "" });
    return reply();
  }, () => online);

  const jar: Record<string, string> = {};
  const res = await client.post("/api/test/ping", { a: 1 }, {
    cookies: jar,
    onCookies: incoming => Object.assign(jar, incoming),
  });
  expect(res).toEqual({ code: 200, ok: true });
  expect(requests[0].url).toBe("https://interface.music.163.com/eapi/test/ping");
  expect(requests[0].method).toBe("POST");
  expect(requests[0].body).toMatch(/^params=[0-9A-F]+$/);
  expect(jar.MUSIC_U).toBe("newtok");

  let expired = 0;
  reply = () => Response.json({ code: 301 });
  await expect(client.post("/api/test/auth", {}, {
    cookies: jar,
    onExpired: () => { expired++; },
  })).rejects.toMatchObject({ reason: "signIn" });
  expect(expired).toBe(1);

  let attempts = 0;
  reply = () => {
    attempts++;
    return attempts < 3 ? Response.json({ code: -460 }) : Response.json({ code: 200, value: "ok" });
  };
  const retried = await withTransientRetry(() => client.post("/api/test/retry"), undefined, 3, 1);
  expect(retried).toEqual({ code: 200, value: "ok" });
  expect(attempts).toBe(3);

  online = false;
  await expect(client.post("/api/test/offline")).rejects.toMatchObject({ reason: "offline" });
});
