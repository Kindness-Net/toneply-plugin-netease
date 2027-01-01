// node scripts/access-smoke.mjs
// The test host runs the NSH WebCrypto and picker grants, with no GUI or network grants.
// Signing profiles are disposable, outside the test app, never CLI arguments.
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const run = mkdtempSync(join(realpathSync(tmpdir()), "toneply-netease-access-"));
const app = join(run, "app");
const requested = process.env.NSH || "nsh";
const nsh = /[\\/]/.test(requested) ? resolve(requested) : requested;
function write(path, content) {
  writeFileSync(path, content, { flag: "wx", mode: 0o600 });
}
function profile(appId, privateKey) {
  return JSON.stringify({
    appId, privateKey,
    device: {
      channel: "fixture", deviceId: "device-" + appId, deviceType: "unit",
      appVer: "1.0.0", os: "test", osVer: "1.0", brand: "离线测试 + &",
      model: "test", clientIp: "192.0.2.1", netStatus: "offline",
    },
  });
}
function makeKey(index, file, modulusLength = 2048) {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength });
  if (publicKey.asymmetricKeyDetails?.modulusLength !== modulusLength)
    throw new Error("Unexpected fixture key size.");
  const key = privateKey.export(index === 0
    ? { type: "pkcs8", format: "der" }
    : { type: "pkcs1", format: "pem" });
  try {
    write(file, profile("test-" + index, Buffer.isBuffer(key) ? key.toString("base64") : key));
  } finally {
    if (Buffer.isBuffer(key)) key.fill(0);
  }
  return publicKey.export({ format: "der", type: "spki" }).toString("base64");
}

function invoke(...args) {
  const child = spawnSync(nsh, ["--offline", ...args], {
    cwd: app, timeout: 90000, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", windowsHide: true,
  });
  if (child.status === 0) {
    if (args[0] === "check") return;
    // Require a passing test record from NSH.
    let report;
    try { report = JSON.parse(child.stdout); } catch { /* no usable evidence */ }
    const test = report?.files?.[0]?.tests?.[0];
    if (report?.ok === true && report.summary?.total === 1 && report.summary.passed === 1 &&
        test?.name === "native access" && test.status === "passed" && test.attempts === 1) return;
    throw new Error("Offline access smoke failed (no passing test record).");
  }
  // Never forward logs, paths, exception text, keys, tokens or form bodies.
  const diagnostic = (child.stdout || "") + (child.stderr || "");
  const stage = diagnostic.match(/ACCESS_(FORMAT|KEY|LIMIT|FIRST|DONE)\b/)?.[1];
  const detail = child.error?.code === "ENOENT" ? "missing nsh" : stage || args[0];
  throw new Error("Offline access smoke failed (" + detail + "). Check the local NSH toolchain and cached crates.");
}

function probe() {
  for (const dir of ["assets", "host", "tests"]) mkdirSync(join(app, dir), { recursive: true });
  const sources = [
    "tsconfig.json", "tests/AccessProbe.tsx",
    ...["netease", "neteaseApi", "neteaseAccess", "neteaseSigner", "qr", "authorizedFile", "catalog", "suggestions",
      "quality", "timedText", "matching", "library"]
      .map(name => name + ".ts"),
    "host/audioSource.ts", "host/lyrics.ts", "host/media.ts", "host/source.ts",
  ];
  for (const path of sources) cpSync(join(root, path), join(app, path));
  write(join(app, "nsh.json"), JSON.stringify({
    name: "Toneply Access Probe", id: "io.github.kiritoxdone.toneply.accessprobe", version: "0.1.0",
    capabilities: {},
  }));

  const paths = ["schema", "invalid", "oversized-key", "first", "second"].map(name => join(run, name + ".json"));
  write(paths[0], '{"appId":"fixture-private"}');
  write(paths[1], profile("bad", "fixture-private"));
  makeKey(2, paths[2], 4104);
  const keys = [makeKey(0, paths[3], 4096), makeKey(1, paths[4])];
  write(join(app, "App.tsx"), `
    import { mount } from "nsh";
    import { AccessProbe } from "./tests/AccessProbe";
    mount(() => <AccessProbe keys={${JSON.stringify(keys)}} />);
  `);
  // Only set the desktop idiom in the headless VM. Never pass --target.
  write(join(app, "access.test.ts"), `
    import { open, test } from "nsh/test";
    test("native access", async () => {
      const app = await open("./App.tsx", { platform: "${process.platform === "win32" ? "windows" : "macos"}", network: {} });
      const urls = ${JSON.stringify(paths.map(path => pathToFileURL(path).href))};
      for (const [i, step] of ["format", "key", "limit", "first", "done"].entries()) {
        await app.dropFiles("id:access", [urls[i]]);
        await app.waitUntil(() => app.texts().some(t => t === step || t === "failed"), { timeout: 8000 });
        if (!app.texts().includes(step)) throw new Error("ACCESS_" + step.toUpperCase());
      }
      if (app.requests().length || app.openedUrls().length) throw new Error("Unexpected network or browser activity");
    }, 30000);
  `);
  invoke("check");
  invoke("test", "access.test.ts", "--reporter", "json");
}

const clean = () => rmSync(run, { recursive: true, force: true, maxRetries: 3 });
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.once(sig, () => { clean(); process.exit(1); });
try {
  probe();
} catch (error) {
  console.error(error instanceof Error && error.message.startsWith("Offline access smoke failed")
    ? error.message : "Offline access smoke failed during fixture setup.");
  process.exitCode = 1;
} finally {
  clean();
}
if (!process.exitCode) console.log("PASS native access: grants, 11 verified signatures, QR, cloud actions, playback metadata, account switch and revocation");
