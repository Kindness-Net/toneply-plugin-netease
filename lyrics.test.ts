import { expect, test } from "nsh/test";
import { parseNetEaseLyrics } from "./lyrics";

test("parseNetEaseLyrics prefers YRC word timing with ytlyric translation and falls back to LRC", () => {
  const yrcDoc = parseNetEaseLyrics({
    yrc: { lyric: "[1000,2000](1000,800,0)海(1800,1200,0)风\n[4000,1500](4000,1500,0)吹过" },
    ytlyric: { lyric: "[00:01.00]Sea breeze\n[00:04.00]Blows past" },
    lrc: { lyric: "[00:01.00]海风" },
  });
  expect(yrcDoc?.lines.length).toBe(2);
  expect(yrcDoc?.lines[0].words.map(w => w.text)).toEqual(["海", "风"]);
  expect(yrcDoc?.lines[0].translation).toBe("Sea breeze");

  const lrcDoc = parseNetEaseLyrics({
    lrc: { lyric: "[00:01.00]海风\n[00:04.00]吹过" },
    tlyric: { lyric: "[00:01.00]Sea breeze" },
  });
  expect(lrcDoc?.lines.length).toBe(2);
  expect(lrcDoc?.lines[0].text).toBe("海风");
  expect(lrcDoc?.lines[0].translation).toBe("Sea breeze");

  expect(parseNetEaseLyrics({ nolyric: true, lrc: { lyric: "[00:01.00]ignored" } })).toBeUndefined();
  expect(parseNetEaseLyrics({ pureMusic: true, lrc: { lyric: "[00:01.00]ignored" } })).toBeUndefined();
  expect(parseNetEaseLyrics({})).toBeUndefined();
});
