import { useEffect, useRef, useState, type MouseEvent, type ReactElement } from "react";
import { Film } from "lucide-react";
import { useLibraryStore, type LibFile } from "../../stores/libraryStore";
import { useRenderPrefs } from "../../stores/renderPrefs";
import { toggleFavoriteSmart, useFavoritesStore } from "../../stores/favoritesStore";
import { humanSize } from "../FileRow";
import AssetCell, { type Badge } from "../grid/AssetCell";
import { formatClock, videoUrl } from "./video";
import { renderVideoThumb, videoThumbCache, videoThumbKey, type VideoThumb } from "./videoThumb";

export interface VideoCellProps {
  file: LibFile;
  selected: boolean;
  /** See AssetCellProps.focused. */
  focused?: boolean;
}

/** Grid cell for a video: a poster frame grabbed in the webview (see
 *  videoThumb), the clip length as the sub-line, and pixel size in the corner
 *  once known. Renders in-cell like DocumentCell — no Rust decode, no range
 *  request. */
export default function VideoCell({ file, selected, focused }: VideoCellProps): ReactElement {
  const pixelArt = useRenderPrefs((s) => s.pixelArt);
  const starred = useFavoritesStore((s) => s.favorites.has(file.path));
  const key = videoThumbKey(file);
  const [thumb, setThumb] = useState<VideoThumb | null>(() => videoThumbCache.get(key) ?? null);

  // The virtualizer reuses cells and the stamp can change on rescan.
  useEffect(() => {
    setThumb(videoThumbCache.get(key) ?? null);
  }, [key]);

  useEffect(() => {
    if (thumb !== null) return;
    let cancelled = false;
    void renderVideoThumb(key, file.path, file.revision).then((t) => {
      if (!cancelled) setThumb(t);
    });
    return () => {
      cancelled = true;
    };
  }, [key, file.path, file.revision, thumb]);

  // Forward what the grab learned into the shared probe maps. Re-runs on every
  // (re)mount with a cache hit too, so a rescan that swapped the maps (new ids)
  // gets the values back without another decode. The store dedupes.
  useEffect(() => {
    if (thumb === null) return;
    useLibraryStore.getState().setVideoMeta(file.id, thumb.seconds, thumb.width, thumb.height);
  }, [thumb, file.id]);

  // Hover scrub: after a short dwell a muted <video> mounts over the poster and
  // the pointer's x position maps onto the clip's timeline. Only the hovered
  // cell ever holds a decoder session, and it is released on leave.
  const [scrub, setScrub] = useState(false);
  const scrubRef = useRef<HTMLVideoElement | null>(null);
  const dwell = useRef<number | undefined>(undefined);
  const wantTime = useRef(0);
  const canScrub = thumb !== null && thumb.url !== null && thumb.seconds > 0;
  const endScrub = (): void => {
    window.clearTimeout(dwell.current);
    setScrub(false);
  };
  useEffect(() => () => window.clearTimeout(dwell.current), []);
  useEffect(() => {
    const v = scrubRef.current;
    if (!scrub || v === null) return;
    v.src = videoUrl(file.path, file.revision);
    return () => {
      v.removeAttribute("src");
      v.load();
    };
  }, [scrub, file.path, file.revision]);
  const onScrubMove = (e: MouseEvent<HTMLDivElement>): void => {
    if (!canScrub || thumb === null) return;
    const r = e.currentTarget.getBoundingClientRect();
    const frac = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
    wantTime.current = frac * thumb.seconds;
    const v = scrubRef.current;
    // Skip while a seek is in flight — queueing every mousemove makes the
    // decoder chase a backlog instead of the pointer. `seeked` catches up.
    if (v !== null && v.readyState >= 1 && !v.seeking) v.currentTime = wantTime.current;
  };

  const badges: Badge[] = [{ text: file.ext.toUpperCase() }];
  // The Rust header probe usually knows length and size before any poster
  // exists (and for clips whose poster never will); the grab is the fallback.
  useLibraryStore((s) => s.durationsVersion);
  useLibraryStore((s) => s.dimsVersion);
  const lib = useLibraryStore.getState();
  const seconds = lib.durations.get(file.id) ?? (thumb !== null && thumb.seconds > 0 ? thumb.seconds : undefined);
  const dm = lib.dims.get(file.id) ?? (thumb !== null && thumb.width > 0 ? ([thumb.width, thumb.height] as const) : undefined);
  const dims = dm !== undefined ? `${dm[0]}×${dm[1]}` : undefined;
  const sub = seconds !== undefined ? `${humanSize(file.size)} · ${formatClock(seconds)}` : humanSize(file.size);

  return (
    <AssetCell
      name={file.name}
      sub={sub}
      badges={badges}
      corner={dims}
      selected={selected}
      focused={focused}
      starred={starred}
      onToggleStar={() => toggleFavoriteSmart(file.path)}
    >
      <div
        className="relative flex h-full w-full items-center justify-center bg-gradient-to-b from-stage-top to-stage"
        onMouseEnter={() => {
          if (!canScrub) return;
          window.clearTimeout(dwell.current);
          dwell.current = window.setTimeout(() => setScrub(true), 250);
        }}
        onMouseMove={onScrubMove}
        onMouseLeave={endScrub}
      >
        {scrub && (
          <video
            ref={scrubRef}
            muted
            playsInline
            preload="auto"
            className="pointer-events-none absolute inset-0 z-[1] h-full w-full bg-stage object-contain"
            onLoadedMetadata={(e) => {
              e.currentTarget.currentTime = wantTime.current;
            }}
            onSeeked={(e) => {
              const v = e.currentTarget;
              if (Math.abs(v.currentTime - wantTime.current) > 0.05) v.currentTime = wantTime.current;
            }}
            onError={endScrub}
          />
        )}
        {thumb !== null && thumb.url !== null ? (
          <img
            src={thumb.url}
            alt=""
            loading="lazy"
            draggable={false}
            className="h-full w-full object-contain"
            style={{ imageRendering: pixelArt ? "pixelated" : "auto" }}
          />
        ) : (
          <Film size={24} className="text-kind-video opacity-50" />
        )}
      </div>
    </AssetCell>
  );
}
