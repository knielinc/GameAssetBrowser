import { useCallback, useEffect, useRef, useState, type ReactElement } from "react";
import clsx from "clsx";
import { save } from "@tauri-apps/plugin-dialog";
import { Camera, ChevronLeft, ChevronRight, Copy, Film, Repeat } from "lucide-react";
import { copyRgbaToClipboard, saveBytes } from "../../ipc/commands";
import { pausePlayback, usePlayerStore } from "../../stores/playerStore";
import { videoUrl } from "./video";

export interface VideoPreviewProps {
  path: string;
  /** File revision, stamped into the URL so a re-encoded clip is not served from
   *  the media cache. */
  revision: string;
  /** Start playing on mount (the fullscreen overlay); the drawer stays paused
   *  so selecting through a folder doesn't start a dozen clips. */
  autoPlay?: boolean;
  /** Initial loop state — on in the inspector (a 3 s VFX reference wants to
   *  cycle), off fullscreen. The toggle in the bar overrides it. */
  loop?: boolean;
  /** Report `(seconds, width, height)` once known, so the host can show them. */
  onMeta?: (seconds: number, width: number, height: number) => void;
  /** Own Space / , / . at window level (the fullscreen overlay). The drawer
   *  leaves them to the grid's shortcuts. */
  hotkeys?: boolean;
}

const SPEEDS = [0.25, 0.5, 1, 1.5, 2] as const;
/** Frame step when the real rate is unknown (the element never exposes it). */
const ASSUMED_FPS = 30;

/** The current frame as a PNG blob, at the clip's native size. */
function frameBlob(v: HTMLVideoElement): Promise<Blob | null> {
  if (v.videoWidth === 0) return Promise.resolve(null);
  const canvas = document.createElement("canvas");
  canvas.width = v.videoWidth;
  canvas.height = v.videoHeight;
  const ctx = canvas.getContext("2d");
  if (ctx === null) return Promise.resolve(null);
  ctx.drawImage(v, 0, 0);
  return new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
}

/**
 * The webview's own `<video>` over `video://`, native controls for the
 * transport, plus the strip a reference clip actually needs and the native
 * controls lack: frame step, playback speed, a loop toggle, and copy / save of
 * the current frame.
 *
 * Sound is exclusive with the audio player in both directions: starting a clip
 * pauses the track, starting a track pauses the clip. Video is never routed
 * through the Rust engine, so without this the two simply played over each
 * other.
 */
export default function VideoPreview({
  path,
  revision,
  autoPlay = false,
  loop = true,
  onMeta,
  hotkeys = false,
}: VideoPreviewProps): ReactElement {
  const ref = useRef<HTMLVideoElement | null>(null);
  const [failed, setFailed] = useState(false);
  const [looping, setLooping] = useState(loop);
  const [speed, setSpeed] = useState(1);
  const [note, setNote] = useState<string | null>(null);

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
    v.src = videoUrl(path, revision);
    return () => {
      v.pause();
      v.removeAttribute("src");
      v.load();
    };
  }, [path, revision]);

  // playbackRate resets to 1 on every load(); re-apply the chosen speed.
  useEffect(() => {
    const v = ref.current;
    if (v !== null) v.playbackRate = speed;
  }, [speed, path]);

  // Audio track started → this clip yields.
  const audioPlaying = usePlayerStore((s) => s.playing);
  useEffect(() => {
    if (audioPlaying) ref.current?.pause();
  }, [audioPlaying]);

  // The transient "Copied" / "Saved" note clears itself.
  useEffect(() => {
    if (note === null) return;
    const t = window.setTimeout(() => setNote(null), 1400);
    return () => window.clearTimeout(t);
  }, [note]);

  const togglePlay = useCallback(() => {
    const v = ref.current;
    if (v === null) return;
    if (v.paused) void v.play().catch(() => {});
    else v.pause();
  }, []);

  /** Step one frame; pauses first — stepping a playing clip is meaningless. */
  const step = useCallback((dir: 1 | -1) => {
    const v = ref.current;
    if (v === null) return;
    v.pause();
    const d = Number.isFinite(v.duration) ? v.duration : Infinity;
    v.currentTime = Math.min(d, Math.max(0, v.currentTime + dir / ASSUMED_FPS));
  }, []);

  const copyFrame = useCallback(() => {
    const v = ref.current;
    if (v === null) return;
    // Through Rust's clipboard, not navigator.clipboard.write — see
    // workflow::copy_rgba_to_clipboard for why.
    void (async () => {
      if (v.videoWidth === 0) throw new Error("no frame");
      const canvas = document.createElement("canvas");
      canvas.width = v.videoWidth;
      canvas.height = v.videoHeight;
      const ctx = canvas.getContext("2d");
      if (ctx === null) throw new Error("no 2d context");
      ctx.drawImage(v, 0, 0);
      const px = ctx.getImageData(0, 0, canvas.width, canvas.height);
      await copyRgbaToClipboard(px.width, px.height, px.data);
      setNote("Frame copied");
    })()
      .catch((e: unknown) => {
        console.warn("[video] copy frame failed", e);
        setNote("Copy failed");
      });
  }, []);

  const saveFrame = useCallback(() => {
    const v = ref.current;
    if (v === null) return;
    const stem = path.slice(Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/")) + 1).replace(/\.[^.]+$/, "");
    const t = v.currentTime.toFixed(2).replace(".", "_");
    void (async () => {
      try {
        const blob = await frameBlob(v);
        if (blob === null) throw new Error("no frame");
        const dest = await save({
          defaultPath: `${stem}_${t}s.png`,
          filters: [{ name: "PNG image", extensions: ["png"] }],
        });
        if (dest === null) return;
        await saveBytes(dest, new Uint8Array(await blob.arrayBuffer()));
        setNote("Frame saved");
      } catch (e) {
        console.warn("[video] save frame failed", e);
        setNote("Save failed");
      }
    })();
  }, [path]);

  // Fullscreen hotkeys. Capture phase + stopPropagation so they beat BOTH the
  // overlay's own handler (which would otherwise have to guess whether the
  // <video> has focus) and the grid shortcuts behind it. When the element
  // itself is focused its native Space handling would double-toggle, hence
  // preventDefault.
  useEffect(() => {
    if (!hotkeys) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.ctrlKey || e.altKey || e.metaKey) return;
      if (e.target instanceof HTMLElement && ["INPUT", "SELECT", "TEXTAREA"].includes(e.target.tagName)) return;
      if (e.code === "Space") togglePlay();
      else if (e.code === "Comma") step(-1);
      else if (e.code === "Period") step(1);
      else if (e.code === "KeyL") setLooping((l) => !l);
      else return;
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [hotkeys, togglePlay, step]);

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

  const tool = "flex h-6 items-center justify-center rounded-md px-1.5 text-dim transition-colors duration-[120ms] hover:bg-hover-strong hover:text-text";

  return (
    <div className="flex h-full w-full flex-col bg-stage">
      <video
        ref={ref}
        key={path}
        controls
        playsInline
        // Required for copy/save frame: the page origin differs from
        // video.localhost, and drawing a no-CORS video taints the canvas so
        // getImageData/toBlob throw. The scheme handler sends ACAO: *.
        crossOrigin="anonymous"
        autoPlay={autoPlay}
        loop={looping}
        preload="metadata"
        className="min-h-0 w-full flex-1 bg-stage object-contain outline-none"
        onLoadedMetadata={(e) => {
          const v = e.currentTarget;
          onMeta?.(Number.isFinite(v.duration) ? v.duration : 0, v.videoWidth, v.videoHeight);
        }}
        // Clip started → the audio player yields.
        onPlay={() => pausePlayback()}
        onError={() => {
          // Releasing the source (cleanup above) also fires `error` on some
          // stacks; only a real media error counts.
          if (ref.current?.error != null) setFailed(true);
        }}
      />
      <div className="flex h-8 shrink-0 items-center gap-1 bg-panel px-1.5 text-[10.5px]">
        <button type="button" className={tool} title="Previous frame (,)" onClick={() => step(-1)}>
          <ChevronLeft size={13} />
        </button>
        <button type="button" className={tool} title="Next frame (.)" onClick={() => step(1)}>
          <ChevronRight size={13} />
        </button>
        <button
          type="button"
          aria-pressed={looping}
          title={looping ? "Loop on (L)" : "Loop off (L)"}
          className={clsx(tool, looping && "bg-accent-fill text-accent-fg hover:bg-accent-fill hover:text-accent-fg")}
          onClick={() => setLooping((l) => !l)}
        >
          <Repeat size={12} />
        </button>
        <div className="mx-1 flex items-center gap-0.5" role="group" aria-label="Playback speed">
          {SPEEDS.map((s) => (
            <button
              key={s}
              type="button"
              aria-pressed={speed === s}
              title={`${s}× speed`}
              className={clsx(
                "h-6 rounded-md px-1.5 tabular-nums transition-colors duration-[120ms]",
                speed === s ? "bg-accent-fill text-accent-fg" : "text-dim hover:bg-hover-strong hover:text-text",
              )}
              onClick={() => setSpeed(s)}
            >
              {s}×
            </button>
          ))}
        </div>
        <span className="min-w-0 flex-1 truncate text-right text-faint">{note ?? ""}</span>
        <button type="button" className={tool} title="Copy current frame to clipboard" onClick={copyFrame}>
          <Copy size={12} />
        </button>
        <button type="button" className={tool} title="Save current frame as PNG…" onClick={saveFrame}>
          <Camera size={12} />
        </button>
      </div>
    </div>
  );
}
