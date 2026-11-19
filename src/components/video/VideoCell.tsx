import { useEffect, useState, type ReactElement } from "react";
import { Film } from "lucide-react";
import { useLibraryStore, type LibFile } from "../../stores/libraryStore";
import { useRenderPrefs } from "../../stores/renderPrefs";
import { toggleFavoriteSmart, useFavoritesStore } from "../../stores/favoritesStore";
import { humanSize } from "../FileRow";
import AssetCell, { type Badge } from "../grid/AssetCell";
import { formatClock } from "./video";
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
    void renderVideoThumb(key, file.path, file.modified).then((t) => {
      if (!cancelled) setThumb(t);
    });
    return () => {
      cancelled = true;
    };
  }, [key, file.path, file.modified, thumb]);

  // Forward what the grab learned into the shared probe maps. Re-runs on every
  // (re)mount with a cache hit too, so a rescan that swapped the maps (new ids)
  // gets the values back without another decode. The store dedupes.
  useEffect(() => {
    if (thumb === null) return;
    useLibraryStore.getState().setVideoMeta(file.id, thumb.seconds, thumb.width, thumb.height);
  }, [thumb, file.id]);

  const badges: Badge[] = [{ text: file.ext.toUpperCase() }];
  const dims = thumb !== null && thumb.width > 0 ? `${thumb.width}×${thumb.height}` : undefined;
  const sub =
    thumb !== null && thumb.seconds > 0
      ? `${humanSize(file.size)} · ${formatClock(thumb.seconds)}`
      : humanSize(file.size);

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
      <div className="flex h-full w-full items-center justify-center bg-gradient-to-b from-stage-top to-stage">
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
