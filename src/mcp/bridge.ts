import type { LibFile } from "../stores/libraryStore";

/**
 * Hooks the active pane registers so an MCP tool can drive UI that lives in
 * component state — the fullscreen preview is `useState` inside TabPane, and
 * nothing outside it can open or close it otherwise. Same module-ref idiom as
 * scrollToIndexRef / shuffleSourceRef: the pane sets it on mount and clears it
 * on unmount, so a tool call on a tab with no pane (no roots yet) sees null.
 */
export const previewBridge: {
  current: { open: (file: LibFile) => void; close: () => void; isOpen: () => boolean } | null;
} = { current: null };
