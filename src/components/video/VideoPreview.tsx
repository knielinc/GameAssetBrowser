import { useEffect, useRef, useState, type ReactElement } from "react";
import { Film } from "lucide-react";
import { videoUrl } from "./video";

export interface VideoPreviewProps {
  path: string;
  /** File mtime, stamped into the URL so a re-encoded clip is not served from
   *  the media cache. */
  modified: number;
  /** Start playing on mount (the fullscreen overlay); the drawer stays paused
   *  so selecting through a folder doesn't start a dozen clips. */
  autoPlay?: boolean;
  /** Loop when the clip ends — the inspector's default: a 3 s VFX reference
   *  wants to cycle while you look at it. */
  loop?: boolean;
  /** Report `(seconds, width, height)` once known, so the host can show them. */
  onMeta?: (seconds: number, width: number, height: number) => void;
}

/**
 * The webview's own `<video>` with native controls, over `video://`. Native
 * controls on purpose: WebView2/WKWebView ship a complete, accessible transport
 * (scrub, volume, PiP, fullscreen) and re-implementing it buys nothing a
 * reference clip needs. Audio is muted while the shared audio player is
 * playing would be nice-to-have; here the two are simply independent — video
 * is never routed through the Rust engine.
 */
export default function VideoPreview({
  path,
  modified,
  autoPlay = false,
  loop = true,
  onMeta,
}: VideoPreviewProps): ReactElement {
  const ref = useRef<HTMLVideoElement | null>(null);
  const [failed, setFailed] = useState(false);

  // A new path resets the error state; the `key={path}` hosts use already
  // remount, but the drawer may be reused across selections.
  useEffect(() => {
    setFailed(false);
  }, [path]);

  // The source is attached HERE, not as a JSX `src` prop, so that attach and
  // release are one symmetric effect. The release (pause + drop src + load())
  // is what frees the decoder session promptly and stops audio the instant the
  // overlay closes — but as a bare cleanup beside a JSX `src` it also ran on
  // StrictMode's dev double-mount, stripping the attribute React then never
  // re-applied (same element, unchanged prop), which left the player blank.
  useEffect(() => {
    const v = ref.current;
    if (v === null) return;
    v.src = videoUrl(path, modified);
    return () => {
      v.pause();
      v.removeAttribute("src");
      v.load();
    };
  }, [path, modified]);

  if (failed) {
    return (
      <div className="flex h-full w-full flex-col items-center justify-center gap-2 text-dim">
        <Film size={28} className="text-kind-video opacity-40" />
        <p className="text-[11px]">This clip can’t be decoded by the built-in player.</p>
        <p className="text-[10px] text-faint">
          The container is known but the codec inside isn’t — try “Open with…” from the context menu.
        </p>
      </div>
    );
  }

  return (
    <video
      ref={ref}
      key={path}
      controls
      playsInline
      autoPlay={autoPlay}
      loop={loop}
      preload="metadata"
      className="h-full w-full bg-stage object-contain outline-none"
      onLoadedMetadata={(e) => {
        const v = e.currentTarget;
        onMeta?.(Number.isFinite(v.duration) ? v.duration : 0, v.videoWidth, v.videoHeight);
      }}
      onError={() => setFailed(true)}
    />
  );
}
