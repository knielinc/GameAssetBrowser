import { load, type Store } from "@tauri-apps/plugin-store";
import { save, open } from "@tauri-apps/plugin-dialog";
import {
  ASSET_KINDS,
  AUDIO_CHANNEL_GROUPS,
  CHANNEL_GROUPS,
  COLOR_BUCKETS,
  EXTENSIONS,
  FILTER_FACETS_BY_KIND,
  SAMPLE_RATE_BUCKETS,
  SORT_FIELDS_BY_KIND,
  emptyRange,
  type AssetKind,
  type AtlasChoiceSettings,
  type AudioChannelGroup,
  type ChannelGroup,
  type ColorBucket,
  type SampleRateBucket,
  type CollectionSettings,
  type ExternalAppSettings,
  type McpSettings,
  type RecentSettings,
  type RangeFilter,
  type Settings,
  type SortDir,
  type SortField,
  type TabFilterSettings,
  type TabSettings,
  type ViewMode,
} from "../types";
import {
  playerSetLoop,
  playerSetVolume,
  settingsExport,
  settingsImport,
  settingsStorePath,
} from "../ipc/commands";
import { defaultTabs, rescanRoots, useLibraryStore, type TabState } from "./libraryStore";
import { useAtlasStore } from "./atlasStore";
import { useExternalAppsStore } from "./externalApps";
import { RECENTS_CAP, useFavoritesStore } from "./favoritesStore";
import { usePlayerStore } from "./playerStore";
import { MCP_DEFAULT_PORT, newMcpToken, useMcpStore } from "./mcpStore";

function defaultFilterSettings(): TabFilterSettings {
  return {
    duration: emptyRange(),
    modified: emptyRange(),
    channels: [],
    material: false,
    res: emptyRange(),
    square: false,
    pot: false,
    size: emptyRange(),
    colors: [],
    audioChannels: [],
    sampleRates: [],
    favorite: false,
    collections: [],
    excludeTerms: [],
  };
}

function defaultTabSettings(kind: AssetKind): TabSettings {
  return {
    sortField: "name",
    sortDir: "asc",
    extFilter: [],
    viewMode: kind === "audio" || kind === "document" ? "list" : "grid",
    cellSize: 132,
    groupMaterials: true,
    filters: defaultFilterSettings(),
  };
}

export const DEFAULT_SETTINGS: Settings = {
  version: 2,
  roots: [],
  volume: 0.8,
  loop: false,
  autoplay: true,
  autoAdvance: false,
  shuffle: false,
  activeTab: "all",
  tabs: {
    all: defaultTabSettings("all"),
    audio: defaultTabSettings("audio"),
    texture: defaultTabSettings("texture"),
    model: defaultTabSettings("model"),
    document: defaultTabSettings("document"),
    video: defaultTabSettings("video"),
  },
  folderScopes: [],
  hiddenFolders: [],
  nestedFolders: true,
  atlases: {},
  favorites: [],
  collections: [],
  recents: [],
  externalApps: [],
  // Token is empty here on purpose: DEFAULT_SETTINGS is a module constant and
  // must stay deterministic; sanitize() mints a real one when none is stored.
  mcp: { enabled: false, port: MCP_DEFAULT_PORT, token: "", readOnly: false, allowCopy: false },
};

const SORT_DIRS: readonly SortDir[] = ["asc", "desc"];
const VIEW_MODES: readonly ViewMode[] = ["list", "grid"];
export const MIN_CELL = 96;
export const MAX_CELL = 220;

let storeHandle: Store | null = null;
let saveTimer: number | undefined;
let subscribed = false;

/** The v1 (SoundPreviewer) on-disk shape. Keep this type forever — it is the
 *  only record of what an un-versioned settings.json looked like. */
interface SettingsV1 {
  roots?: unknown;
  volume?: unknown;
  loop?: unknown;
  autoplay?: unknown;
  sortField?: unknown;
  sortDir?: unknown;
  extFilter?: unknown;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const strArray = (v: unknown, fallback: string[]): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [...fallback];

const bool = (v: unknown, fallback: boolean): boolean => (typeof v === "boolean" ? v : fallback);

function oneOf<T extends string>(v: unknown, allowed: readonly T[], fallback: T): T {
  return typeof v === "string" && (allowed as readonly string[]).includes(v) ? (v as T) : fallback;
}

function clampNum(v: unknown, lo: number, hi: number, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : fallback;
}

/** One non-negative finite number or null — never NaN/Infinity into state. */
const rangeEnd = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;

/** Old persisted bucket ARRAYS fail isObj and degrade to the empty range —
 *  the no-migration path for pre-range settings.json files. Note min > max is
 *  persisted as-is: the empty result is the feedback, never swap/error. */
const sanitizeRange = (raw: unknown): RangeFilter =>
  isObj(raw) ? { min: rangeEnd(raw.min), max: rangeEnd(raw.max) } : emptyRange();

/** Resolution is integral pixels; round rather than reject. */
const intRange = (r: RangeFilter): RangeFilter => ({
  min: r.min === null ? null : Math.round(r.min),
  max: r.max === null ? null : Math.round(r.max),
});

function sanitizeFilters(kind: AssetKind, raw: unknown): TabFilterSettings {
  const d = defaultFilterSettings();
  if (!isObj(raw)) return d; // absent in every pre-feature settings.json
  const pick = <T extends string>(v: unknown, allowed: readonly T[]): T[] =>
    [...new Set(strArray(v, []).filter((x): x is T => (allowed as readonly string[]).includes(x)))];
  const f: TabFilterSettings = {
    duration: sanitizeRange(raw.duration),
    // Unix seconds, whole numbers. The pre-range `modifiedDays` preset key is
    // simply ignored — absent → empty range, the no-migration path.
    modified: intRange(sanitizeRange(raw.modified)),
    channels: pick(raw.channels, CHANNEL_GROUPS),
    // Older files persisted an array or an enum string here — bool() rejects
    // both → off, the usual no-migration degradation.
    material: bool(raw.material, false),
    res: intRange(sanitizeRange(raw.res)),
    square: bool(raw.square, false),
    pot: bool(raw.pot, false),
    size: sanitizeRange(raw.size),
    colors: pick(raw.colors, COLOR_BUCKETS),
    audioChannels: pick(raw.audioChannels, AUDIO_CHANNEL_GROUPS),
    sampleRates: pick(raw.sampleRates, SAMPLE_RATE_BUCKETS),
    favorite: bool(raw.favorite, false),
    // Dynamic vocabulary (collection names) — no table to validate against, so
    // just take the strings, deduped. A name whose collection no longer exists
    // simply matches nothing until it's cleared; onCollectionRenamed prunes the
    // live ones on rename/delete.
    collections: [...new Set(strArray(raw.collections, []))],
    // Free-text terms — normalize to trimmed lowercase (so they compare
    // directly against nameLower) and dedupe. Same no-table path as collections.
    excludeTerms: [
      ...new Set(strArray(raw.excludeTerms, []).map((s) => s.trim().toLowerCase()).filter(Boolean)),
    ],
  };
  // The sortField gate, generalized: a texture-only facet that somehow landed
  // in the audio tab's settings degrades to off, never to an invisible
  // constraint.
  for (const k of Object.keys(f) as (keyof TabFilterSettings)[]) {
    if (!(FILTER_FACETS_BY_KIND[kind] as readonly string[]).includes(k)) {
      (f as Record<keyof TabFilterSettings, unknown>)[k] = d[k];
    }
  }
  return f;
}

function sanitizeTab(kind: AssetKind, raw: unknown): TabSettings {
  const d = defaultTabSettings(kind);
  if (!isObj(raw)) return d;
  return {
    // Gated per kind: a persisted `duration` sort on the texture tab (however
    // it got there) degrades to name rather than sorting by a field that has
    // no values.
    sortField: oneOf<SortField>(raw.sortField, SORT_FIELDS_BY_KIND[kind], d.sortField),
    sortDir: oneOf<SortDir>(raw.sortDir, SORT_DIRS, d.sortDir),
    extFilter: strArray(raw.extFilter, d.extFilter).filter((e) => EXTENSIONS[kind].includes(e)),
    viewMode: oneOf<ViewMode>(raw.viewMode, VIEW_MODES, d.viewMode),
    cellSize: Math.round(clampNum(raw.cellSize, MIN_CELL, MAX_CELL, d.cellSize)),
    groupMaterials: bool(raw.groupMaterials, d.groupMaterials),
    filters: sanitizeFilters(kind, raw.filters),
  };
}

/** v1 had one sort/filter at the top level. Those were audio's — everything
 *  scanned back then was audio — so they upgrade into the audio tab. */
function upgradeV1(old: SettingsV1): Record<string, unknown> {
  return {
    roots: old.roots,
    volume: old.volume,
    loop: old.loop,
    autoplay: old.autoplay,
    activeTab: "audio",
    tabs: {
      all: defaultTabSettings("all"),
      audio: {
        ...defaultTabSettings("audio"),
        sortField: old.sortField,
        sortDir: old.sortDir,
        extFilter: old.extFilter,
      },
      texture: defaultTabSettings("texture"),
      model: defaultTabSettings("model"),
      document: defaultTabSettings("document"),
      video: defaultTabSettings("video"),
    },
  };
}

/**
 * Total by construction: never throws, always returns a complete valid
 * Settings. A corrupt or half-written settings.json must degrade to defaults,
 * never crash startup.
 */
export function sanitize(raw: unknown): Settings {
  if (!isObj(raw)) return structuredClone(DEFAULT_SETTINGS);
  const v2 = raw.version === 2 ? raw : upgradeV1(raw as SettingsV1);
  const tabs = isObj(v2.tabs) ? v2.tabs : {};
  const d = DEFAULT_SETTINGS;
  return {
    version: 2,
    roots: strArray(v2.roots, d.roots),
    volume: clampNum(v2.volume, 0, 1, d.volume),
    loop: bool(v2.loop, d.loop),
    autoplay: bool(v2.autoplay, d.autoplay),
    // Absent pre-feature → off, the no-migration path.
    autoAdvance: bool(v2.autoAdvance, d.autoAdvance),
    shuffle: bool(v2.shuffle, d.shuffle),
    activeTab: oneOf<AssetKind>(v2.activeTab, ASSET_KINDS, d.activeTab),
    tabs: {
      all: sanitizeTab("all", tabs.all),
      audio: sanitizeTab("audio", tabs.audio),
      texture: sanitizeTab("texture", tabs.texture),
      model: sanitizeTab("model", tabs.model),
      document: sanitizeTab("document", tabs.document),
      video: sanitizeTab("video", tabs.video),
    },
    // Absent in files written before this feature → default to empty. Stale
    // entries (folders since deleted) are pruned after the next scan by
    // finishScan, not here — this stays a pure structural sanitizer.
    folderScopes: strArray(v2.folderScopes, d.folderScopes),
    hiddenFolders: strArray(v2.hiddenFolders, d.hiddenFolders),
    nestedFolders: bool(v2.nestedFolders, d.nestedFolders),
    atlases: sanitizeAtlases(v2.atlases),
    // Absent pre-feature → empty; malformed entries drop, the file never
    // crashes startup. Stale paths (files since deleted) are NOT pruned —
    // a favorite must survive an unplugged external drive.
    favorites: [...new Set(strArray(v2.favorites, d.favorites))],
    collections: sanitizeCollections(v2.collections),
    recents: sanitizeRecents(v2.recents),
    externalApps: sanitizeExternalApps(v2.externalApps),
    mcp: sanitizeMcp(v2.mcp),
  };
}

/** Off unless the file says on; port clamped to the unprivileged range; a
 *  missing/short token is replaced by a fresh one, so the UI always has a
 *  real secret to show and the Rust side's length check never trips. */
function sanitizeMcp(raw: unknown): McpSettings {
  const d = DEFAULT_SETTINGS.mcp;
  const r = isObj(raw) ? raw : {};
  const token =
    typeof r.token === "string" && /^[0-9a-f]{32,}$/i.test(r.token) ? r.token : newMcpToken();
  return {
    enabled: bool(r.enabled, d.enabled),
    port: Math.round(clampNum(r.port, 1024, 65535, d.port)),
    token,
    readOnly: bool(r.readOnly, d.readOnly),
    allowCopy: bool(r.allowCopy, d.allowCopy),
  };
}

/** Entries need a valid kind, a non-empty name, and a non-empty exe path —
 *  anything else is dropped, the sanitizer stays total. `exts` is optional; an
 *  absent/empty list means the entry applies to every file of its kind. */
function sanitizeExternalApps(raw: unknown): ExternalAppSettings[] {
  if (!Array.isArray(raw)) return [];
  const out: ExternalAppSettings[] = [];
  for (const v of raw) {
    if (!isObj(v)) continue;
    if (typeof v.kind !== "string" || !(ASSET_KINDS as readonly string[]).includes(v.kind)) continue;
    if (typeof v.name !== "string" || v.name.trim() === "") continue;
    if (typeof v.exe !== "string" || v.exe === "") continue;
    const kind = v.kind as AssetKind;
    // Keep only real extensions of this kind, lowercased and dot-stripped; drop
    // the field entirely when nothing survives so the entry matches all files.
    const allowed = new Set<string>(EXTENSIONS[kind]);
    const exts = strArray(v.exts, [])
      .map((e) => e.toLowerCase().replace(/^\./, ""))
      .filter((e) => allowed.has(e));
    const app: ExternalAppSettings = { kind, name: v.name, exe: v.exe };
    if (exts.length > 0) app.exts = [...new Set(exts)];
    out.push(app);
  }
  return out;
}

/** Entries need a non-empty string name (deduped, first wins) and a string
 *  array of paths — anything else is dropped, the sanitizer stays total. */
function sanitizeCollections(raw: unknown): CollectionSettings[] {
  if (!Array.isArray(raw)) return [];
  const out: CollectionSettings[] = [];
  const seen = new Set<string>();
  for (const v of raw) {
    if (!isObj(v)) continue;
    if (typeof v.name !== "string" || v.name.trim() === "") continue;
    if (seen.has(v.name)) continue;
    seen.add(v.name);
    out.push({ name: v.name, paths: [...new Set(strArray(v.paths, []))] });
  }
  return out;
}

/** Entries need a non-empty path and a finite ts; deduped by path (first =
 *  most recent wins, matching the store's most-recent-first order), capped. */
function sanitizeRecents(raw: unknown): RecentSettings[] {
  if (!Array.isArray(raw)) return [];
  const out: RecentSettings[] = [];
  const seen = new Set<string>();
  for (const v of raw) {
    if (!isObj(v)) continue;
    if (typeof v.path !== "string" || v.path === "") continue;
    if (typeof v.ts !== "number" || !Number.isFinite(v.ts)) continue;
    if (seen.has(v.path)) continue;
    seen.add(v.path);
    out.push({ path: v.path, ts: Math.round(v.ts) });
    if (out.length >= RECENTS_CAP) break;
  }
  return out;
}

/** Keys are absolute paths, values {path, flipY}. Anything malformed is
 *  dropped rather than crashing startup — the sanitizer stays total. */
function sanitizeAtlases(raw: unknown): Record<string, AtlasChoiceSettings> {
  if (!isObj(raw)) return {};
  const out: Record<string, AtlasChoiceSettings> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!isObj(v)) continue;
    if (typeof v.path !== "string" || v.path === "") continue;
    out[k.toLowerCase()] = { path: v.path, flipY: bool(v.flipY, false) };
  }
  return out;
}

function tabToSettings(t: TabState): TabSettings {
  return {
    sortField: t.sortField,
    sortDir: t.sortDir,
    extFilter: [...t.extFilter],
    viewMode: t.viewMode,
    cellSize: t.cellSize,
    groupMaterials: t.groupMaterials,
    filters: {
      ...t.filters,
      duration: { ...t.filters.duration },
      modified: { ...t.filters.modified },
      channels: [...t.filters.channels],
      res: { ...t.filters.res },
      size: { ...t.filters.size },
      colors: [...t.filters.colors],
      audioChannels: [...t.filters.audioChannels],
      sampleRates: [...t.filters.sampleRates],
      collections: [...t.filters.collections],
      excludeTerms: [...t.filters.excludeTerms],
    },
  };
}

function currentSettings(): Settings {
  const lib = useLibraryStore.getState();
  const player = usePlayerStore.getState();
  const fav = useFavoritesStore.getState();
  return {
    version: 2,
    roots: lib.roots,
    volume: player.volume,
    loop: player.loop,
    autoplay: player.autoplay,
    autoAdvance: player.autoAdvance,
    shuffle: player.shuffle,
    activeTab: lib.activeTab,
    tabs: {
      all: tabToSettings(lib.tabs.all),
      audio: tabToSettings(lib.tabs.audio),
      texture: tabToSettings(lib.tabs.texture),
      model: tabToSettings(lib.tabs.model),
      document: tabToSettings(lib.tabs.document),
      video: tabToSettings(lib.tabs.video),
    },
    folderScopes: lib.folderScopes,
    hiddenFolders: lib.hiddenFolders,
    nestedFolders: lib.nestedFolders,
    atlases: useAtlasStore.getState().overrides,
    favorites: [...fav.favorites],
    collections: fav.collections.map((c) => ({ name: c.name, paths: [...c.paths] })),
    recents: fav.recents.map((r) => ({ ...r })),
    externalApps: useExternalAppsStore.getState().apps.map((a) => ({ ...a })),
    mcp: useMcpStore.getState().settings(),
  };
}

async function persist(): Promise<void> {
  if (storeHandle === null) return;
  try {
    // autoSave: 300 on the store handle flushes to disk shortly after set().
    await storeHandle.set("settings", currentSettings());
  } catch (err) {
    console.error("Failed to persist settings", err);
  }
}

/** Debounced save; called from store subscriptions on any relevant change. */
export function saveSettings(): void {
  if (saveTimer !== undefined) window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => {
    saveTimer = undefined;
    void persist();
  }, 400);
}

function installSubscriptions(): void {
  if (subscribed) return;
  subscribed = true;

  // Subscriptions live outside React — installed once, after hydration, so
  // hydrating the stores doesn't immediately echo a save.
  // `tabs` gets a fresh identity on every per-tab mutation (see patchTab), so
  // one shallow compare covers all three tabs' sort/filter/view state.
  useLibraryStore.subscribe((state, prev) => {
    if (
      state.roots !== prev.roots ||
      state.tabs !== prev.tabs ||
      state.activeTab !== prev.activeTab ||
      state.folderScopes !== prev.folderScopes ||
      state.hiddenFolders !== prev.hiddenFolders ||
      state.nestedFolders !== prev.nestedFolders
    ) {
      saveSettings();
    }
  });

  useAtlasStore.subscribe((state, prev) => {
    if (state.overrides !== prev.overrides) saveSettings();
  });

  // Every favorites-store mutation builds a fresh identity, mirroring the
  // `tabs` contract above — one shallow compare covers star/collection/recent
  // changes.
  useFavoritesStore.subscribe((state, prev) => {
    if (
      state.favorites !== prev.favorites ||
      state.collections !== prev.collections ||
      state.recents !== prev.recents
    ) {
      saveSettings();
    }
  });

  // Same fresh-identity contract as the favorites store above.
  useExternalAppsStore.subscribe((state, prev) => {
    if (state.apps !== prev.apps) saveSettings();
  });

  // Only the persisted trio — the runtime status (running/port/error) is
  // session state and must not churn the save.
  useMcpStore.subscribe((state, prev) => {
    if (
      state.enabled !== prev.enabled ||
      state.port !== prev.port ||
      state.token !== prev.token ||
      state.readOnly !== prev.readOnly ||
      state.allowCopy !== prev.allowCopy
    ) {
      saveSettings();
    }
  });

  usePlayerStore.subscribe((state, prev) => {
    if (
      state.volume !== prev.volume ||
      state.loop !== prev.loop ||
      state.autoplay !== prev.autoplay ||
      state.autoAdvance !== prev.autoAdvance ||
      state.shuffle !== prev.shuffle
    ) {
      saveSettings();
    }
  });
}

/**
 * Load persisted settings, hydrate both stores, sync the audio engine's
 * volume/loop, and install the auto-save subscriptions. Call once at startup,
 * before the first scan.
 */
export async function loadSettings(): Promise<Settings> {
  // Absolute path from the backend so portable copies keep settings next to
  // the exe; absolute paths bypass the plugin's BaseDirectory::AppData root.
  storeHandle = await load(await settingsStorePath(), {
    autoSave: 300,
    defaults: { settings: DEFAULT_SETTINGS },
  });
  const raw = await storeHandle.get<unknown>("settings");
  const settings = sanitize(raw);
  applySettings(settings);
  installSubscriptions();
  return settings;
}

/**
 * Push a sanitized Settings into every store and sync the audio engine. Shared
 * by startup hydration and "Import settings…", so an imported file lands
 * identically to a persisted one. Does NOT trigger a scan — the caller decides
 * (startup scans in main.tsx; import rescans below).
 */
function applySettings(settings: Settings): void {
  // Merge persisted view state onto fresh defaults so session-only fields
  // (selection, query) start clean rather than being left undefined.
  const tabs = defaultTabs();
  for (const kind of ASSET_KINDS) {
    const p = settings.tabs[kind];
    tabs[kind] = {
      ...tabs[kind],
      sortField: p.sortField,
      sortDir: p.sortDir,
      extFilter: new Set(p.extFilter),
      viewMode: p.viewMode,
      cellSize: p.cellSize,
      groupMaterials: p.groupMaterials,
      // Post-sanitize the arrays hold only vocabulary values — the casts are safe.
      filters: {
        ...p.filters,
        duration: { ...p.filters.duration },
        modified: { ...p.filters.modified },
        channels: new Set(p.filters.channels as ChannelGroup[]),
        res: { ...p.filters.res },
        size: { ...p.filters.size },
        colors: new Set(p.filters.colors as ColorBucket[]),
        audioChannels: new Set(p.filters.audioChannels as AudioChannelGroup[]),
        sampleRates: new Set(p.filters.sampleRates as SampleRateBucket[]),
        collections: new Set(p.filters.collections),
        excludeTerms: new Set(p.filters.excludeTerms),
      },
    };
  }
  useLibraryStore.setState({
    roots: settings.roots,
    activeTab: settings.activeTab,
    tabs,
    folderScopes: settings.folderScopes,
    hiddenFolders: settings.hiddenFolders,
    nestedFolders: settings.nestedFolders,
    // Session-only; an import may drop the collection it referenced.
    collectionScopes: [],
  });
  useAtlasStore.getState().hydrate(settings.atlases);
  useFavoritesStore
    .getState()
    .hydrate(settings.favorites, settings.collections, settings.recents);
  useExternalAppsStore.getState().hydrate(settings.externalApps);
  // Hydrate starts or stops the listener to match `enabled`.
  useMcpStore.getState().hydrate(settings.mcp);
  usePlayerStore.setState({
    volume: settings.volume,
    loop: settings.loop,
    autoplay: settings.autoplay,
    autoAdvance: settings.autoAdvance,
    shuffle: settings.shuffle,
  });

  // Bring the audio engine in line with the preferences.
  void playerSetVolume(settings.volume);
  void playerSetLoop(settings.loop);
}

/**
 * The settings as they may leave the machine. An exported file gets mailed,
 * committed and pasted into bug reports, so the agent-access block is reduced
 * to its harmless half: no bearer token (a blank one is re-minted by
 * `sanitize` wherever the file lands) and the server off — importing a file
 * must never silently open a listener. Exported for the test.
 */
export function exportableSettings(s: Settings = currentSettings()): Settings {
  return { ...s, mcp: { ...s.mcp, enabled: false, token: "", allowCopy: false } };
}

/**
 * "Export settings…": write the CURRENT settings as pretty JSON to a path the
 * user picks. Returns false if they cancel the dialog. The working settings
 * file keeps auto-saving to its usual location — this is an extra copy.
 */
export async function exportSettings(): Promise<boolean> {
  const path = await save({
    defaultPath: "gameassetbrowser-settings.json",
    filters: [{ name: "Settings", extensions: ["json"] }],
  });
  if (path === null) return false;
  await settingsExport(path, JSON.stringify(exportableSettings(), null, 2));
  return true;
}

/**
 * "Import settings…": read a settings file the user picks, sanitize it, apply
 * it to every store, persist it to the working location, and rescan the new
 * roots. Returns false if they cancel. Throws only on an unreadable/!JSON file
 * — a structurally-wrong file is repaired by `sanitize` to defaults, never a
 * crash.
 */
export async function importSettings(): Promise<boolean> {
  const picked = await open({
    multiple: false,
    directory: false,
    filters: [{ name: "Settings", extensions: ["json"] }],
  });
  if (typeof picked !== "string") return false;
  const text = await settingsImport(picked);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("That file isn't valid JSON.");
  }
  // Agent access is a property of THIS machine, not of the imported profile:
  // keep the local switch, port, token and permissions whatever the file says.
  const settings: Settings = { ...sanitize(raw), mcp: useMcpStore.getState().settings() };
  applySettings(settings);
  // Subscriptions are already installed by now, so applySettings' store writes
  // schedule a save on their own; call it explicitly too so the imported state
  // is the file's state without waiting on the debounce.
  saveSettings();
  await rescanRoots(settings.roots);
  return true;
}
