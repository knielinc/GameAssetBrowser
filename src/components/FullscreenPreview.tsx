import { useEffect, useState, type ReactElement } from "react";
import { AudioLines, X } from "lucide-react";
import { useLibraryStore, type LibFile } from "../stores/libraryStore";
import { audioVisibleRef, loadAndSelect, usePlayerStore } from "../stores/playerStore";
import { useThumbSrc } from "../hooks/useThumbSrc";
import { requestThumbs } from "../ipc/commands";
import { humanSize } from "./FileRow";
import TimeDisplay, { formatTime } from "./player/TimeDisplay";
import TransportControls from "./player/TransportControls";
import WaveformCanvas from "./player/WaveformCanvas";
import type { TextureItem } from "../material/classify";
import ModelViewport from "./model/ModelViewport";
import ModelLightControls from "./model/ModelLightControls";
import TexturePreview, { type MeshMode } from "./texture/TexturePreview";
import Sprite2DView from "./texture/Sprite2DView";
import LayeredView from "./layered/LayeredView";
import { isSpriteArt } from "./layered/useLayeredDoc";
import PreviewControls, { type PreviewState } from "./texture/PreviewControls";
import { isFloatPreview, previewUrl } from "../model/loadModel";
import { keysForFile, keysForMaterial } from "./texture/TextureInspector";
import DocumentPreview from "./document/DocumentPreview";
import { docIsEbook, docIsPdf, docIsPsd, docIsTextual, docSupportsZoom } from "./document/doc";
import DocViewControls from "./document/DocViewControls";
import PdfLayoutControls from "./document/PdfLayoutControls";
import ReadWidthControls from "./document/ReadWidthControls";
import ReadThemeControls from "./document/ReadThemeControls";
import VideoPreview from "./video/VideoPreview";

export interface FullscreenPreviewProps {
  file: LibFile;
  /** The grid item, so a material previews as a material and not one file. */
  item: TextureItem | null;
  preview3d: PreviewState;
  onPreviewChange: (patch: Partial<PreviewState>) => void;
  /** ←/→ traversal to the previous/next visible file. Paged document viewers
   *  page first and only chain here past their last/first page. */
  onNavigate?: (dir: 1 | -1) => void;
  onClose: () => void;
}

/**
 * In-app fullscreen preview: an overlay filling the window, NOT the OS
 * fullscreen (that's F11 and is a separate concern — see useWindowFullscreen).
 * Opened by Space / double-click on visual kinds and by the inspector's expand
 * button on every kind. Escape closes; so does Space, except on audio, where
 * Space stays play/pause (the overlay hosts the transport).
 *
 * Textures show the cached thumbnail rather than the source file: the source
 * may be a DDS/TGA/EXR the webview cannot decode at all, and a 4K PNG at
 * screen size is a pointless decode. 256px upscaled is honest for a "does this
 * look right" glance; a true full-res view would need its own decode path.
 */
export default function FullscreenPreview({
  file,
  item,
  preview3d,
  onPreviewChange,
  onNavigate,
  onClose,
}: FullscreenPreviewProps): ReactElement {
  useLibraryStore((s) => s.thumbsVersion);
  useLibraryStore((s) => s.durationsVersion);
  useLibraryStore((s) => s.audioMetaVersion);
  const thumbs = useLibraryStore.getState().thumbs;
  const thumb = thumbs.get(file.id);

  const isAudio = file.kind === "audio";
  // The audio overlay follows the PLAYER, not the file it was opened with: the
  // embedded transport's prev/next and auto-advance change the track under it,
  // so the cover, title, and meta must track whatever is actually playing. The
  // next/advance targets always come from audioVisibleRef, so it resolves; fall
  // back to the opened file before the engine has loaded anything.
  const currentPath = usePlayerStore((s) => s.currentPath);
  const audioFile: LibFile =
    isAudio && currentPath !== null && currentPath !== file.path
      ? (audioVisibleRef.current.find((f) => f.path === currentPath) ?? file)
      : file;

  // Audio has no source to render; its fullscreen is the big cover art /
  // waveform (the "a"-keyed thumbnail) plus the probe details. Same optimistic
  // path AudioCell uses; request it here too so it shows even when fullscreen
  // is opened from the list (where no grid drove the request).
  const audioThumb = useThumbSrc(audioFile, "a");
  // The "a" thumb is 256px — upscaled to the ~50vh art square it's blurry, so
  // a sharp render (native-res cover art / 2048px waveform, see preview_png's
  // audio branch) swaps in over it once loaded. Keyed by path, not booleans,
  // so auto-advance to the next track resets both states for free.
  const [sharpPath, setSharpPath] = useState<string | null>(null);
  const [sharpFailedPath, setSharpFailedPath] = useState<string | null>(null);
  const sharpReady = sharpPath === audioFile.path;
  // A pin (supersede=false): decode this one file without dropping the grid's
  // in-flight window behind the overlay, so its cells aren't stranded.
  useEffect(() => {
    if (isAudio && !useLibraryStore.getState().thumbs.has(audioFile.id)) {
      void requestThumbs([[audioFile.id, audioFile.path]], false).catch(() => {});
    }
  }, [isAudio, audioFile.id, audioFile.path]);
  // Load the track into the engine so the embedded transport (and waveform)
  // control THIS file. Respects the autoplay pref, like selecting an audio row.
  useEffect(() => {
    if (!isAudio) return;
    if (usePlayerStore.getState().currentPath === file.path) return;
    const idx = audioVisibleRef.current.findIndex((f) => f.path === file.path);
    loadAndSelect(file, idx);
  }, [isAudio, file]);
  const audioMetaLine = ((): string => {
    if (!isAudio) return "";
    const parts: string[] = [audioFile.ext.toUpperCase()];
    const secs = useLibraryStore.getState().durations.get(audioFile.id);
    if (secs !== undefined) parts.push(formatTime(secs));
    const m = useLibraryStore.getState().audioMeta.get(audioFile.id);
    if (m !== undefined) {
      const [rate, ch, bits] = m;
      if (rate > 0) parts.push(`${rate / 1000} kHz`);
      if (bits > 0) parts.push(`${bits}-bit`);
      if (ch > 0) parts.push(ch === 1 ? "Mono" : ch === 2 ? "Stereo" : `${ch}ch`);
    }
    parts.push(humanSize(audioFile.size));
    return parts.join(" · ");
  })();

  const keys =
    item === null
      ? file.kind === "texture" && thumb !== undefined
        ? { baseColor: { key: thumb.key, path: file.path, ext: file.ext, modified: file.modified } }
        : {}
      : item.kind === "material"
        ? keysForMaterial(item.material, thumbs)
        : keysForFile(item.file, item.channel, thumbs);

  // Fullscreen is the inspector blown up, not a separate viewer: it adopts the
  // drawer's CURRENT state wholesale (mesh, lighting, tiling, zoom, sprite),
  // and the controls below write back to the same shared state — leave
  // fullscreen and the drawer is exactly where you left it.
  const mesh: MeshMode = preview3d.mesh;
  // An equirectangular (2:1) image is almost certainly an environment map, so
  // leaving 2D opens it on the env viewer rather than the flat plane.
  const info = thumb?.info;
  const default3d: MeshMode | undefined =
    info != null && info.sourceHeight > 0 && Math.abs(info.sourceWidth / info.sourceHeight - 2) < 0.15
      ? "env"
      : undefined;

  // Flat mode on a texture is the 2D lens — image / GIF / sprite sheet.
  const use2D = file.kind === "texture" && mesh === "flat";

  // Paged document viewers own ←/→ for page turns (and chain to onNavigate
  // themselves past the last/first page — see DocumentPreview's onPastEnd).
  const docPages = file.kind === "document" && (docIsPdf(file.ext) || docIsEbook(file.ext));
  const isVideo = file.kind === "video";
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      // Audio: Space is play/pause here as everywhere else — the overlay is
      // the player blown up, and Space must not throw it away mid-track.
      if (e.code === "Space" && isAudio) {
        e.preventDefault();
        e.stopPropagation();
        usePlayerStore.getState().togglePlay();
        return;
      }
      // Video: Space is play/pause, owned by VideoPreview's own capture-phase
      // handler (`hotkeys`), which stops the event before it gets here. This
      // guard only keeps Space from closing the overlay should that handler
      // ever decline it. Esc still closes.
      if (e.code === "Space" && isVideo) return;
      if (e.code === "Escape" || e.code === "Space") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        return;
      }
      // ←/→ step to the previous/next visible file. Not on audio (arrows seek
      // there, and the transport already has prev/next), not on paged
      // documents (the viewer pages; see above), and not on video (the native
      // <video> controls seek with the arrows). Ignore when text is being
      // typed into the page-jump box.
      if (e.code === "ArrowRight" || e.code === "ArrowLeft") {
        if (isAudio || docPages || isVideo || onNavigate === undefined) return;
        if (e.target instanceof HTMLElement && e.target.tagName === "INPUT") return;
        e.preventDefault();
        e.stopPropagation();
        onNavigate(e.code === "ArrowRight" ? 1 : -1);
      }
    };
    // Capture phase: beat the global shortcut handler, which would otherwise
    // also see this Space and immediately re-open what we just closed.
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose, onNavigate, isAudio, docPages, isVideo]);

  // top-10 starts the overlay below the 40px (h-10) TitleBar so its drag region
  // and the minimize/maximize/close controls stay reachable while an item is
  // maximized — the overlay and the window chrome stack, never overlap.
  return (
    <div className="fixed inset-x-0 bottom-0 top-10 z-50 flex flex-col bg-bg/97 backdrop-blur-sm">
      <div className="flex h-11 shrink-0 items-center gap-3 px-4">
        <span className="truncate text-[13px] font-medium" title={audioFile.path}>
          {audioFile.name}
        </span>
        <span className="truncate font-mono text-[10px] text-dim">{audioFile.path}</span>
        <div className="ml-auto flex shrink-0 items-center gap-3">
          {file.kind === "document" && docIsPdf(file.ext) && <PdfLayoutControls />}
          {/* Prose only — a PDF's pages are images of paper the file itself
              produced, so there is no page colour for us to choose. */}
          {file.kind === "document" && (docIsTextual(file.ext) || docIsEbook(file.ext)) && (
            <>
              <ReadThemeControls />
              <ReadWidthControls />
            </>
          )}
          {file.kind === "document" && docSupportsZoom(file.ext) && <DocViewControls />}
          <span className="text-[10px] text-dim">
            {isVideo
              ? "Space play/pause · , . frame step · Esc to close"
              : isAudio
                ? "Esc to close"
                : "Space or Esc to close"}
          </span>
          <button type="button" className="icon-btn" title="Close" onClick={onClose}>
            <X size={14} />
          </button>
        </div>
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-3 p-4">
        <div className="min-h-0 flex-1">
          {file.kind === "document" || (file.kind === "texture" && docIsPsd(file.ext)) ? (
            <div className="flex h-full w-full flex-col overflow-hidden rounded-xl bg-panel shadow-e1">
              <DocumentPreview
                key={file.path}
                path={file.path}
                ext={file.ext}
                autoFocusPdf
                onPastEnd={onNavigate}
              />
            </div>
          ) : file.kind === "texture" && isSpriteArt(file.ext) ? (
            <div className="flex h-full w-full flex-col overflow-hidden rounded-xl bg-panel shadow-e1">
              <LayeredView key={file.path} path={file.path} ext={file.ext} />
            </div>
          ) : file.kind === "model" ? (
            <ModelViewport path={file.path} />
          ) : isVideo ? (
            <div className="h-full w-full overflow-hidden rounded-xl bg-stage shadow-e1">
              <VideoPreview
                key={file.path}
                path={file.path}
                modified={file.modified}
                autoPlay
                loop={false}
                hotkeys
              />
            </div>
          ) : isAudio ? (
            <div className="flex h-full w-full flex-col items-center overflow-hidden rounded-xl bg-panel shadow-e1">
              <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-4 p-6">
                <div className="relative aspect-square w-[min(52vh,52vw)] overflow-hidden rounded-xl bg-raised shadow-e1">
                  {/* The 256px thumb shows instantly (warm-cache thumb://);
                      hidden once the sharp render lands so its blurred halo
                      doesn't peek out from behind the crisp pixels. */}
                  {audioThumb.src !== null && !sharpReady ? (
                    <img
                      key={audioThumb.imgKey}
                      src={audioThumb.src}
                      alt=""
                      draggable={false}
                      onError={audioThumb.onError}
                      onLoad={audioThumb.onLoad}
                      className="h-full w-full object-contain"
                    />
                  ) : !sharpReady ? (
                    <div className="flex h-full w-full items-center justify-center">
                      <AudioLines size={56} className="text-kind-audio opacity-30" />
                    </div>
                  ) : null}
                  {sharpFailedPath !== audioFile.path && (
                    <img
                      src={previewUrl(audioFile.path, undefined, undefined, audioFile.modified)}
                      alt=""
                      draggable={false}
                      onLoad={() => setSharpPath(audioFile.path)}
                      onError={() => setSharpFailedPath(audioFile.path)}
                      className={`absolute inset-0 h-full w-full object-contain ${sharpReady ? "" : "opacity-0"}`}
                    />
                  )}
                </div>
                <div className="flex flex-col items-center gap-1">
                  <div
                    className="max-w-[70vw] truncate text-center text-[15px] font-semibold tracking-tight"
                    title={audioFile.name}
                  >
                    {audioFile.name}
                  </div>
                  <div className="text-center text-[12px] tabular-nums text-dim">{audioMetaLine}</div>
                </div>
              </div>
              {/* Full transport — the fullscreen overlay covers the docked
                  PlayerBar, so play/seek live here while it's open. Controls the
                  track loaded on open (see the load effect above). */}
              <div className="flex w-full max-w-3xl shrink-0 items-center gap-5 px-4 pb-5">
                <TransportControls />
                <div className="h-12 min-w-0 flex-1">
                  <WaveformCanvas />
                </div>
                <TimeDisplay />
              </div>
            </div>
          ) : use2D ? (
            <div className="relative h-full w-full overflow-hidden rounded-xl bg-stage shadow-e1">
              <Sprite2DView
                path={file.path}
                ext={file.ext}
                modified={file.modified}
                sprite={{
                  enabled: preview3d.spriteOn,
                  cols: preview3d.spriteCols,
                  rows: preview3d.spriteRows,
                  fps: preview3d.spriteFps,
                  playing: preview3d.spritePlaying,
                }}
                zoomFit={preview3d.zoomFit}
                zoomPct={preview3d.zoomPct}
                iso={preview3d.iso}
                tiles={preview3d.flatTiles}
              />
            </div>
          ) : Object.keys(keys).length > 0 ? (
            // Wrapped on a real mesh, same renderer as the drawer — a flat
            // <img> here was the gap: you could not see the material, only
            // one of its files.
            <div className="h-full w-full overflow-hidden rounded-xl bg-stage shadow-e1">
              <TexturePreview
                keys={keys}
                mesh={mesh}
                light={preview3d.light}
                tiles={preview3d.tiles}
                relief={preview3d.relief}
                channel={preview3d.channel}
                iso={preview3d.iso}
                flatTiles={preview3d.flatTiles}
              />
            </div>
          ) : (
            <div className="flex h-full items-center justify-center text-xs text-dim">
              No preview available yet — the thumbnail is still decoding.
            </div>
          )}
        </div>
        {file.kind === "texture" && !isSpriteArt(file.ext) && !docIsPsd(file.ext) && (Object.keys(keys).length > 0 || use2D) && (
          <div className="shrink-0">
            <PreviewControls
              value={preview3d}
              onChange={onPreviewChange}
              inline
              hasHeight={keys.height !== undefined}
              default3d={default3d}
              hdr={isFloatPreview(file.ext)}
            />
          </div>
        )}
        {/* Same lighting rig as the docked inspector — the choice is global, so
            switching it here is reflected everywhere. */}
        {file.kind === "model" && (
          <div className="flex shrink-0 items-center justify-center gap-2">
            <span className="text-[10px] font-semibold uppercase tracking-widest text-dim">
              Lighting
            </span>
            <ModelLightControls className="w-[280px]" />
          </div>
        )}
      </div>

      {file.kind === "texture" && !isSpriteArt(file.ext) && !docIsPsd(file.ext) && thumb?.info != null && (
        <div className="flex h-8 shrink-0 items-center gap-4 px-4 text-[11px] text-dim">
          <span className="tabular-nums">
            thumbnail {thumb.info.width}×{thumb.info.height}
          </span>
          {thumb.info.normalLike && <span>looks like a normal map</span>}
          {thumb.info.grayscale && <span>single-channel</span>}
          {thumb.info.bimodal && <span>bimodal — likely a mask</span>}
          {thumb.info.hasAlpha && <span>has alpha</span>}
        </div>
      )}
    </div>
  );
}
