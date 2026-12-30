import { listen } from "@tauri-apps/api/event";
import { confirm } from "@tauri-apps/plugin-dialog";
import { copyFiles, mcpRespond, requestThumbs, showInExplorer } from "../ipc/commands";
import { schemeBase } from "../platform";
import { groupTextures } from "../material/classify";
import { useMcpStore } from "../stores/mcpStore";
import {
  addFoldersFromPaths,
  basename,
  defaultFilters,
  rescanRoots,
  removeRoot,
  thumbInfos,
  useLibraryStore,
  type LibFile,
  type TabFilters,
} from "../stores/libraryStore";
import { useFavoritesStore } from "../stores/favoritesStore";
import { audioVisibleRef, loadAndSelect, pausePlayback, usePlayerStore } from "../stores/playerStore";
import { shuffleSourceRef } from "../stores/shuffle";
import { switchTab } from "../stores/tabs";
import { scrollToIndexRef } from "../hooks/useKeyboardShortcuts";
import {
  ASSET_KINDS,
  EXTENSIONS,
  FILTER_FACETS_BY_KIND,
  REAL_ASSET_KINDS,
  SORT_FIELDS_BY_KIND,
  thumbUrl,
  type AssetKind,
  type RangeFilter,
  type SortField,
} from "../types";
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

/** A handler may return this instead of plain data to control the MCP content
 *  blocks itself — the one way a tool hands back pixels. */
interface RawContent {
  __content: { type: "text"; text: string }[] | ({ type: "image"; data: string; mimeType: string } | { type: "text"; text: string })[];
}
const isRaw = (v: unknown): v is RawContent =>
  typeof v === "object" && v !== null && Array.isArray((v as RawContent).__content);

/** Poll `cond` until true or `ms` elapsed. */
async function waitFor(cond: () => boolean, ms: number, step = 120): Promise<boolean> {
  const end = performance.now() + ms;
  while (!cond()) {
    if (performance.now() >= end) return false;
    await new Promise((r) => window.setTimeout(r, step));
  }
  return true;
}

/** `{min,max}` argument → RangeFilter; anything else is an error, not a guess. */
function rangeArg(v: unknown, name: string): RangeFilter {
  if (v === null) return { min: null, max: null };
  if (typeof v !== "object" || Array.isArray(v)) throw new Error(`"${name}" must be {min, max} or null`);
  const o = v as { min?: unknown; max?: unknown };
  const end = (x: unknown): number | null => {
    if (x === undefined || x === null) return null;
    if (typeof x !== "number" || !Number.isFinite(x) || x < 0) throw new Error(`"${name}" ends must be non-negative numbers`);
    return x;
  };
  return { min: end(o.min), max: end(o.max) };
}

async function blobToBase64(blob: Blob): Promise<string> {
  const url = await new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(new Error("could not read image"));
    r.readAsDataURL(blob);
  });
  return url.slice(url.indexOf(",") + 1);
}

/** Longest edge of the `preview` size — enough for an agent to judge an asset,
 *  small enough not to flood its context with a 4K PNG. */
const PREVIEW_EDGE = 1024;

/** A file's image as `{data (base64), mimeType}`: the grid thumbnail (~256 px)
 *  or, for textures with `large`, a downscaled full decode. Produces the
 *  thumbnail on demand through each kind's normal pipeline when it does not
 *  exist yet. */
async function imageOf(f: LibFile, large: boolean): Promise<{ data: string; mimeType: string }> {
  const fromDataUrl = (u: string): { data: string; mimeType: string } => ({
    mimeType: u.slice(5, u.indexOf(";")),
    data: u.slice(u.indexOf(",") + 1),
  });

  if (f.kind === "texture" && large) {
    const url = `${schemeBase("preview")}/${encodeURI(f.path.replace(/\\/g, "/").replace(/^\//, ""))}?v=${f.revision}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`could not decode "${f.name}"`);
    const bmp = await createImageBitmap(await res.blob());
    try {
      const scale = Math.min(1, PREVIEW_EDGE / Math.max(bmp.width, bmp.height));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(bmp.width * scale));
      canvas.height = Math.max(1, Math.round(bmp.height * scale));
      canvas.getContext("2d")?.drawImage(bmp, 0, 0, canvas.width, canvas.height);
      return fromDataUrl(canvas.toDataURL("image/png"));
    } finally {
      bmp.close();
    }
  }

  if (f.kind === "video") {
    const { renderVideoThumb, videoThumbKey } = await import("../components/video/videoThumb");
    const t = await renderVideoThumb(videoThumbKey(f), f.path, f.revision);
    if (t.url === null) throw new Error(`no frame could be decoded from "${f.name}"`);
    return fromDataUrl(t.url);
  }
  if (f.kind === "document") {
    const { renderDocThumb, docThumbKey } = await import("../components/document/docThumb");
    const u = await renderDocThumb(docThumbKey(f), f.path, f.ext);
    if (u === null) throw new Error(`"${f.name}" has no thumbnail`);
    return fromDataUrl(u);
  }

  // texture / audio (Rust decode) and model (webview render) all land in the
  // library store's `thumbs` map as a cache key served over thumb://.
  const has = (): boolean => useLibraryStore.getState().thumbs.has(f.id);
  if (!has()) {
    if (f.kind === "model") {
      const m = await import("../model/thumbQueue");
      const hits = await m.lookupModelThumbs([f]);
      if (hits.length > 0) useLibraryStore.getState().setModelThumbs(hits);
      else {
        const off = m.onModelThumb((id, key) => useLibraryStore.getState().setModelThumbs([[id, key]]));
        m.requestModelThumbs([f]);
        await waitFor(has, 20_000);
        off();
      }
    } else {
      // A pin (supersede=false): never drops the grid's own in-flight window.
      await requestThumbs([[f.id, f.path]], false);
      await waitFor(has, 15_000);
    }
  }
  const t = useLibraryStore.getState().thumbs.get(f.id);
  if (t === undefined) throw new Error(`thumbnail for "${f.name}" is not ready (still decoding, or the format has no preview)`);
  const res = await fetch(thumbUrl(t.key));
  if (!res.ok) throw new Error(`thumbnail for "${f.name}" was evicted; try again`);
  return { mimeType: "image/png", data: await blobToBase64(await res.blob()) };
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
        minBytes: { type: "number", minimum: 0 },
        maxBytes: { type: "number", minimum: 0 },
        minSeconds: { type: "number", minimum: 0, description: "Audio/video length; files of unknown length are excluded when set." },
        maxSeconds: { type: "number", minimum: 0 },
        minEdge: { type: "number", minimum: 0, description: "Longest pixel edge (textures/video); unknown sizes excluded when set." },
        maxEdge: { type: "number", minimum: 0 },
        sort: { type: "string", enum: ["name", "size", "modified", "seconds", "pixels"], default: "name" },
        dir: { type: "string", enum: ["asc", "desc"], default: "asc" },
        limit: { type: "integer", minimum: 1, maximum: 500, default: 100 },
        offset: { type: "integer", minimum: 0, default: 0 },
      },
      additionalProperties: false,
    },
    readOnly: true,
    handler: (a) => {
      const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
      const [minB, maxB, minS, maxS, minE, maxE] = [a.minBytes, a.maxBytes, a.minSeconds, a.maxSeconds, a.minEdge, a.maxEdge].map(num);
      const lib0 = useLibraryStore.getState();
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
        if (minB !== undefined && f.size < minB) continue;
        if (maxB !== undefined && f.size > maxB) continue;
        if (minS !== undefined || maxS !== undefined) {
          const d = lib0.durations.get(f.id);
          if (d === undefined || (minS !== undefined && d < minS) || (maxS !== undefined && d > maxS)) continue;
        }
        if (minE !== undefined || maxE !== undefined) {
          const dm = lib0.dims.get(f.id);
          const e = dm === undefined ? undefined : Math.max(dm[0], dm[1]);
          if (e === undefined || (minE !== undefined && e < minE) || (maxE !== undefined && e > maxE)) continue;
        }
        matches.push(f);
      }
      const sort = optStr(a.sort) ?? "name";
      const sign = a.dir === "desc" ? -1 : 1;
      const keyOf = (f: LibFile): number | string => {
        switch (sort) {
          case "size": return f.size;
          case "modified": return f.modified;
          case "seconds": return lib0.durations.get(f.id) ?? Infinity;
          case "pixels": {
            const dm = lib0.dims.get(f.id);
            return dm === undefined ? Infinity : dm[0] * dm[1];
          }
          default: return f.nameLower;
        }
      };
      if (sort !== "name" || sign === -1) {
        matches.sort((x, y) => {
          const p = keyOf(x);
          const q = keyOf(y);
          return sign * (p < q ? -1 : p > q ? 1 : 0);
        });
      } else {
        matches.sort((x, y) => (x.nameLower < y.nameLower ? -1 : x.nameLower > y.nameLower ? 1 : 0));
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
    name: "get_thumbnail",
    title: "See a file",
    description:
      "Return an image of a file so you can actually look at it: the grid thumbnail (~256 px) for a texture, 3D model render, audio cover/waveform, document first page or video poster frame. For textures, size \"preview\" returns the real image downscaled to 1024 px on its longest edge. Generated on demand if not cached yet.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        size: { type: "string", enum: ["thumb", "preview"], default: "thumb" },
      },
      required: ["path"],
      additionalProperties: false,
    },
    readOnly: true,
    handler: async (a) => {
      const f = findFile(str(a.path, "path"));
      const img = await imageOf(f, a.size === "preview");
      const out: RawContent = {
        __content: [
          { type: "image", data: img.data, mimeType: img.mimeType },
          { type: "text", text: JSON.stringify(describe(f)) },
        ],
      };
      return out;
    },
  },
  {
    name: "list_materials",
    title: "PBR materials",
    description:
      "Texture files grouped into PBR materials the way the 2D tab groups them: each material lists which file fills which channel (baseColor, normal, roughness, metallic, ao, height, emissive, opacity, packed ORM, …). Optionally narrowed by folder and name substring. Use this instead of guessing channels from file names.",
    inputSchema: {
      type: "object",
      properties: {
        folder: { type: "string", description: "Absolute folder; only textures inside it (recursively)." },
        query: { type: "string", description: "Case-insensitive substring of the material name." },
        limit: { type: "integer", minimum: 1, maximum: 200, default: 50 },
        offset: { type: "integer", minimum: 0, default: 0 },
      },
      additionalProperties: false,
    },
    readOnly: true,
    handler: (a) => {
      const folder = optStr(a.folder);
      const q = optStr(a.query)?.toLowerCase();
      const limit = Math.min(200, Math.max(1, Math.round(optNum(a.limit, 50))));
      const offset = Math.max(0, Math.round(optNum(a.offset, 0)));
      const folderN = folder === undefined ? undefined : normPath(folder).replace(/\\+$/, "") + "\\";
      const textures = useLibraryStore
        .getState()
        .allFiles.filter(
          (f) => f.kind === "texture" && (folderN === undefined || normPath(f.path).startsWith(folderN)),
        );
      const mats = [];
      for (const it of groupTextures(textures, thumbInfos())) {
        if (it.kind !== "material") continue;
        const m = it.material;
        if (q !== undefined && !m.display.toLowerCase().includes(q)) continue;
        mats.push({
          name: m.display,
          folder: m.dir,
          confidence: Math.round(m.confidence * 100) / 100,
          ...(m.convention !== undefined ? { normalConvention: m.convention } : {}),
          channels: Object.fromEntries([...m.channels].map(([ch, mem]) => [ch, mem.file.path])),
          ...(m.variants.length > 0
            ? { variants: m.variants.map((v) => ({ channel: v.channel, path: v.file.path })) }
            : {}),
        });
      }
      return { total: mats.length, offset, materials: mats.slice(offset, offset + limit) };
    },
  },
  {
    name: "wait_for_scan",
    title: "Wait for scan",
    description:
      "Block until the library scan in progress (after add_root, remove_root or rescan) has finished, up to 50 s. Returns the file counts.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    readOnly: true,
    handler: async () => {
      // A scan requested a moment ago may not have raised the flag yet.
      await new Promise((r) => window.setTimeout(r, 150));
      const done = await waitFor(() => !useLibraryStore.getState().scanning, 50_000, 200);
      const s = useLibraryStore.getState();
      const counts: Record<string, number> = {};
      for (const k of REAL_ASSET_KINDS) counts[k] = 0;
      for (const f of s.allFiles) counts[f.kind] = (counts[f.kind] ?? 0) + 1;
      return { finished: done, totalFiles: s.allFiles.length, counts };
    },
  },
  {
    name: "set_filters",
    title: "Filter",
    description:
      "Set filter facets on a tab (active by default), like the Filter popup. Only the facets you pass change; pass null to clear one. exts: file extensions. favorite: starred only. duration {min,max} in seconds (audio, video). size {min,max} in MB (model, document, video). res {min,max} in px on the longest edge (texture, video). modified {min,max} in unix seconds. excludeTerms: hide names containing any term. A facet that does not exist on the tab is an error.",
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: [...ASSET_KINDS] },
        exts: { type: ["array", "null"], items: { type: "string" } },
        favorite: { type: ["boolean", "null"] },
        duration: { type: ["object", "null"], properties: { min: { type: ["number", "null"] }, max: { type: ["number", "null"] } } },
        size: { type: ["object", "null"], properties: { min: { type: ["number", "null"] }, max: { type: ["number", "null"] } } },
        res: { type: ["object", "null"], properties: { min: { type: ["number", "null"] }, max: { type: ["number", "null"] } } },
        modified: { type: ["object", "null"], properties: { min: { type: ["number", "null"] }, max: { type: ["number", "null"] } } },
        excludeTerms: { type: ["array", "null"], items: { type: "string" } },
      },
      additionalProperties: false,
    },
    handler: async (a) => {
      const kind = kindArg(a.kind, true) ?? useLibraryStore.getState().activeTab;
      const allowed = FILTER_FACETS_BY_KIND[kind] as readonly string[];
      const tab = useLibraryStore.getState().tabs[kind];
      const filters: TabFilters = { ...tab.filters };
      let extFilter = tab.extFilter;
      const need = (facet: string): void => {
        if (!allowed.includes(facet)) throw new Error(`the ${kind} tab has no "${facet}" filter (it has: ${allowed.join(", ")})`);
      };
      if ("exts" in a) {
        const list = a.exts === null ? [] : a.exts;
        if (!Array.isArray(list)) throw new Error('"exts" must be an array or null');
        const exts = list.map((e) => String(e).toLowerCase().replace(/^\./, ""));
        const bad = exts.filter((e) => !EXTENSIONS[kind].includes(e));
        if (bad.length > 0) throw new Error(`not ${kind} extensions: ${bad.join(", ")}`);
        extFilter = new Set(exts);
      }
      if ("favorite" in a) {
        need("favorite");
        filters.favorite = a.favorite === true;
      }
      for (const facet of ["duration", "size", "res", "modified"] as const) {
        if (!(facet in a)) continue;
        need(facet);
        const r = rangeArg(a[facet], facet);
        filters[facet] =
          facet === "res" || facet === "modified"
            ? { min: r.min === null ? null : Math.round(r.min), max: r.max === null ? null : Math.round(r.max) }
            : r;
      }
      if ("excludeTerms" in a) {
        need("excludeTerms");
        const list = a.excludeTerms === null ? [] : a.excludeTerms;
        if (!Array.isArray(list)) throw new Error('"excludeTerms" must be an array or null');
        filters.excludeTerms = new Set(list.map((t) => String(t).trim().toLowerCase()).filter(Boolean));
      }
      if (useLibraryStore.getState().activeTab !== kind) switchTab(kind);
      useLibraryStore.getState().patchTab(kind, { filters, extFilter });
      await settle();
      const d = defaultFilters();
      const active = allowed.filter((f) => JSON.stringify(filters[f as keyof TabFilters], setJson) !== JSON.stringify(d[f as keyof TabFilters], setJson));
      return {
        tab: kind,
        activeFacets: [...(extFilter.size > 0 ? ["exts"] : []), ...active],
        visibleCount: shuffleSourceRef.current.keys.length,
      };
    },
  },
  {
    name: "copy_to_folder",
    title: "Copy files to a folder",
    description:
      "Copy library files into an existing folder on disk — for importing picked assets into a project. Never overwrites: a file whose name already exists there is reported as skipped. Disabled unless the user enabled file copying in Settings → Agent access.",
    inputSchema: {
      type: "object",
      properties: {
        paths: { type: "array", items: { type: "string" }, minItems: 1 },
        dest: { type: "string", description: "Absolute path of an existing destination folder." },
      },
      required: ["paths", "dest"],
      additionalProperties: false,
    },
    handler: async (a) => {
      if (!useMcpStore.getState().allowCopy) {
        throw new Error("file copying is turned off — the user can allow it in Settings → Agent access");
      }
      if (!Array.isArray(a.paths) || a.paths.length === 0) throw new Error('"paths" must be a non-empty array');
      const paths = (a.paths as unknown[]).map((p) => findFile(str(p, "paths[]")).path);
      const [copied, skipped] = await copyFiles(paths, str(a.dest, "dest"));
      return { copied, skippedExisting: skipped };
    },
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
    handler: async (a) => {
      const path = str(a.path, "path");
      const root = useLibraryStore.getState().roots.find((r) => normPath(r) === normPath(path));
      if (root === undefined) throw new Error(`"${path}" is not a library root`);
      // The one tool that takes something away from the user's setup, so the
      // user confirms it — the agent's say-so is not enough.
      const ok = await confirm(`An agent wants to remove this folder from the library:\n\n${root}\n\nFiles on disk are not touched.`, {
        title: "Remove library folder?",
        kind: "warning",
      });
      if (!ok) throw new Error("the user declined to remove that folder");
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

/** JSON replacer that makes Sets comparable (they stringify as `{}`). */
function setJson(_k: string, v: unknown): unknown {
  return v instanceof Set ? [...v].sort() : v;
}

/** Whether the current settings let an agent call `t`. Exported for the test
 *  and the settings modal, so the UI's list is the dispatcher's list. */
export function toolAllowed(t: { name: string; readOnly?: boolean }, readOnly: boolean, allowCopy: boolean): boolean {
  if (readOnly && t.readOnly !== true) return false;
  if (t.name === "copy_to_folder" && !allowCopy) return false;
  return true;
}

function offeredTools(): Tool[] {
  const { readOnly, allowCopy } = useMcpStore.getState();
  return TOOLS.filter((t) => toolAllowed(t, readOnly, allowCopy));
}

function toolList(): unknown {
  return {
    tools: offeredTools().map((t) => ({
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
  const mcp = useMcpStore.getState();
  const logArgs = JSON.stringify(args).slice(0, 200);
  const fail = (message: string): unknown => {
    useMcpStore.getState().record({ ts: Date.now(), tool: name, args: logArgs, ok: false, error: message });
    return { result: { content: [{ type: "text", text: message }], isError: true } };
  };
  // Enforced here, not only by hiding the tool from tools/list: a client that
  // cached the catalogue before the user flipped the switch must still be told no.
  if (!toolAllowed(tool, mcp.readOnly, mcp.allowCopy)) {
    return fail(
      mcp.readOnly && tool.readOnly !== true
        ? `"${name}" is unavailable: agent access is in read-only mode`
        : `"${name}" is turned off in Settings → Agent access`,
    );
  }
  try {
    const result = await tool.handler(args);
    useMcpStore.getState().record({ ts: Date.now(), tool: name, args: logArgs, ok: true });
    if (isRaw(result)) return { result: { content: result.__content, isError: false } };
    const text = typeof result === "string" ? result : JSON.stringify(result ?? null, null, 2);
    return {
      result: {
        content: [{ type: "text", text }],
        ...(typeof result === "object" && result !== null ? { structuredContent: result } : {}),
        isError: false,
      },
    };
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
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

/** The catalogue, for the settings UI: every tool, with whether it only reads. */
export function mcpTools(): { name: string; readOnly: boolean }[] {
  return TOOLS.map((t) => ({ name: t.name, readOnly: t.readOnly === true }));
}
