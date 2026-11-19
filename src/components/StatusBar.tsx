import { useMemo, type ReactElement } from "react";
import { Loader2 } from "lucide-react";
import { activeFilterCount, basename, facetActive, useLibraryStore, type TabFilters } from "../stores/libraryStore";
import { usePlayerStore } from "../stores/playerStore";
import { useThumbProgress } from "../stores/thumbProgress";
import { useScopeCount } from "../hooks/useVisibleFiles";
import { humanSize } from "./FileRow";
import { FAVORITES_SCOPE, RECENTS_SCOPE } from "../stores/favoritesStore";
import { FILTER_FACETS_BY_KIND, NOUN, type AssetKind, type TabFilterSettings } from "../types";

/** Display name for a collection scope key in the status bar. */
function collectionScopeLabel(key: string): string {
  if (key === FAVORITES_SCOPE) return "Favorites";
  if (key === RECENTS_SCOPE) return "Recent";
  return key.slice(4); // "col:<name>"
}

const FACET_LABEL: Record<keyof TabFilterSettings, string> = {
  duration: "Length",
  modified: "Modified",
  channels: "Channel",
  material: "Material",
  res: "Resolution",
  square: "Square",
  pot: "Power of two",
  size: "File size",
  colors: "Color",
  audioChannels: "Channels",
  sampleRates: "Sample rate",
  favorite: "Favorite",
  collections: "Collections",
  excludeTerms: "Excluded",
};

/** Comma-joined active facet names for the "· filtered" tooltip. */
function facetSummary(kind: AssetKind, f: TabFilters, extFilter: ReadonlySet<string>): string {
  const labels: string[] = extFilter.size > 0 ? ["Format"] : [];
  for (const facet of FILTER_FACETS_BY_KIND[kind]) {
    if (facetActive(f[facet])) labels.push(FACET_LABEL[facet]);
  }
  return labels.join(", ");
}

export interface StatusBarProps {
  kind: AssetKind;
  visibleCount: number;
}

export default function StatusBar({ kind, visibleCount }: StatusBarProps): ReactElement {
  const folderScopes = useLibraryStore((s) => s.folderScopes);
  const collectionScopes = useLibraryStore((s) => s.collectionScopes);
  const hiddenFolders = useLibraryStore((s) => s.hiddenFolders);
  const scanning = useLibraryStore((s) => s.scanning);
  const filters = useLibraryStore((s) => s.tabs[kind].filters);
  const extFilter = useLibraryStore((s) => s.tabs[kind].extFilter);
  const currentPath = usePlayerStore((s) => s.currentPath);
  // Model thumbnails render one at a time in the webview; show how many are
  // still queued so a slow folder reads as "working", not "frozen".
  const buildingThumbs = useThumbProgress((s) => s.modelRemaining);

  // Selected asset readout (bottom-right): its file size, and for an image its
  // real resolution. Subscribing to selectedPath + thumbsVersion re-runs the
  // lookups when the selection changes or a decode lands.
  const selectedPath = useLibraryStore((s) => s.tabs[kind].selectedPath);
  useLibraryStore((s) => s.thumbsVersion);
  const selectedFile =
    selectedPath === null
      ? null
      : (useLibraryStore.getState().allFiles.find((f) => f.path === selectedPath) ?? null);
  const info =
    selectedFile !== null ? useLibraryStore.getState().thumbs.get(selectedFile.id)?.info : undefined;
  // Keyed on the SELECTED file's kind, not the tab's, so a texture selected on
  // the mixed "all" tab still shows its resolution.
  useLibraryStore((s) => s.dimsVersion);
  const videoDims =
    selectedFile?.kind === "video" ? useLibraryStore.getState().dims.get(selectedFile.id) : undefined;
  const resolution =
    selectedFile?.kind === "texture" && info != null && info.sourceWidth > 0
      ? `${info.sourceWidth.toLocaleString()} × ${info.sourceHeight.toLocaleString()}`
      : videoDims !== undefined && videoDims[0] > 0
        ? `${videoDims[0].toLocaleString()} × ${videoDims[1].toLocaleString()}`
        : null;

  // Multi-selection readout: `N selected · total size`. The size sum is one
  // pass over allFiles, memoized on the Set's identity (every selection action
  // builds a fresh Set). In the grouped texture view material keys are no file
  // paths and contribute no bytes — the count still reflects selected items.
  const selectedPaths = useLibraryStore((s) => s.tabs[kind].selectedPaths);
  const selCount = selectedPaths.size;
  const selBytes = useMemo(() => {
    if (selectedPaths.size < 2) return 0;
    let sum = 0;
    for (const f of useLibraryStore.getState().allFiles) {
      if (selectedPaths.has(f.path)) sum += f.size;
    }
    return sum;
  }, [selectedPaths]);

  // Denominator = files OF THIS KIND in the current scope (minus hidden), so
  // "N / M" reads "visible after filters / total of this kind in what I'm
  // looking at". (Per-kind here, while pruneFolders in libraryStore keeps a
  // scope alive on any-kind evidence — opposite directions on purpose: a scope
  // must survive a tab switch.)
  const scopeCount = useScopeCount(kind);

  // "in …": name the single scope (folder or collection), else how many. When
  // the selection is all folders or all collections, use that precise noun; a
  // mix uses the neutral "scopes". A trailing hidden count reminds the user why
  // some content is missing from the list.
  const scopeParts = [
    ...folderScopes.map(basename),
    ...collectionScopes.map(collectionScopeLabel),
  ];
  const scopeLabel =
    scopeParts.length === 0
      ? null
      : scopeParts.length === 1
        ? `in ${scopeParts[0]}`
        : collectionScopes.length === 0
          ? `in ${folderScopes.length} folders`
          : folderScopes.length === 0
            ? `in ${collectionScopes.length} collections`
            : `in ${scopeParts.length} scopes`;

  return (
    // border-t, not the border-x this used to carry: the vertical seams now
    // belong to the resizers either side (see .sidebar-resizer::after), while
    // the edge that had nothing was the one against the content above — and in
    // a light theme that content is the same `panel` white as this bar.
    <div className="flex h-7 shrink-0 items-center gap-3 border-t border-bg bg-panel px-3 text-[11px] text-dim">
      <span className="tabular-nums">
        {visibleCount.toLocaleString()} / {scopeCount.toLocaleString()} {NOUN[kind]}
      </span>
      {selCount > 1 && (
        <span className="tabular-nums text-text">
          {selCount.toLocaleString()} selected · {humanSize(selBytes)}
        </span>
      )}
      {activeFilterCount(kind, { filters, extFilter }) > 0 && (
        <span className="text-accent" title={facetSummary(kind, filters, extFilter)}>
          · filtered
        </span>
      )}
      {scopeLabel !== null && (
        <span className="max-w-[30%] truncate" title={scopeParts.join("\n")}>
          {scopeLabel}
        </span>
      )}
      {hiddenFolders.length > 0 && (
        <span className="text-dim" title={hiddenFolders.join("\n")}>
          {hiddenFolders.length} hidden
        </span>
      )}
      {scanning && (
        <span className="flex items-center gap-1.5 text-accent">
          <Loader2 size={11} className="animate-spin" />
          scanning…
        </span>
      )}
      {kind === "model" && buildingThumbs > 0 && (
        <span className="flex items-center gap-1.5 text-accent">
          <Loader2 size={11} className="animate-spin" />
          <span className="tabular-nums">
            building {buildingThumbs.toLocaleString()} {buildingThumbs === 1 ? "preview" : "previews"}…
          </span>
        </span>
      )}
      <span className="flex-1" />
      {currentPath !== null && (
        <span className="max-w-[35%] truncate" title={currentPath}>
          {basename(currentPath)}
        </span>
      )}
      {selectedFile !== null && (
        <span className="tabular-nums text-dim">
          {humanSize(selectedFile.size)}
          {resolution !== null && <span className="ml-3 text-text">{resolution}</span>}
        </span>
      )}
    </div>
  );
}
