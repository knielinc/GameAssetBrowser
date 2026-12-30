import { describe, expect, it } from "vitest";
import { hasFrame, videoThumbCache, videoThumbKey, type VideoThumb } from "./videoThumb";

const t = (n: number): VideoThumb => ({ url: `data:${n}`, seconds: n, width: 1, height: 1 });

describe("videoThumbCache", () => {
  it("falls back on a transparent readback but accepts a black frame", () => {
    const pixels = new Uint8ClampedArray(8);
    expect(hasFrame(pixels)).toBe(false);
    pixels[7] = 255;
    expect(hasFrame(pixels)).toBe(true);
  });

  it("keys on path, size and mtime so a re-encoded clip misses", () => {
    const f = { path: "C:\\a.mp4", revision: "10-5" };
    expect(videoThumbKey(f)).not.toBe(videoThumbKey({ ...f, revision: "10-6" }));
    expect(videoThumbKey(f)).not.toBe(videoThumbKey({ ...f, revision: "11-5" }));
  });

  it("is bounded, evicting the least recently used entry first", () => {
    for (let i = 0; i < 600; i++) videoThumbCache.set(`k${i}`, t(i));
    expect(videoThumbCache.size).toBe(600);
    // Touch the oldest so it becomes the newest…
    expect(videoThumbCache.get("k0")?.seconds).toBe(0);
    // …then overflow by one: k1 is now the oldest and is the one dropped.
    videoThumbCache.set("k600", t(600));
    expect(videoThumbCache.size).toBe(600);
    expect(videoThumbCache.has("k0")).toBe(true);
    expect(videoThumbCache.has("k1")).toBe(false);
    expect(videoThumbCache.has("k600")).toBe(true);
  });

  it("re-setting an existing key replaces it without growing", () => {
    const before = videoThumbCache.size;
    videoThumbCache.set("k600", t(-1));
    expect(videoThumbCache.size).toBe(before);
    expect(videoThumbCache.get("k600")?.seconds).toBe(-1);
  });
});
