import { expect, test } from "nsh/test";
import { readProfile } from "./authorizedFile";

function selection(windows = false) {
  let inspected = 0, reads = 0;
  const bytes = new Uint8Array(65536).fill(7);
  const meta = { size: 65536, mtimeMs: 6, birthtimeMs: 5, isFile: () => true, isSymbolicLink: () => false };
  const update = { ...meta };
  const files = {
    windows,
    async lstat() { return ++inspected === 1 ? meta : update; },
    async readFile() { reads++; return bytes; },
  };
  return { files, bytes, meta, update, counts: () => [inspected, reads] };
}

test("the single JSON selection accepts exactly 64 KiB without changing a Unicode filename", async () => {
  for (const [path, windows] of [["/用户/本机 授权.JSON", false], ["C:\\测试\\授权.json", true]] as const) {
    const selected = selection(windows);
    expect((await readProfile(path, selected.files)).length).toBe(65536);
    expect(selected.counts()).toEqual([2, 1]);
  }
});

test("relative paths, device names and unrelated extensions never reach fs", async () => {
  for (const windows of [true, false]) {
    const selected = selection(windows);
    const paths = windows
      ? ["//server/data/a.json", "D:\\dir\\..\\b.json", "C:/aux.JSON", "C:/COM¹.json", "C:/a:copy.json", "C:/a /b.json"]
      : ["//server/f.json", "/x/../f.json", "/bad\0.json", "/a.JSON\n", "/tracks/song.mp3", "/a//b.json"];
    for (const path of [...paths, "f.json", "file:///test.json", "https://test.invalid/auth.json"])
      await expect(readProfile(path, selected.files)).rejects.toMatchObject({ code: "ERR_ACCESS_DENIED" });
    expect(selected.counts()).toEqual([0, 0]);
  }
});

test("links, folders and oversized selections are rejected before reading any bytes", async () => {
  for (const patch of [{ size: 65537 }, { size: 0 }, { isFile: () => false }, { isSymbolicLink: () => true }]) {
    const selected = selection();
    Object.assign(selected.meta, patch);
    const code = "size" in patch ? "ERR_PROFILE_FORMAT" : "ERR_ACCESS_DENIED";
    await expect(readProfile("/test.json", selected.files)).rejects.toMatchObject({ code });
    expect(selected.counts()).toEqual([1, 0]);
  }
});

test("an interrupted or changed selection clears the returned bytes and never leaks the path", async () => {
  for (const patch of [{ size: 10 }, { birthtimeMs: 1 }, { mtimeMs: 8 }, { isSymbolicLink: () => true }]) {
    const selected = selection();
    Object.assign(selected.update, patch);
    await expect(readProfile("/private-test.json", selected.files)).rejects.toMatchObject({ code: "ERR_ACCESS_DENIED" });
    expect(selected.bytes.some(b => b !== 0)).toBe(false);
  }
  const files = { ...selection().files, async readFile() { throw Error("/private-test.json"); } };
  await expect(readProfile("/private-test.json", files)).rejects.toMatchObject({ message: "无法读取授权文件。" });
});
