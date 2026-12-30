import { useCallback, useState, type ReactElement } from "react";
import { X } from "lucide-react";
import { basename } from "../../stores/libraryStore";
import { humanSize } from "../FileRow";
import ExpandButton from "../ExpandButton";
import VideoPreview from "./VideoPreview";
import { formatClock } from "./video";

export interface VideoInspectorProps {
  path: string | null;
  ext: string | null;
  size: number | null;
  revision: string | null;
  onClose: () => void;
  /** Open the fullscreen preview (expand button in the preview corner). */
  onExpand: () => void;
  /** Panel width in px; owned by usePanelWidth in TabPane. */
  width: number;
}

/** Right-side drawer for the selected video: a paused, loop-ready player with
 *  native controls, then the facts (format, length, pixel size, file size).
 *  Same shell contract as DocumentInspector/ModelInspector. */
export default function VideoInspector({
  path,
  ext,
  size,
  revision,
  onClose,
  onExpand,
  width,
}: VideoInspectorProps): ReactElement {
  const [meta, setMeta] = useState<{ path: string; seconds: number; w: number; h: number } | null>(null);
  const onMeta = useCallback(
    (seconds: number, w: number, h: number) => {
      if (path !== null) setMeta({ path, seconds, w, h });
    },
    [path],
  );
  const has = path !== null && ext !== null;
  const m = meta !== null && meta.path === path ? meta : null;

  return (
    <aside style={{ width }} className="flex shrink-0 flex-col bg-panel">
      <div className="flex h-[34px] shrink-0 items-center justify-between border-b border-bg px-2.5">
        <span className="text-[10px] font-semibold uppercase tracking-widest text-dim">Inspector</span>
        <button type="button" className="icon-btn" title="Close" onClick={onClose}>
          <X size={13} />
        </button>
      </div>

      {!has ? (
        <div className="flex min-h-0 flex-1 items-center justify-center p-3">
          <p className="text-[11px] text-dim">Select a video to preview it.</p>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">
          {/* 16:9 well — most clips are; a portrait capture letterboxes inside
              it rather than stretching the drawer. */}
          {/* aspect + 32px: the player adds its own control strip under the
              picture, and the picture itself should stay 16:9. */}
          <div
            className="relative w-full shrink-0 overflow-hidden bg-stage"
            style={{ height: Math.round((width * 9) / 16) + 32 }}
          >
            <ExpandButton onClick={onExpand} />
            <VideoPreview key={path} path={path} revision={revision ?? ""} onMeta={onMeta} />
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto p-3">
            <div className="break-words text-[14px] font-semibold tracking-tight">{basename(path)}</div>
            <div className="mb-2 break-all font-mono text-[10px] text-dim">{path}</div>
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[11.5px]">
              <dt className="text-dim">Format</dt>
              <dd className="m-0 text-right uppercase">{ext}</dd>
              {m !== null && m.seconds > 0 && (
                <>
                  <dt className="text-dim">Length</dt>
                  <dd className="m-0 text-right tabular-nums">{formatClock(m.seconds)}</dd>
                </>
              )}
              {m !== null && m.w > 0 && (
                <>
                  <dt className="text-dim">Resolution</dt>
                  <dd className="m-0 text-right tabular-nums">
                    {m.w.toLocaleString()} × {m.h.toLocaleString()}
                  </dd>
                </>
              )}
              {size !== null && (
                <>
                  <dt className="text-dim">File size</dt>
                  <dd className="m-0 text-right tabular-nums">{humanSize(size)}</dd>
                </>
              )}
            </dl>
          </div>
        </div>
      )}
    </aside>
  );
}
