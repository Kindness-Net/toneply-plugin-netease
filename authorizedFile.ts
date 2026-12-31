import { lstat, readFile } from "fs/promises";
import { platform } from "nsh";

type Metadata = {
  readonly size: number;
  readonly mtimeMs: number;
  readonly birthtimeMs: number;
  isFile(): boolean;
  isSymbolicLink(): boolean;
};
type Files = {
  windows: boolean;
  lstat(path: string): Promise<Metadata>;
  readFile(path: string): Promise<Uint8Array>;
};
const pickerFiles: Files = { windows: platform.os === "windows", lstat, readFile };
const maxProfile = 64 * 1024;
const invalid = (code = "ERR_ACCESS_DENIED") => Object.assign(new Error("无法读取授权文件。"), { code });

function selected(path: string, windows: boolean) {
  if (!/\.json$/i.test(path) || /[\0-\x1f\x7f]/.test(path)) return false;
  if (!windows) return path.startsWith("/") && path.slice(1).split("/").every(p => p && p !== "." && p !== "..");
  // Reject UNC, device paths, alternate data streams and ambiguous Win32 names.
  if (!/^[a-z]:[\\/]/i.test(path)) return false;
  return path.slice(3).split(/[\\/]/).every(part => {
    if (!part || /[. ]$|[<>:"|?*]/.test(part)) return false;
    const stem = part.split(".")[0].trimEnd();
    return !/^(con|conin\$|conout\$|prn|aux|nul|(?:com|lpt)[0-9¹²³])$/i.test(stem);
  });
}

// Production calls this only with the exact path returned by openFile.
// NSH enforces its per-VM file grant. No directory walk or extra read root.
export async function readProfile(path: string, files: Files = pickerFiles): Promise<Uint8Array> {
  if (!selected(path, files.windows)) throw invalid();
  const inspect = async () => {
    const meta = await files.lstat(path).catch(() => { throw invalid(); });
    if (!meta.isFile() || meta.isSymbolicLink()) throw invalid();
    if (!Number.isSafeInteger(meta.size) || meta.size <= 0 || meta.size > maxProfile)
      throw invalid("ERR_PROFILE_FORMAT");
    return meta;
  };
  const before = await inspect();
  const bytes = await files.readFile(path).catch(() => { throw invalid(); });
  try {
    const after = await inspect();
    if (before.size !== bytes.byteLength || after.size !== before.size ||
        before.mtimeMs !== after.mtimeMs || before.birthtimeMs !== after.birthtimeMs)
      throw invalid();
    return bytes;
  } catch (error) {
    bytes.fill(0);
    throw error;
  }
}
