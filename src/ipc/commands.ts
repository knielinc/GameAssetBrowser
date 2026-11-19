// Typed wrappers around every Tauri command in the IPC contract
// (see the header comment of src/types.ts — names and args must not drift).

import { invoke } from "@tauri-apps/api/core";

/** Kick off a recursive scan of `roots`. Resolves to the scan generation id. */
export function startScan(roots: string[]): Promise<number> {
  return invoke<number>("start_scan", { roots });
}

/** Load `path` into the audio engine, optionally starting playback immediately. */
export function playerLoad(path: string, autoplay: boolean): Promise<void> {
  return invoke<void>("player_load", { path, autoplay });
}

export function playerPlay(): Promise<void> {
  return invoke<void>("player_play");
}

export function playerPause(): Promise<void> {
  return invoke<void>("player_pause");
}

export function playerStop(): Promise<void> {
  return invoke<void>("player_stop");
}

export function playerSeek(seconds: number): Promise<void> {
  return invoke<void>("player_seek", { seconds });
}

/** `volume` is 0..1. */
export function playerSetVolume(volume: number): Promise<void> {
  return invoke<void>("player_set_volume", { volume });
}

export function playerSetLoop(enabled: boolean): Promise<void> {
  return invoke<void>("player_set_loop", { enabled });
}

/** Playback rate; the engine clamps to 0.25..2 (rodio resamples, so pitch shifts too). */
export function playerSetSpeed(speed: number): Promise<void> {
  return invoke<void>("player_set_speed", { speed });
}

/** Request min/max peaks for `path`; the result arrives via the `waveform:ready` event. */
export function requestWaveform(path: string, bins: number): Promise<void> {
  return invoke<void>("request_waveform", { path, bins });
}

/** Request a spectrogram image for `path`; arrives via `spectrogram:ready`. */
export function requestSpectrogram(path: string): Promise<void> {
  return invoke<void>("request_spectrogram", { path });
}

/**
 * Queue thumbnails for `items` ([file id, path] pairs). Results arrive batched
 * via `thumb:ready`; the pixels themselves come over `thumb://`.
 *
 * `supersede` (default true) is for the grid scroller, which owns the queue:
 * each request drops the previous window. A *pin* — the inspector or a
 * fullscreen preview asking for one selected file — must pass `false`, so it
 * jumps the queue without dropping the grid's jobs (which it can't un-ask,
 * stranding those cells). See the `request_thumbs` doc in thumbs.rs.
 *
 * Resolves to the ids that were DROPPED unstarted by this call (always empty
 * for a pin). The caller must forget it ever asked for those, or their cells
 * strand forever.
 */
export function requestThumbs(
  items: [number, string][],
  supersede = true,
  background = false,
): Promise<number[]> {
  return invoke<number[]>("request_thumbs", { items, supersede, background });
}

/**
 * Start a duplicate hunt over `files` (`[path, size]` pairs — the backend
 * retains no scan list, so the frontend hands its copy over). Progress and
 * the result arrive via the `dupes:progress` / `dupes:done` events (payload
 * types in src/ipc/events.ts); a new call supersedes any in-flight run.
 */
export function findDuplicates(files: [string, number][]): Promise<void> {
  return invoke<void>("find_duplicates", { files });
}

/** Abort any in-flight duplicate hunt; no further dupes:* events are emitted. */
export function cancelDuplicates(): Promise<void> {
  return invoke<void>("cancel_duplicates");
}

/** Open a Windows Explorer window with `path` pre-selected. Rejects if the path no longer exists. */
export function showInExplorer(path: string): Promise<void> {
  return invoke<void>("show_in_explorer", { path });
}

/** Open a folder directly in Windows Explorer. Rejects if `path` is not a directory. */
export function openInExplorer(path: string): Promise<void> {
  return invoke<void>("open_in_explorer", { path });
}

/** Of `paths`, return only those that are directories — the drop-to-add-root gate. */
export function filterDirs(paths: string[]): Promise<string[]> {
  return invoke<string[]>("filter_dirs", { paths });
}

/** Decode a texture to RGBA and put it on the OS clipboard (HDR/EXR tone-mapped). */
export function copyImageToClipboard(path: string): Promise<void> {
  return invoke<void>("copy_image_to_clipboard", { path });
}

/** Launch a registered external app with `path`, detached ("Open with…"). */
export function openWith(exe: string, path: string): Promise<void> {
  return invoke<void>("open_with", { exe, path });
}

/**
 * Absolute path of `settings.json` inside the app's data home — next to the
 * exe for portable copies, the OS app-data dir otherwise. Pass it to the
 * store plugin's `load()`, which keeps absolute paths as-is.
 */
export function settingsStorePath(): Promise<string> {
  return invoke<string>("settings_store_path");
}

/** Write a settings JSON blob to a user-chosen path ("Export settings…"). */
export function settingsExport(path: string, contents: string): Promise<void> {
  return invoke<void>("settings_export", { path, contents });
}

/** Read a settings JSON blob from a user-chosen path ("Import settings…"). */
export function settingsImport(path: string): Promise<string> {
  return invoke<string>("settings_import", { path });
}

/** One PNG poster frame from the user's own `ffmpeg` (if installed), for clips
 *  the webview cannot decode. Rejects when ffmpeg is missing or fails. */
export function videoPosterFfmpeg(path: string, seconds: number): Promise<ArrayBuffer> {
  return invoke<ArrayBuffer>("video_poster_ffmpeg", { path, seconds });
}

/** Write `data` to `path` (a path from the native save dialog). Raw body:
 *  `[u32 path_len LE][path utf8][bytes]` — see workflow::save_bytes. */
export function saveBytes(path: string, data: Uint8Array): Promise<void> {
  const p = new TextEncoder().encode(path);
  const body = new Uint8Array(4 + p.length + data.length);
  new DataView(body.buffer).setUint32(0, p.length, true);
  body.set(p, 4);
  body.set(data, 4 + p.length);
  return invoke<void>("save_bytes", body);
}

/** Put raw RGBA pixels on the OS clipboard (a video frame). Raw body:
 *  `[u32 w LE][u32 h LE][rgba]` — see workflow::copy_rgba_to_clipboard. */
export function copyRgbaToClipboard(width: number, height: number, rgba: Uint8ClampedArray): Promise<void> {
  const body = new Uint8Array(8 + rgba.length);
  const dv = new DataView(body.buffer);
  dv.setUint32(0, width, true);
  dv.setUint32(4, height, true);
  body.set(rgba, 8);
  return invoke<void>("copy_rgba_to_clipboard", body);
}

/** Copy library files into an existing folder, never overwriting. Resolves to
 *  `[copied destination paths, skipped names]`. */
export function copyFiles(paths: string[], dest: string): Promise<[string[], string[]]> {
  return invoke<[string[], string[]]>("copy_files", { paths, dest });
}

// ---- MCP server (Settings → Agent access) ----

/** Start the loopback MCP listener on `port` (0 = ephemeral). Resolves to the
 *  bound port; rejects when the port is in use. Replaces any running listener. */
export function mcpStart(port: number, token: string): Promise<number> {
  return invoke<number>("mcp_start", { port, token });
}

export function mcpStop(): Promise<void> {
  return invoke<void>("mcp_stop");
}

export interface McpStatus {
  running: boolean;
  port: number | null;
}

export function mcpStatus(): Promise<McpStatus> {
  return invoke<McpStatus>("mcp_status");
}

/** Answer one `mcp:request` event. `response` is `{ result }` or `{ error }`. */
export function mcpRespond(id: number, response: unknown): Promise<void> {
  return invoke<void>("mcp_respond", { id, response });
}
