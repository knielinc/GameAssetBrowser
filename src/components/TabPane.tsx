import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent, type ReactElement } from "react";
import { assetKey } from "../thumbKey";
import clsx from "clsx";
import { Loader2 } from "lucide-react";
import { useVisibleFiles } from "../hooks/useVisibleFiles";
import { usePanelWidth } from "../hooks/usePanelWidth";
import { usePanelPrefs } from "../stores/panelPrefs";
import { scrollToIndexRef, useKeyboardShortcuts } from "../hooks/useKeyboardShortcuts";
import { useThumbRequests } from "../hooks/useThumbRequests";
import { useModelThumbs } from "../hooks/useModelThumbs";
import { activeFilterCount, thumbInfos, useLibraryStore, type LibFile } from "../stores/libraryStore";
import { soleUserCollectionName, useFavoritesStore } from "../stores/favoritesStore";
import { audioVisibleRef, loadAndSelect, useAudioListStore } from "../stores/playerStore";
import { publishShuffleSource } from "../stores/shuffle";
import { useExternalAppsStore } from "../stores/externalApps";
import { armDragOut } from "../dragOut";
import type { AssetKind } from "../types";
import CollectionPopup from "./CollectionPopup";
import { buildFileMenuItems } from "./fileMenuItems";
import EmptyState from "./EmptyState";
import FileList, { selectionFilePaths } from "./FileList";
import StatusBar from "./StatusBar";
import ContextMenu from "./ContextMenu";
import AssetGrid from "./grid/AssetGrid";
import TextureCell from "./grid/TextureCell";
import MaterialCell from "./grid/MaterialCell";
import ModelCell from "./grid/ModelCell";
import AudioCell from "./grid/AudioCell";
import DocumentCell from "./document/DocumentCell";
import VideoCell from "./video/VideoCell";
import InspectorPanel from "./InspectorPanel";
import { previewBridge } from "../mcp/bridge";
import type { PreviewState } from "./texture/PreviewControls";
import FullscreenPreview from "./FullscreenPreview";
import { groupTextures, type TextureItem } from "../material/classify";

export interface TabPaneProps {
  kind: AssetKind;
}

/**
 * One tab's pane: toolbar, content, status bar.
 *
 * App mounts this with `key={activeTab}`, which is load-bearing. The remount
 * resets useVisibleFiles' debounce state (otherwise a tab switch shows the
 * previous tab's query for 100 ms), the virtualizer's scroll offset, and the
 * scrollToIndex/gridNav refs — all in one stroke.
 */
export default function TabPane({ kind }: TabPaneProps): ReactElement {
  const visible = useVisibleFiles(kind);

  const tab = useLibraryStore((s) => s.tabs[kind]);
  const scanning = useLibraryStore((s) => s.scanning);
  const anyFiles = useLibraryStore((s) => s.allFiles.length > 0);
  const select = useLibraryStore((s) => s.select);
  const toggleSelect = useLibraryStore((s) => s.toggleSelect);
  const rangeSelect = useLibraryStore((s) => s.rangeSelect);
  const clearFilters = useLibraryStore((s) => s.clearFilters);
  const thumbsVersion = useLibraryStore((s) => s.thumbsVersion);

  // Materials are derived in the frontend in one memoized pass — the same
  // precedent as buildFolderTree, no IPC and no backend state. It re-runs as
  // thumbnails land, because content breaks ties the names cannot: a group
  // whose `_A` is undecidable on names alone resolves once we can see that
  // the pixels are grayscale.
  const grouped: TextureItem[] | null = useMemo(() => {
    if (kind !== "texture" || !tab.groupMaterials) return null;
    return groupTextures(visible, thumbInfos());
  }, [kind, tab.groupMaterials, visible, thumbsVersion]);

  // Key order of what is actually rendered (grouped keys in the grouped
  // texture view, else flat paths) — Shift-range and Ctrl+A operate over it.
  const visibleKeys = useMemo(
    () => (grouped !== null ? grouped.map((i) => i.key) : visible.map((f) => f.path)),
    [grouped, visible],
  );
  // The focus ring only carries information while a real multi-selection
  // exists — single selection keeps its classic look.
  const multiSelect = tab.selectedPaths.size > 1;

  // Publish the rendered order for the toolbar's shuffle button — the dice
  // lives outside this pane, and only the pane knows the visible list.
  useEffect(() => {
    publishShuffleSource(visibleKeys, visible);
  }, [visibleKeys, visible]);

  // Auto-advance's "next file" order. Deliberately NOT cleared on unmount:
  // audio keeps playing while the user browses another tab, and advancing
  // through the last-rendered audio order is exactly what they'd expect.
  useEffect(() => {
    if (kind !== "audio") return;
    audioVisibleRef.current = visible;
    // Reactive twin for the transport's prev/next/shuffle enablement.
    if (useAudioListStore.getState().count !== visible.length) {
      useAudioListStore.setState({ count: visible.length });
    }
  }, [kind, visible]);

  // Keep only the path. A buffered scan can replace the file's revision and
  // id (or remove it) while fullscreen is open, even on a filtered-out file.
  const [previewPath, setPreviewPath] = useState<string | null>(null);
  const allFiles = useLibraryStore((s) => s.allFiles);
  const preview = useMemo(
    () => previewPath === null ? null : allFiles.find((f) => f.path === previewPath) ?? null,
    [allFiles, previewPath],
  );
  useEffect(() => {
    if (preview === null) setPreviewPath(null);
  }, [preview]);
  // Recents: opening a fullscreen texture/model preview is this pane's
  // "used it" moment — the counterpart of playerStore's load-and-play choke
  // point. The store throttles repeats (60 s per path).
  useEffect(() => {
    if (previewPath !== null) useFavoritesStore.getState().recordRecent(previewPath);
  }, [previewPath]);
  // The shortcut hook resolves Space against the FLAT file list, but in the
  // grouped view the selection is keyed by the grouped item — a material's key
  // is no file path, and its index is a grouped index. Re-resolve here, where
  // the grouping lives; a material previews as its face file (same one the
  // cell thumbnail shows).
  const onPreview = useCallback(
    (f: LibFile) => {
      if (grouped !== null) {
        const t = useLibraryStore.getState().tabs[kind];
        const it =
          grouped.find((i) => i.key === t.selectedPath) ?? grouped[t.selectedIndex] ?? grouped[0];
        if (it !== undefined) {
          setPreviewPath(
            it.kind === "material"
              ? (it.material.channels.get("baseColor") ?? it.material.members[0]!).file.path
              : it.file.path,
          );
          return;
        }
      }
      setPreviewPath(f.path);
    },
    [grouped, kind],
  );
  // The CURRENT selection, read live from the store rather than a stale
  // closure so it is correct right after the click that changed it.
  const selectedNow = useCallback((): LibFile | undefined => {
    const t = useLibraryStore.getState().tabs[kind];
    return visible.find((x) => x.path === t.selectedPath) ?? visible[t.selectedIndex] ?? visible[0];
  }, [visible, kind]);
  // The inspector's expand button: fullscreen whatever is selected, every
  // kind, no exceptions — this is the one gesture audio shares with the rest.
  const expandSelection = useCallback(() => {
    const f = selectedNow();
    if (f !== undefined) onPreview(f);
  }, [selectedNow, onPreview]);
  // Double-click / activation → fullscreen the selection (the click that
  // precedes the double-click already selected it). EXCEPT audio: there the
  // gesture is "play it", not "blow up the cover art" — an overlay opening
  // mid-audition is disruptive. On the Audio tab the click already auditioned
  // the track, so the double-click adds nothing; on the "all" tab a plain
  // click is browse-only, so the double-click is what starts playback.
  const previewSelection = useCallback(() => {
    const f = selectedNow();
    if (f === undefined) return;
    if (f.kind === "audio") {
      if (kind === "all") {
        const idx = audioVisibleRef.current.findIndex((x) => x.path === f.path);
        loadAndSelect(f, idx, 0, true);
      }
      return;
    }
    onPreview(f);
  }, [selectedNow, kind, onPreview]);
  // Fullscreen ←/→ (and a document viewer stepping past its last/first page):
  // advance the overlay through the visible flat order. Selection follows so
  // closing the overlay lands where you navigated to.
  const navigatePreview = useCallback(
    (dir: 1 | -1) => {
      setPreviewPath((cur) => {
        if (cur === null) return cur;
        const idx = visible.findIndex((f) => f.path === cur);
        if (idx < 0) return cur;
        const nextIdx = idx + dir;
        const next = visible[nextIdx];
        if (next === undefined) return cur;
        useLibraryStore.getState().select(kind, nextIdx, next.path);
        scrollToIndexRef.current?.(nextIdx);
        return next.path;
      });
    },
    [visible, kind],
  );
  useKeyboardShortcuts(kind, visible, kind === "audio" ? undefined : onPreview, visibleKeys);
  // Let the MCP `preview` / `close_preview` tools drive the overlay, which is
  // component state here and reachable from nowhere else.
  const previewOpenRef = useRef(false);
  previewOpenRef.current = preview !== null;
  useEffect(() => {
    previewBridge.current = {
      open: (f) => setPreviewPath(f.path),
      close: () => setPreviewPath(null),
      isOpen: () => previewOpenRef.current,
    };
    return () => {
      previewBridge.current = null;
    };
  }, []);
  // Thumbnail sourcing splits by how each kind is produced: request_thumbs
  // decodes textures + audio (cover art / waveform) in Rust; models render in
  // the webview. Both hooks run for the "all" tab and each ignores files it
  // doesn't own (see the per-hook kind guards). Documents render in-cell.
  const onTextureRange = useThumbRequests(
    visible,
    kind === "texture" || kind === "audio" || kind === "all",
  );
  const onModelRange = useModelThumbs(visible, kind === "model" || kind === "all");
  const onVisibleRange = useCallback(
    (start: number, end: number) => {
      if (kind === "all") {
        onTextureRange(start, end);
        onModelRange(start, end);
        return;
      }
      if (kind === "model") return onModelRange(start, end);
      // texture + audio (document and video render in-cell, so the range is a
      // no-op there)
      return onTextureRange(start, end);
    },
    [kind, onTextureRange, onModelRange],
  );

  // `paths`/`count`: snapshot of the selection the menu acts on (materials
  // expand to member paths), taken at open time so it survives churn.
  const [menu, setMenu] = useState<{
    x: number;
    y: number;
    file: LibFile;
    paths: string[];
    count: number;
  } | null>(null);
  // "Add to collection…" chooser, anchored where the context menu was.
  const [colPopup, setColPopup] = useState<{ x: number; y: number; paths: string[] } | null>(null);
  const collectionScopes = useLibraryStore((s) => s.collectionScopes);
  // "Remove from collection" only has an unambiguous target when exactly one
  // user collection is scoped (see soleUserCollectionName).
  const removeColName = soleUserCollectionName(collectionScopes);
  // "Open with…" targets for this kind (SettingsMenu → External apps…).
  const externalApps = useExternalAppsStore((s) => s.apps);
  // Inspector show/hide is shared with the TabBar toggle; its width is a
  // user-dragged right-anchored panel, just like the left sidebar.
  const inspectorOpen = usePanelPrefs((s) => s.right);
  const toggleInspector = usePanelPrefs((s) => s.toggleRight);
  const inspector = usePanelWidth({
    storageKey: "inspectorWidth",
    min: 240,
    max: 720,
    defaultWidth: 300,
    side: "right",
  });
  // Shared by the drawer and the fullscreen overlay, so switching to
  // fullscreen keeps the mesh/lighting you were already looking at.
  const [preview3d, setPreview3d] = useState<PreviewState>({
    // Flat by default: a texture preview is first of all the image itself.
    mesh: "flat",
    light: "studio",
    tiles: 1,
    relief: 0.05,
    zoomFit: true,
    zoomPct: 100,
    spriteOn: false,
    spriteCols: 1,
    spriteRows: 1,
    spriteFps: 12,
    spritePlaying: true,
    iso: "rgb",
    flatTiles: 1,
  });
  const patchPreview = useCallback(
    (p: Partial<PreviewState>) => setPreview3d((s) => ({ ...s, ...p })),
    [],
  );
  // Sprite mode and channel isolation are properties of one image, not global
  // modes. Reset both whenever the selection changes, so a normal texture
  // never opens cropped into a grid cell (or as a lone red channel) because
  // of what the LAST one happened to be.
  useEffect(() => {
    setPreview3d((s) =>
      s.spriteOn || s.iso !== "rgb" ? { ...s, spriteOn: false, iso: "rgb" } : s,
    );
  }, [tab.selectedPath]);
  // Plain click focuses + collapses to one; Ctrl toggles membership; Shift
  // range-selects from the anchor over the visible order. On the Audio tab a
  // plain click also auditions the cell, exactly like an audio list row — the
  // player bar is present there. NOT on the "all" tab: it has no player bar, so
  // audio there stays browse-only (select), matching the list behaviour.
  const onCellSelect = useCallback(
    (index: number, e: MouseEvent<HTMLDivElement>) => {
      const file = visible[index];
      if (!file) return;
      if (e.shiftKey) {
        rangeSelect(kind, index, file.path, visibleKeys);
      } else if (e.ctrlKey || e.metaKey) {
        toggleSelect(kind, index, file.path);
      } else if (kind === "audio") {
        loadAndSelect(file, index);
      } else {
        select(kind, index, file.path);
      }
    },
    [visible, visibleKeys, select, toggleSelect, rangeSelect, kind],
  );
  // Drag-out: a press that travels past the threshold becomes a native OS
  // file drag. Paths resolve lazily AT the threshold — the full selection when
  // the pressed cell is part of it, else just that cell. Under the threshold
  // the press stays a plain click/select.
  const onCellDragOut = useCallback(
    (index: number, e: MouseEvent<HTMLDivElement>) => {
      const file = visible[index];
      if (!file) return;
      armDragOut(e, () => {
        const sel = useLibraryStore.getState().tabs[kind].selectedPaths;
        if (sel.has(file.path)) {
          const paths = selectionFilePaths(sel, visible);
          if (paths.length > 0) return paths;
        }
        return [file.path];
      });
    },
    [visible, kind],
  );
  const onCellContextMenu = useCallback(
    (index: number, e: MouseEvent<HTMLDivElement>) => {
      const file = visible[index];
      if (!file) return;
      // Explorer convention: right-click inside the selection keeps it (the
      // menu acts on all of it); outside, collapse to the clicked cell first.
      if (!useLibraryStore.getState().tabs[kind].selectedPaths.has(file.path)) {
        select(kind, index, file.path);
      }
      const sel = useLibraryStore.getState().tabs[kind].selectedPaths;
      const paths = selectionFilePaths(sel, visible);
      setMenu({
        x: e.clientX,
        y: e.clientY,
        file,
        paths: paths.length > 0 ? paths : [file.path],
        count: sel.size,
      });
    },
    [visible, select, kind],
  );

  // Grouped view: selection is keyed by the item's own key (a material has no
  // single path), and thumbs are requested for each visible material's members.
  const onGroupSelect = useCallback(
    (index: number, e: MouseEvent<HTMLDivElement>) => {
      const it = grouped?.[index];
      if (it === undefined) return;
      if (e.shiftKey) {
        rangeSelect(kind, index, it.key, visibleKeys);
      } else if (e.ctrlKey || e.metaKey) {
        toggleSelect(kind, index, it.key);
      } else {
        select(kind, index, it.key);
      }
    },
    [grouped, visibleKeys, select, toggleSelect, rangeSelect, kind],
  );
  // Grouped twin of onCellDragOut: a MaterialCell drags every member map.
  const onGroupDragOut = useCallback(
    (index: number, e: MouseEvent<HTMLDivElement>) => {
      const it = grouped?.[index];
      if (it === undefined) return;
      armDragOut(e, () => {
        const sel = useLibraryStore.getState().tabs[kind].selectedPaths;
        if (sel.has(it.key)) {
          const paths = selectionFilePaths(sel, visible, grouped ?? undefined);
          if (paths.length > 0) return paths;
        }
        return it.kind === "material"
          ? it.material.members.map((m) => m.file.path)
          : [it.file.path];
      });
    },
    [grouped, visible, kind],
  );
  const onGroupContextMenu = useCallback(
    (index: number, e: MouseEvent<HTMLDivElement>) => {
      const it = grouped?.[index];
      if (it === undefined) return;
      const file = it.kind === "material" ? it.material.members[0]!.file : it.file;
      if (!useLibraryStore.getState().tabs[kind].selectedPaths.has(it.key)) {
        select(kind, index, it.key);
      }
      const sel = useLibraryStore.getState().tabs[kind].selectedPaths;
      const paths = selectionFilePaths(sel, visible, grouped ?? undefined);
      setMenu({
        x: e.clientX,
        y: e.clientY,
        file,
        paths: paths.length > 0 ? paths : [file.path],
        count: sel.size,
      });
    },
    [grouped, visible, select, kind],
  );
  const onGroupedRange = useCallback(
    (start: number, end: number) => {
      if (grouped === null) return;
      // Map the material window back onto flat file indices for the thumb
      // request hook, which knows nothing about grouping.
      const paths = new Set<string>();
      for (let i = start; i < end; i++) {
        const it = grouped[i];
        if (it === undefined) continue;
        if (it.kind === "material") {
          const face = it.material.channels.get("baseColor") ?? it.material.members[0]!;
          paths.add(face.file.path);
        } else {
          paths.add(it.file.path);
        }
      }
      let lo = Infinity;
      let hi = -1;
      for (let i = 0; i < visible.length; i++) {
        if (!paths.has(visible[i]!.path)) continue;
        lo = Math.min(lo, i);
        hi = Math.max(hi, i);
      }
      if (hi >= 0) onVisibleRange(lo, hi + 1);
    },
    [grouped, visible, onVisibleRange],
  );

  // Every kind renders its thumbnail as an <img> over thumb://, textures
  // included. The shared WebGL canvas (grid/ThumbGLOverlay) is off.
  //
  // WHY, since the overlay is the faster path on paper: it paints into a canvas
  // that is a SIBLING of the scroller, not a child of it (see AssetGrid). The
  // compositor therefore scrolls the cells but not the thumbnails, and JS has to
  // re-measure every cell each frame and repaint the canvas to match — which it
  // cannot do ahead of the compositor. Measured over an identical 3'273 px
  // scroll, 73-76% of frames were showing the PREVIOUS paint slid into place by
  // the overlay's translateY compensation, and a main-thread stall dragged the
  // thumbnails up to 269 px away from their own frames before snapping back.
  //
  // Frame pacing was not the problem — the overlay actually paced better than
  // this path (p90 7.8 ms vs 12 ms, no dropped frames). The jitter is that
  // desync: an <img> shares one compositor layer with its frame and badges, so
  // a stall freezes the cell whole instead of tearing it apart. Delivery cost is
  // close enough not to outweigh that: thumb:// PNG plus the browser decode
  // measured 3.76 ms per cell against tex:// RGBA at 3.00 ms.
  //
  // Flip this back to `kind === "texture" && hasWebGL2()` once the canvas lives
  // INSIDE the scroller (positioned in content coordinates, sized to viewport +
  // margin, repainted only when the scroll passes that margin) so the compositor
  // carries it and the per-frame re-measure disappears.
  const glThumbs = false;

  let content: ReactElement;
  if (scanning && !anyFiles) {
    content = (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 text-dim">
        <Loader2 size={22} className="animate-spin text-accent" />
        <p className="text-xs">Scanning folders…</p>
      </div>
    );
  } else if (visible.length === 0 && tab.viewMode === "grid") {
    content = (
      <EmptyState
        anyFiles={anyFiles}
        hasFilters={activeFilterCount(kind, tab) > 0}
        onClearFilters={() => clearFilters(kind)}
      />
    );
  } else if (grouped !== null && tab.viewMode === "grid") {
    // Grouped textures: thumbnail requests still key off the FLAT file list,
    // so the range the grid reports (over materials) can't drive them. Ask for
    // every visible material's face texture instead — the count is bounded by
    // the same window, just indexed differently.
    content = (
      <AssetGrid
        items={grouped}
        cellSize={tab.cellSize}
        getKey={(it) => it.key}
        selectedIndex={tab.selectedIndex}
        onSelect={onGroupSelect}
        onContextMenu={onGroupContextMenu}
        onCellMouseDown={onGroupDragOut}
        onCellDoubleClick={() => previewSelection()}
        onVisibleRange={onGroupedRange}
        glThumbs={glThumbs}
        renderCell={(it) =>
          it.kind === "material" ? (
            <MaterialCell
              material={it.material}
              selected={tab.selectedPaths.has(it.key)}
              focused={multiSelect && it.key === tab.selectedPath}
            />
          ) : (
            <TextureCell
              file={it.file}
              selected={tab.selectedPaths.has(it.key)}
              focused={multiSelect && it.key === tab.selectedPath}
              gl={glThumbs}
            />
          )
        }
      />
    );
  } else if (tab.viewMode === "grid") {
    // On the "all" tab each cell dispatches on the FILE's own kind; every other
    // tab is homogeneous, so the tab kind decides. Textures only get the WebGL
    // path on their own tab (glThumbs is texture-only); in the mixed grid they
    // fall back to the <img> path like every other cell.
    const renderCell = (f: LibFile): ReactElement => {
      const cellKind = kind === "all" ? f.kind : kind;
      const selected = tab.selectedPaths.has(f.path);
      const focused = multiSelect && f.path === tab.selectedPath;
      switch (cellKind) {
        case "audio":
          return <AudioCell file={f} selected={selected} focused={focused} />;
        case "document":
          return <DocumentCell file={f} selected={selected} focused={focused} />;
        case "video":
          return <VideoCell key={assetKey(f)} file={f} selected={selected} focused={focused} />;
        case "model":
          return <ModelCell file={f} selected={selected} focused={focused} />;
        default:
          return <TextureCell file={f} selected={selected} focused={focused} gl={glThumbs} />;
      }
    };
    content = (
      <AssetGrid
        items={visible}
        cellSize={tab.cellSize}
        getKey={(f) => f.path}
        selectedIndex={tab.selectedIndex}
        onSelect={onCellSelect}
        onContextMenu={onCellContextMenu}
        onCellMouseDown={onCellDragOut}
        onCellDoubleClick={() => previewSelection()}
        onVisibleRange={onVisibleRange}
        glThumbs={glThumbs}
        renderCell={renderCell}
      />
    );
  } else {
    content = (
      <FileList
        kind={kind}
        files={visible}
        items={grouped ?? undefined}
        onActivate={previewSelection}
      />
    );
  }

  const selectedFile = visible.find((f) => f.path === tab.selectedPath) ?? null;

  // The texture inspector works on the grid ITEM (a material or a lone file),
  // not the raw file — grouping is the whole point of the preview. A MATERIAL's
  // selectedPath is its composite grouping key (never a real file path), so it
  // resolves ONLY through grouped.find — try that FIRST, independent of
  // selectedFile (which is null for a material, since no file has that path).
  // Fall back to a lone-file item for an ungrouped texture (and the "all" tab,
  // where textures are never grouped).
  const selectedItem: TextureItem | null =
    grouped?.find((i) => i.key === tab.selectedPath) ??
    (selectedFile !== null && selectedFile.kind === "texture"
      ? { kind: "file", file: selectedFile, key: selectedFile.path }
      : null);

  return (
    <>
      <div className="flex min-h-0 flex-1">
        {/* Status bar lives INSIDE the content column so it stops at the
            inspector, not across it — the inspector runs the full height beside
            it. The resizers draw the seams to either side of it. */}
        <div className="flex min-w-0 flex-1 flex-col">
          {content}
          <StatusBar kind={kind} visibleCount={visible.length} />
        </div>
        {/* Hidden while the fullscreen preview is up: both host a WebGL
            context, and there is no reason to pay for two. Drag the handle to
            resize, just like the left sidebar; double-click resets the width. */}
        {inspectorOpen && preview === null && (
          <div
            role="separator"
            aria-orientation="vertical"
            className={clsx("sidebar-resizer", inspector.isDragging && "sidebar-resizer-active")}
            {...inspector.handleProps}
          />
        )}
        {inspectorOpen && preview === null && (
          <InspectorPanel
            kind={kind}
            selectedFile={selectedFile}
            selectedItem={selectedItem}
            preview3d={preview3d}
            onPreviewChange={patchPreview}
            onClose={toggleInspector}
            onExpand={expandSelection}
            width={inspector.width}
          />
        )}
        {/* While the fullscreen preview is up the inspector unmounts (one WebGL
            context, not two). Reserve its width with a spacer so the grid keeps
            the same column count — otherwise it reflows open then reflows back
            on Escape, snapping the scroll to a fresh row-aligned offset. */}
        {inspectorOpen && preview !== null && (
          <div aria-hidden className="shrink-0" style={{ width: inspector.width }} />
        )}
      </div>
      {preview !== null && (
        <FullscreenPreview
          file={preview}
          item={preview.kind === "texture" ? selectedItem : null}
          preview3d={preview3d}
          onPreviewChange={patchPreview}
          onNavigate={navigatePreview}
          onClose={() => setPreviewPath(null)}
        />
      )}
      {menu !== null && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          onClose={() => setMenu(null)}
          items={buildFileMenuItems({
            file: menu.file,
            paths: menu.paths,
            count: menu.count,
            removeColName,
            externalApps,
            onAddToCollection: () => setColPopup({ x: menu.x, y: menu.y, paths: menu.paths }),
          })}
        />
      )}

      {colPopup !== null && (
        <CollectionPopup
          x={colPopup.x}
          y={colPopup.y}
          paths={colPopup.paths}
          onClose={() => setColPopup(null)}
        />
      )}
    </>
  );
}
