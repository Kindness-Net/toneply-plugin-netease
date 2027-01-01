import { LyricDocument } from "./host/lyrics";

type Row = Record<string, unknown>;
const row = (value: unknown): Row =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Row : {};
const time = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= 86_400_000;

// Both the line and the tokens carry absolute timestamps in milliseconds.
// Translate the platform's structured timing to the player's bounded YRC parser.
function words(lines: unknown): string {
  if (!Array.isArray(lines) || lines.length > 2000) return "";
  const out: string[] = [];
  let previous = -1;
  for (const raw of lines) {
    const { start, duration, words } = row(raw);
    if (!time(start) || start <= previous || !time(duration) || !duration || start + duration > 86_400_000 ||
        !Array.isArray(words) || !words.length || words.length > 450) return "";
    let end = start, length = 0, text = "";
    for (const value of words) {
      const token = row(value), at = token.suspend, width = token.duration, body = token.words;
      if (!time(at) || at < end || !time(width) || !width || at + width > start + duration ||
          typeof body !== "string" || !body || /[\p{Cc}\p{Cs}\u202a-\u202e\u2066-\u2069]|\(\d+,\d+,\d+\)/u.test(body)) return "";
      length += body.length;
      if (length > 450) return "";
      text += "(" + at + "," + width + ",0)" + body;
      end = at + width;
    }
    out.push("[" + start + "," + duration + "]" + text);
    previous = start;
  }
  return out.join("\n");
}

export function timedText(data: Row) {
  if (data.noLyric || data.pureMusic || data.uncollected) return;
  const precise = words(data.lyrics);
  const original = precise || data.lrc;
  const translation = precise ? data.ytlrcs : data.tlyric;
  if (typeof original !== "string" || !original) return;
  const doc = new LyricDocument(original, typeof translation === "string" ? translation : undefined);
  return doc.lines.length ? doc : undefined;
}
