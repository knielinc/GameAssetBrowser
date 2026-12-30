import { videoUrl } from "./video";

/**
 * Poster frames for the video grid, grabbed in the webview from a detached
 * `<video>` element and cached by path+revision — the docThumb discipline.
 * Nothing is decoded in Rust: the webview's media stack already has every codec
 * the preview will play, so the frame it can show is by definition the frame
 * the thumbnail should show.
 *
 * Each grab also learns the clip's duration and pixel size for free (the
 * element's `loadedmetadata`), which the cell forwards to the library store so
 * the Length column, the duration facet and the resolution readout fill in as
 * cells come into view — videos have no Rust-side probe.
 *
 * Grabs are concurrency-limited: each one holds a media pipeline (demuxer +
 * hardware decoder session) open for a few hundred ms, and WebView2 caps how
 * many of those a page may have at once; past the cap, elements stall in
 * `readyState 0` and never fire anything. Three is well inside it.
 */

export interface VideoThumb {
  /** Data URL of the poster frame, or null when the format could not be
   *  decoded (the cell then shows an icon, and the metadata may still be
   *  valid). */
  url: string | null;
  seconds: number;
  width: number;
  height: number;
}

/**
 * Bounded LRU. A poster is a ~5-10 KB data URL, so the cap is about memory
 * discipline on a library of thousands of clips, not about any one entry: the
 * Map's insertion order is the recency order (a hit re-inserts), and the oldest
 * entry is dropped whole past the cap. A dropped clip simply re-grabs when it
 * scrolls back — its duration/size already live in the library store.
 */
const CAP = 600;
const store = new Map<string, VideoThumb>();
export const videoThumbCache = {
  get(key: string): VideoThumb | undefined {
    const hit = store.get(key);
    if (hit !== undefined) {
      store.delete(key);
      store.set(key, hit);
    }
    return hit;
  },
  has: (key: string): boolean => store.has(key),
  set(key: string, value: VideoThumb): void {
    store.delete(key);
    store.set(key, value);
    while (store.size > CAP) {
      const oldest = store.keys().next().value;
      if (oldest === undefined) break;
      store.delete(oldest);
    }
  },
  get size(): number {
    return store.size;
  },
};
const cache = videoThumbCache;

export { assetKey as videoThumbKey } from "../../thumbKey";

const MAX = 3;
let active = 0;
const waiters: Array<() => void> = [];
async function withSlot<T>(fn: () => Promise<T>): Promise<T> {
  while (active >= MAX) await new Promise<void>((r) => waiters.push(r));
  active++;
  try {
    return await fn();
  } finally {
    active--;
    waiters.shift()?.();
  }
}

/** Thumbnail width in px; the grid cell is at most 220px wide. */
const TARGET = 320;
/** Give up on a clip the media stack never gets going on (unsupported codec
 *  inside a supported container, a truncated file, a network drive asleep). */
const TIMEOUT_MS = 12_000;
/** Seek a little way in — frame 0 of a trailer or capture is routinely black. */
const SEEK_FRACTION = 0.1;
const SEEK_MAX_SECONDS = 3;

// WebKit can accept drawImage from a detached video but leave the canvas
// completely transparent. Send that case through the existing poster fallback.
// A real black frame has nonzero alpha and is a valid poster.
export function hasFrame(pixels: Uint8ClampedArray): boolean {
  for (let i = 3; i < pixels.length; i += 4) {
    if (pixels[i] !== 0) return true;
  }
  return false;
}

function grab(path: string, revision: string): Promise<VideoThumb> {
  return new Promise<VideoThumb>((resolve) => {
    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.preload = "auto";
    // crossOrigin is required for the canvas readback: the page origin differs
    // from video.localhost, and a tainted canvas throws on toDataURL.
    video.crossOrigin = "anonymous";
    let done = false;
    let meta: Pick<VideoThumb, "seconds" | "width" | "height"> = { seconds: 0, width: 0, height: 0 };

    const finish = (url: string | null): void => {
      if (done) return;
      done = true;
      window.clearTimeout(timer);
      // Release the pipeline promptly — without this the element lingers until GC
      // and the next grabs queue behind a decoder session nobody is using.
      video.removeAttribute("src");
      video.load();
      resolve({ url, ...meta });
    };
    const timer = window.setTimeout(() => finish(null), TIMEOUT_MS);

    video.addEventListener("loadedmetadata", () => {
      meta = {
        seconds: Number.isFinite(video.duration) ? video.duration : 0,
        width: video.videoWidth,
        height: video.videoHeight,
      };
      // Audio-only container (an .mp4 that is really a podcast): no frame to grab.
      if (video.videoWidth === 0) {
        finish(null);
        return;
      }
      const d = Number.isFinite(video.duration) ? video.duration : 0;
      const t = Math.min(SEEK_MAX_SECONDS, d * SEEK_FRACTION);
      // A seek to 0 fires no `seeked` on some stacks; let `loadeddata` handle it.
      if (t > 0.05) video.currentTime = t;
    });
    const draw = (): void => {
      if (done || video.readyState < 2 || video.videoWidth === 0) return;
      try {
        const scale = Math.min(1, TARGET / video.videoWidth);
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
        canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
        const ctx = canvas.getContext("2d");
        if (ctx === null) {
          finish(null);
          return;
        }
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
        finish(hasFrame(pixels) ? canvas.toDataURL("image/webp", 0.82) : null);
      } catch (e) {
        console.warn("[video] poster grab failed", path, e);
        finish(null);
      }
    };
    video.addEventListener("seeked", draw);
    // Fallback when no seek was issued (very short clip) or the stack delivers
    // the first frame before the seek lands.
    video.addEventListener("loadeddata", () => {
      if (video.seeking) return;
      // If a seek is pending `seeked` will draw; otherwise draw what we have.
      window.setTimeout(() => {
        if (!done && !video.seeking) draw();
      }, 50);
    });
    video.addEventListener("error", () => finish(null));
    video.src = videoUrl(path, revision);
  });
}

/** Poster + metadata for one clip; cached by `key` (videoThumbKey(file)). */
export async function renderVideoThumb(
  key: string,
  path: string,
  revision: string,
): Promise<VideoThumb> {
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  return withSlot(async () => {
    const again = cache.get(key);
    if (again !== undefined) return again;
    let t = await grab(path, revision);
    // The webview could not produce a frame (HEVC, ProRes, most AVI codecs).
    // If the user has ffmpeg installed, borrow it for the poster — playback
    // stays unsupported, but the grid stops being a wall of icons.
    if (t.url === null && ffmpegUsable) {
      const url = await ffmpegPoster(path, t.seconds > 0 ? Math.min(1, t.seconds * SEEK_FRACTION) : 0);
      if (url !== null) t = { ...t, url };
    }
    cache.set(key, t);
    return t;
  });
}

/** Flipped off the first time ffmpeg turns out not to be installed, so a
 *  folder of undecodable clips costs one failed spawn, not one per cell. */
let ffmpegUsable = true;

async function ffmpegPoster(path: string, seconds: number): Promise<string | null> {
  try {
    const { videoPosterFfmpeg } = await import("../../ipc/commands");
    const png = await videoPosterFfmpeg(path, seconds);
    const blob = new Blob([png], { type: "image/png" });
    return await new Promise<string | null>((resolve) => {
      const r = new FileReader();
      r.onload = () => resolve(typeof r.result === "string" ? r.result : null);
      r.onerror = () => resolve(null);
      r.readAsDataURL(blob);
    });
  } catch (e) {
    if (String(e).includes("not available")) ffmpegUsable = false;
    return null;
  }
}
