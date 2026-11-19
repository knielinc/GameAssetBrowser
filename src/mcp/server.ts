import { listen } from "@tauri-apps/api/event";
import { mcpRespond, showInExplorer } from "../ipc/commands";
import {
  addFoldersFromPaths,
  basename,
  rescanRoots,
  removeRoot,
  useLibraryStore,
  type LibFile,
} from "../stores/libraryStore";
import { useFavoritesStore } from "../stores/favoritesStore";
import { audioVisibleRef, loadAndSelect, pausePlayback, usePlayerStore } from "../stores/playerStore";
import { shuffleSourceRef } from "../stores/shuffle";
import { switchTab } from "../stores/tabs";
import { scrollToIndexRef } from "../hooks/useKeyboardShortcuts";
import { ASSET_KINDS, REAL_ASSET_KINDS, SORT_FIELDS_BY_KIND, type AssetKind, type SortField } from "../types";
import { previewBridge } from "./bridge";

/**
 * The MCP tool catalogue and its dispatcher. Rust (src-tauri/src/mcp.rs) owns
 * the HTTP listener and forwards `tools/list` + `tools/call` here as
 * `mcp:request` events; every answer goes back through `mcp_respond`. The
 * tools are defined once, next to the code that executes them, because the
 * library, the selection, the filters and the player all live in these stores
 * — Rust keeps no file list at all.
 *
 * Tool results are text (JSON for structured answers), which is what every
 * MCP client renders. Errors thrown by a handler become `isError: true` tool
 * results rather than JSON-RPC errors: the agent should see "no such file" as
 * a result it can act on, not as a transport failure.
 */

interface JsonSchema {
  type: "object";
  properties: Record<string, unknown>;
  required?: string[];
  additionalProperties?: boolean;
}

interface Tool {
  name: string;
  title: string;
  description: string;
  inputSchema: JsonSchema;
  /** `true` for tools that only read state — advertised through annotations
   *  so a client can auto-approve them. */
  readOnly?: boolean;
  handler: (args: Record<string, unknown>) => unknown | Promise<unknown>;
}

interface McpRequestEvent {
  id: number;
  method: string;
  params: unknown;
}

const str = (v: unknown, name: string): string => {
  if (typeof v !== "string" || v === "") throw new Error(`"${name}" must be a non-empty string`);
  return v;
};
const optStr = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);
const optNum = (v: unknown, fallback: number): number =>
  typeof v === "number" && Number.isFinite(v) ? v : fallback;
const optBool = (v: unknown): boolean | undefined => (typeof v === "boolean" ? v : undefined);
const kindArg = (v: unknown, allowAll: boolean): AssetKind | undefined => {
  if (v === undefined || v === null) return undefined;
  const pool: readonly string[] = allowAll ? ASSET_KINDS : REAL_ASSET_KINDS;
  if (typeof v !== "string" || !pool.includes(v)) {
    throw new Error(`"kind" must be one of ${pool.join(", ")}`);
  }
  return v as AssetKind;
};

/** Normalized path comparison: the scanner emits OS-native paths, agents may
 *  hand back forward slashes or different casing (Windows). */
const normPath = (p: string): string => p.replace(/\//g, "\\").toLowerCase();

function findFile(path: string): LibFile {
  const files = useLibraryStore.getState().allFiles;
  const exact = files.find((f) => f.path === path);
  if (exact !== undefined) return exact;
  const n = normPath(path);
  const loose = files.find((f) => normPath(f.path) === n);
  if (loose !== undefined) return loose;
  throw new Error(`no scanned file at "${path}" (use list_files / search to get exact paths)`);
}

function describe(f: LibFile): Record<string, unknown> {
  const s = useLibraryStore.getState();
  const out: Record<string, unknown> = {
    path: f.path,
    name: f.name,
    ext: f.ext,
    kind: f.kind,
    size: f.size,
    modified: f.modified,
  };
  const d = s.durations.get(f.id);
  if (d !== undefined) out.seconds = Math.round(d * 100) / 100;
  const dm = s.dims.get(f.id);
  if (dm !== undefined) {
    out.width = dm[0];
    out.height = dm[1];
  }
  const am = s.audioMeta.get(f.id);
  if (am !== undefined) {
    if (am[0] > 0) out.sampleRate = am[0];
    if (am[1] > 0) out.channels = am[1];
    if (am[2] > 0) out.bitsPerSample = am[2];
  }
  const t = s.thumbs.get(f.id);
  if (t?.info != null && f.kind === "texture") {
    out.image = {
      hasAlpha: t.info.hasAlpha,
      grayscale: t.info.grayscale,
      normalLike: t.info.normalLike,
      bimodal: t.info.bimodal,
      meanRgb: [t.info.meanR, t.info.meanG, t.info.meanB].map((x) => Math.round(x * 1000) / 1000),
    };
  }
  if (useFavoritesStore.getState().favorites.has(f.path)) out.favorite = true;
  return out;
}

/** Wait for React to re-render the pane after a tab switch / query change,
 *  so the published visible order reflects the new state. The query is
 *  debounced 100 ms in useVisibleFiles; 180 ms covers it plus a frame. */
const settle = (ms = 180): Promise<void> => new Promise((r) => window.setTimeout(r, ms));

/** Select `file` in the tab it belongs to (switching tabs if needed) and
 *  scroll it into view. Returns whether it is in the current visible list. */
async function selectFile(file: LibFile, prefer?: AssetKind): Promise<boolean> {
  const lib = useLibraryStore.getState();
  const target: AssetKind = prefer ?? (lib.activeTab === "all" ? "all" : file.kind);
  if (lib.activeTab !== target) {
    switchTab(target);
    await settle();
  }
  const { keys } = shuffleSourceRef.current;
  const index = keys.indexOf(file.path);
  if (file.kind === "audio" && target === "audio") {
    // Behaves like clicking the row: load + (autoplay pref) play.
    loadAndSelect(file, index);
  } else {
    useLibraryStore.getState().select(target, index, file.path);
  }
  if (index >= 0) scrollToIndexRef.current?.(index);
  return index >= 0;
}

const TOOLS: Tool[] = [
  {
    name: "get_state",
    title: "App state",
    description:
      "Snapshot of the app: library roots, scan status, per-kind file counts, the active tab with its search query/sort/view, the selection, folder scopes, and the audio player state.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    readOnly: true,
    handler: () => {
      const s = useLibraryStore.getState();
      const p = usePlayerStore.getState();
      const counts: Record<string, number> = {};
      for (const k of REAL_ASSET_KINDS) counts[k] = 0;
      for (const f of s.allFiles) counts[f.kind] = (counts[f.kind] ?? 0) + 1;
      const t = s.tabs[s.activeTab];
      return {
        roots: s.roots,
        scanning: s.scanning,
        totalFiles: s.allFiles.length,
        counts,
        activeTab: s.activeTab,
        tabs: ASSET_KINDS,
        tab: {
          query: t.query,
          sortField: t.sortField,
          sortDir: t.sortDir,
          viewMode: t.viewMode,
          extFilter: [...t.extFilter],
          visibleCount: shuffleSourceRef.current.keys.length,
        },
        selection: {
          focused: t.selectedPath,
          paths: [...t.selectedPaths],
        },
        folderScopes: s.folderScopes,
        hiddenFolders: s.hiddenFolders,
        collectionScopes: s.collectionScopes,
        previewOpen: previewBridge.current?.isOpen() ?? false,
        player: {
          path: p.currentPath,
          playing: p.playing,
          volume: p.volume,
          loop: p.loop,
          speed: p.speed,
        },
      };
    },
  },
  {
    name: "list_files",
    title: "List files",
    description:
      "List scanned files, optionally narrowed by kind (audio, texture, model, document, video), a case-insensitive name substring, an extension, and/or a folder prefix. Paged with limit/offset; returns total matches. Use the returned absolute paths with the other tools.",
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: [...REAL_ASSET_KINDS] },
        query: { type: "string", description: "Case-insensitive substring of the file name." },
        ext: { type: "string", description: "Lowercase extension without the dot, e.g. \"png\"." },
        folder: { type: "string", description: "Absolute folder; only files inside it (recursively)." },
        favorites: { type: "boolean", description: "Only starred files." },
        limit: { type: "integer", minimum: 1, maximum: 500, default: 100 },
        offset: { type: "integer", minimum: 0, default: 0 },
      },
      additionalProperties: false,
    },
    readOnly: true,
    handler: (a) => {
      const kind = kindArg(a.kind, false);
      const q = optStr(a.query)?.toLowerCase();
      const ext = optStr(a.ext)?.toLowerCase().replace(/^\./, "");
      const folder = optStr(a.folder);
      const onlyFav = optBool(a.favorites) === true;
      const limit = Math.min(500, Math.max(1, Math.round(optNum(a.limit, 100))));
      const offset = Math.max(0, Math.round(optNum(a.offset, 0)));
      const folderN = folder === undefined ? undefined : normPath(folder).replace(/\\+$/, "") + "\\";
      const fav = useFavoritesStore.getState().favorites;
      const matches: LibFile[] = [];
      for (const f of useLibraryStore.getState().allFiles) {
        if (kind !== undefined && f.kind !== kind) continue;
        if (ext !== undefined && f.ext !== ext) continue;
        if (q !== undefined && !f.nameLower.includes(q)) continue;
        if (folderN !== undefined && !normPath(f.path).startsWith(folderN)) continue;
        if (onlyFav && !fav.has(f.path)) continue;
        matches.push(f);
      }
      return {
        total: matches.length,
        offset,
        files: matches.slice(offset, offset + limit).map(describe),
      };
    },
  },
  {
    name: "get_visible_files",
    title: "Visible files",
    description:
      "The files currently shown in the active tab, in display order — i.e. after the user's search, filters, folder scope and sort. Paged.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 500, default: 100 },
        offset: { type: "integer", minimum: 0, default: 0 },
      },
      additionalProperties: false,
    },
    readOnly: true,
    handler: (a) => {
      const limit = Math.min(500, Math.max(1, Math.round(optNum(a.limit, 100))));
      const offset = Math.max(0, Math.round(optNum(a.offset, 0)));
      const { files, keys } = shuffleSourceRef.current;
      return {
        tab: useLibraryStore.getState().activeTab,
        total: keys.length,
        offset,
        files: files.slice(offset, offset + limit).map(describe),
      };
    },
  },
  {
    name: "get_file",
    title: "File details",
    description: "Everything known about one scanned file: kind, size, mtime, duration, pixel size, audio format, image stats, favorite.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
      additionalProperties: false,
    },
    readOnly: true,
    handler: (a) => describe(findFile(str(a.path, "path"))),
  },
  {
    name: "switch_tab",
    title: "Switch tab",
    description: "Switch the active lens: all, audio, texture (2D), model (3D), document (Docs) or video.",
    inputSchema: {
      type: "object",
      properties: { kind: { type: "string", enum: [...ASSET_KINDS] } },
      required: ["kind"],
      additionalProperties: false,
    },
    handler: async (a) => {
      const kind = kindArg(a.kind, true)!;
      switchTab(kind);
      await settle();
      return { activeTab: kind, visibleCount: shuffleSourceRef.current.keys.length };
    },
  },
  {
    name: "search",
    title: "Search",
    description:
      "Type into the search box of a tab (the active one by default) and report how many files remain visible. An empty query clears the search.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        kind: { type: "string", enum: [...ASSET_KINDS], description: "Tab to search; defaults to the active tab." },
      },
      required: ["query"],
      additionalProperties: false,
    },
    handler: async (a) => {
      const query = typeof a.query === "string" ? a.query : "";
      const kind = kindArg(a.kind, true) ?? useLibraryStore.getState().activeTab;
      if (useLibraryStore.getState().activeTab !== kind) switchTab(kind);
      useLibraryStore.getState().setQuery(kind, query);
      await settle(220);
      return { tab: kind, query, visibleCount: shuffleSourceRef.current.keys.length };
    },
  },
  {
    name: "set_sort",
    title: "Sort",
    description: "Set the sort field and direction of a tab (active by default). Fields: name, ext, size, modified; duration on audio/video.",
    inputSchema: {
      type: "object",
      properties: {
        field: { type: "string", enum: ["name", "ext", "size", "modified", "duration"] },
        dir: { type: "string", enum: ["asc", "desc"] },
        kind: { type: "string", enum: [...ASSET_KINDS] },
      },
      required: ["field"],
      additionalProperties: false,
    },
    handler: (a) => {
      const kind = kindArg(a.kind, true) ?? useLibraryStore.getState().activeTab;
      const field = str(a.field, "field") as SortField;
      if (!(SORT_FIELDS_BY_KIND[kind] as readonly string[]).includes(field)) {
        throw new Error(`"${field}" is not a sort field on the ${kind} tab`);
      }
      const dir = a.dir === "desc" ? "desc" : "asc";
      useLibraryStore.getState().patchTab(kind, { sortField: field, sortDir: dir });
      return { tab: kind, sortField: field, sortDir: dir };
    },
  },
  {
    name: "set_view_mode",
    title: "View mode",
    description: "Grid or list for a tab (active by default).",
    inputSchema: {
      type: "object",
      properties: {
        mode: { type: "string", enum: ["grid", "list"] },
        kind: { type: "string", enum: [...ASSET_KINDS] },
      },
      required: ["mode"],
      additionalProperties: false,
    },
    handler: (a) => {
      const kind = kindArg(a.kind, true) ?? useLibraryStore.getState().activeTab;
      const mode = a.mode === "list" ? "list" : "grid";
      useLibraryStore.getState().patchTab(kind, { viewMode: mode });
      return { tab: kind, viewMode: mode };
    },
  },
  {
    name: "clear_filters",
    title: "Clear filters",
    description: "Reset every filter facet (format, favorite, ranges, …) of a tab; the search box is left alone — use search with an empty query for that.",
    inputSchema: {
      type: "object",
      properties: { kind: { type: "string", enum: [...ASSET_KINDS] } },
      additionalProperties: false,
    },
    handler: (a) => {
      const kind = kindArg(a.kind, true) ?? useLibraryStore.getState().activeTab;
      useLibraryStore.getState().clearFilters(kind);
      return { tab: kind, cleared: true };
    },
  },
  {
    name: "set_folder_scope",
    title: "Scope folders",
    description:
      "Restrict the view to these folders (any scanned folder path; empty array = whole library). Shared across tabs, like clicking folders in the sidebar.",
    inputSchema: {
      type: "object",
      properties: {
        folders: { type: "array", items: { type: "string" } },
      },
      required: ["folders"],
      additionalProperties: false,
    },
    handler: async (a) => {
      if (!Array.isArray(a.folders) || !a.folders.every((x) => typeof x === "string")) {
        throw new Error('"folders" must be an array of paths');
      }
      const folders = a.folders as string[];
      const lib = useLibraryStore.getState();
      if (folders.length === 0) {
        lib.clearScopes();
      } else {
        // Resolve each against what the tree would offer: a root, or a prefix of
        // at least one scanned file. Rejecting unknown folders keeps a typo from
        // silently emptying the view.
        const known = new Set(lib.roots);
        const resolved: string[] = [];
        for (const f of folders) {
          const want = normPath(f).replace(/\\+$/, "");
          const root = [...known].find((r) => normPath(r).replace(/\\+$/, "") === want);
          if (root !== undefined) {
            resolved.push(root);
            continue;
          }
          const hit = lib.allFiles.find((x) => normPath(x.path).startsWith(want + "\\"));
          if (hit === undefined) throw new Error(`no scanned folder at "${f}"`);
          // Take the folder's casing from the real path.
          resolved.push(hit.path.slice(0, want.length));
        }
        lib.rangeScope(resolved);
      }
      await settle();
      return { folderScopes: useLibraryStore.getState().folderScopes, visibleCount: shuffleSourceRef.current.keys.length };
    },
  },
  {
    name: "select",
    title: "Select file",
    description:
      "Select one file (switching to its tab when needed), scroll it into view, and show it in the inspector. On the Audio tab this also loads it into the player like a click would.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        tab: { type: "string", enum: [...ASSET_KINDS], description: "Select within this tab instead of the file's own." },
      },
      required: ["path"],
      additionalProperties: false,
    },
    handler: async (a) => {
      const file = findFile(str(a.path, "path"));
      const visible = await selectFile(file, kindArg(a.tab, true));
      return {
        selected: file.path,
        tab: useLibraryStore.getState().activeTab,
        visible,
        note: visible ? undefined : "selected, but hidden by the current search/filters/scope",
      };
    },
  },
  {
    name: "preview",
    title: "Fullscreen preview",
    description:
      "Open the fullscreen preview of a file (textures/materials, 3D viewport, document reader, video player, audio cover + transport). Selects it first. Call close_preview to dismiss.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
      additionalProperties: false,
    },
    handler: async (a) => {
      const file = findFile(str(a.path, "path"));
      await selectFile(file);
      await settle(60);
      const b = previewBridge.current;
      if (b === null) throw new Error("no pane is mounted (add a folder to the library first)");
      b.open(file);
      return { previewing: file.path };
    },
  },
  {
    name: "close_preview",
    title: "Close preview",
    description: "Close the fullscreen preview if one is open.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    handler: () => {
      const b = previewBridge.current;
      const was = b?.isOpen() ?? false;
      b?.close();
      return { closed: was };
    },
  },
  {
    name: "play",
    title: "Play audio",
    description: "Load an audio file into the player and start playback (selects it on the Audio tab). Without a path, resumes the loaded track.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" } },
      additionalProperties: false,
    },
    handler: async (a) => {
      const path = optStr(a.path);
      if (path === undefined) {
        const p = usePlayerStore.getState();
        if (p.currentPath === null) throw new Error("nothing is loaded; pass a path");
        if (!p.playing) p.togglePlay();
        return { playing: p.currentPath };
      }
      const file = findFile(path);
      if (file.kind !== "audio") throw new Error(`"${basename(path)}" is ${file.kind}, not audio — use preview for video`);
      if (useLibraryStore.getState().activeTab !== "audio") {
        switchTab("audio");
        await settle();
      }
      const idx = audioVisibleRef.current.findIndex((f) => f.path === file.path);
      loadAndSelect(file, idx, 0, true);
      if (idx >= 0) scrollToIndexRef.current?.(idx);
      return { playing: file.path, visible: idx >= 0 };
    },
  },
  {
    name: "pause",
    title: "Pause audio",
    description: "Pause the audio player, leaving the track loaded.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    handler: () => {
      pausePlayback();
      return { playing: false, path: usePlayerStore.getState().currentPath };
    },
  },
  {
    name: "set_favorite",
    title: "Favorite",
    description: "Star or unstar files.",
    inputSchema: {
      type: "object",
      properties: {
        paths: { type: "array", items: { type: "string" }, minItems: 1 },
        on: { type: "boolean", default: true },
      },
      required: ["paths"],
      additionalProperties: false,
    },
    handler: (a) => {
      if (!Array.isArray(a.paths) || a.paths.length === 0) throw new Error('"paths" must be a non-empty array');
      const paths = (a.paths as unknown[]).map((p) => findFile(str(p, "paths[]")).path);
      const on = optBool(a.on) ?? true;
      useFavoritesStore.getState().setFavorites(paths, on);
      return { paths, favorite: on };
    },
  },
  {
    name: "list_collections",
    title: "Collections",
    description: "The user's named collections with member counts (and members when `withPaths`).",
    inputSchema: {
      type: "object",
      properties: { withPaths: { type: "boolean", default: false } },
      additionalProperties: false,
    },
    readOnly: true,
    handler: (a) => {
      const withPaths = optBool(a.withPaths) === true;
      const fav = useFavoritesStore.getState();
      return {
        favorites: fav.favorites.size,
        collections: fav.collections.map((c) => ({
          name: c.name,
          count: c.paths.length,
          ...(withPaths ? { paths: c.paths } : {}),
        })),
      };
    },
  },
  {
    name: "add_to_collection",
    title: "Add to collection",
    description: "Add files to a named collection, creating it if needed.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        paths: { type: "array", items: { type: "string" }, minItems: 1 },
      },
      required: ["name", "paths"],
      additionalProperties: false,
    },
    handler: (a) => {
      const name = str(a.name, "name").trim();
      if (!Array.isArray(a.paths) || a.paths.length === 0) throw new Error('"paths" must be a non-empty array');
      const paths = (a.paths as unknown[]).map((p) => findFile(str(p, "paths[]")).path);
      const fav = useFavoritesStore.getState();
      if (!fav.collections.some((c) => c.name === name)) fav.addCollection(name);
      useFavoritesStore.getState().addToCollection(name, paths);
      const col = useFavoritesStore.getState().collections.find((c) => c.name === name);
      return { name, count: col?.paths.length ?? 0 };
    },
  },
  {
    name: "show_in_explorer",
    title: "Reveal in file manager",
    description: "Open the OS file manager with the file selected.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
      additionalProperties: false,
    },
    handler: async (a) => {
      const file = findFile(str(a.path, "path"));
      await showInExplorer(file.path);
      return { revealed: file.path };
    },
  },
  {
    name: "add_root",
    title: "Add library folder",
    description: "Add a folder to the library and rescan. The folder must exist on disk.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
      additionalProperties: false,
    },
    handler: async (a) => {
      const path = str(a.path, "path");
      const added = await addFoldersFromPaths([path]);
      return { roots: useLibraryStore.getState().roots, added };
    },
  },
  {
    name: "remove_root",
    title: "Remove library folder",
    description: "Remove a root folder from the library (files on disk are untouched) and rescan.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
      additionalProperties: false,
    },
    handler: (a) => {
      const path = str(a.path, "path");
      const root = useLibraryStore.getState().roots.find((r) => normPath(r) === normPath(path));
      if (root === undefined) throw new Error(`"${path}" is not a library root`);
      removeRoot(root);
      return { roots: useLibraryStore.getState().roots };
    },
  },
  {
    name: "rescan",
    title: "Rescan",
    description: "Rescan every library root now (the app also watches folders and rescans on change).",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    handler: async () => {
      await rescanRoots();
      return { scanning: true, roots: useLibraryStore.getState().roots };
    },
  },
];

const TOOL_BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

function toolList(): unknown {
  return {
    tools: TOOLS.map((t) => ({
      name: t.name,
      title: t.title,
      description: t.description,
      inputSchema: t.inputSchema,
      annotations: {
        title: t.title,
        readOnlyHint: t.readOnly === true,
        destructiveHint: t.name === "remove_root",
        openWorldHint: false,
      },
    })),
  };
}

async function toolCall(params: unknown): Promise<unknown> {
  const p = (params ?? {}) as { name?: unknown; arguments?: unknown };
  const name = typeof p.name === "string" ? p.name : "";
  const tool = TOOL_BY_NAME.get(name);
  if (tool === undefined) {
    return { error: { code: -32602, message: `unknown tool "${name}"` } };
  }
  const args =
    typeof p.arguments === "object" && p.arguments !== null && !Array.isArray(p.arguments)
      ? (p.arguments as Record<string, unknown>)
      : {};
  try {
    const result = await tool.handler(args);
    const text = typeof result === "string" ? result : JSON.stringify(result ?? null, null, 2);
    return {
      result: {
        content: [{ type: "text", text }],
        ...(typeof result === "object" && result !== null ? { structuredContent: result } : {}),
        isError: false,
      },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { result: { content: [{ type: "text", text: message }], isError: true } };
  }
}

let initialized = false;

/** Subscribe to `mcp:request` once, at module scope (main.tsx) — the same
 *  single-subscription discipline as initIpcEvents. */
export function initMcpBridge(): void {
  if (initialized) return;
  initialized = true;
  void listen<McpRequestEvent>("mcp:request", (event) => {
    const { id, method, params } = event.payload;
    void (async () => {
      let response: unknown;
      try {
        if (method === "tools/list") response = { result: toolList() };
        else if (method === "tools/call") response = await toolCall(params);
        else response = { error: { code: -32601, message: `method not found: ${method}` } };
      } catch (err) {
        response = { error: { code: -32000, message: err instanceof Error ? err.message : String(err) } };
      }
      await mcpRespond(id, response).catch((e: unknown) => console.error("[mcp] respond failed", e));
    })();
  });
}

/** The catalogue, for the settings UI. */
export function mcpToolNames(): string[] {
  return TOOLS.map((t) => t.name);
}
