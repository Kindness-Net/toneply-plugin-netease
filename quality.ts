import type { StreamInfo } from "./host/audioSource";

// The selector expresses a preference. Only the provider's reply can describe
// the actual stream. An unavailable tier never triggers a second request.
const levels = [
  { id: "standard", label: "标准 · 128 kbps", bitrate: 128 },
  { id: "higher", label: "较高 · 192 kbps", bitrate: 192 },
  { id: "exhigh", label: "极高 · 320 kbps", bitrate: 320 },
  { id: "lossless", label: "无损", bitrate: 999, lossless: true },
  { id: "hires", label: "Hi-Res", bitrate: 1999, lossless: true },
  { id: "jyeffect", label: "高清臻音" },
  { id: "jymaster", label: "超清母带" },
  { id: "sky", label: "沉浸环绕声" },
  { id: "vivid", label: "臻音全景声" },
] as const;

export const qualities = levels.map(({ id, label, ...spec }) =>
  ({ id, label, ...("lossless" in spec ? { lossless: true } : {}) }));

export function qualityRequest(key: unknown) {
  const spec = levels.find(value => value.id === key);
  if (spec) return "bitrate" in spec ? { bitrate: spec.bitrate } : { level: spec.id };
}

export function rendition(data: Record<string, unknown>): StreamInfo {
  const info: StreamInfo = {};
  const input = data.level;
  const key = input === "hi-res" ? "hires" : input;
  if (typeof key === "string" && qualityRequest(key)) info.quality = key;
  if (typeof data.br === "number" && Number.isSafeInteger(data.br) && data.br >= 1000 && data.br <= 100_000_000) info.bitrate = data.br;
  if (typeof data.type === "string" && /^(?:mp3|flac|alac|aac|m4a|wav|opus|ogg|eac3|ac4)$/i.test(data.type)) info.format = data.type.toLowerCase();
  return info;
}
