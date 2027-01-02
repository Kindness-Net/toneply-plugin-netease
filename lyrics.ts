import { LyricDocument } from "./host/lyrics";
import { row, type Row } from "./eapi";

export function parseNetEaseLyrics(data: Row): LyricDocument | undefined {
  if (data.nolyric || data.noLyric || data.pureMusic || data.uncollected) return;
  const yrc = row(data.yrc).lyric;
  const lrc = row(data.lrc).lyric;
  const ytlyric = row(data.ytlyric).lyric ?? row(data.ytlrc).lyric;
  const tlyric = row(data.tlyric).lyric;

  if (typeof yrc === "string" && yrc.trim()) {
    const translation = typeof ytlyric === "string" && ytlyric.trim()
      ? ytlyric
      : typeof tlyric === "string" && tlyric.trim() ? tlyric : undefined;
    const doc = new LyricDocument(yrc, translation);
    if (doc.lines.length) return doc;
  }

  if (typeof lrc === "string" && lrc.trim()) {
    const translation = typeof tlyric === "string" && tlyric.trim() ? tlyric : undefined;
    const doc = new LyricDocument(lrc, translation);
    if (doc.lines.length) return doc;
  }
}
