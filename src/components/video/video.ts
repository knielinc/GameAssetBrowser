import { schemeBase } from "../../platform";

/** `\` → `/`, drop the leading slash, keep `/` and `:` literal so the Rust
 *  handler still sees a multi-segment path. Same shape as docUrl / model://. */
function schemePath(path: string): string {
  return encodeURI(path.replace(/\\/g, "/").replace(/^\//, ""));
}

/** URL for a video file over the `video://` scheme (Range-capable, so the
 *  <video> element can seek without downloading the whole file). The `?v=`
 *  stamp is the file's mtime: the response is served immutable-cacheable by
 *  the webview's media cache, and a re-encoded file must get a new URL. */
export function videoUrl(path: string, modified?: number): string {
  const base = `${schemeBase("video")}/${schemePath(path)}`;
  return modified === undefined ? base : `${base}?v=${modified}`;
}

/** mm:ss / h:mm:ss, matching the player's TimeDisplay but dependency-free so
 *  the video chunk never imports the audio player. */
export function formatClock(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "–";
  const s = Math.floor(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const mm = h > 0 ? String(m).padStart(2, "0") : String(m);
  return `${h > 0 ? `${h}:` : ""}${mm}:${String(sec).padStart(2, "0")}`;
}
