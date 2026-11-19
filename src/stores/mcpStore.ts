import { create } from "zustand";
import { mcpStart, mcpStop } from "../ipc/commands";
import type { McpSettings } from "../types";

/** Fixed default so an agent config written once keeps working across
 *  restarts. Chosen outside the ranges dev servers and the celsock listener
 *  (ephemeral) use; the user can change it in the settings UI. */
export const MCP_DEFAULT_PORT = 27432;

/** 32 lowercase hex chars (128 bits) from the CSPRNG. */
export function newMcpToken(): string {
  const raw = new Uint8Array(16);
  crypto.getRandomValues(raw);
  return [...raw].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** One tool call, for the activity list in the settings modal. */
export interface McpLogEntry {
  /** Unix ms. */
  ts: number;
  tool: string;
  /** Compact, truncated argument summary — never the result. */
  args: string;
  ok: boolean;
  /** Error text when `ok` is false. */
  error?: string;
}

/** Session cap on the activity list. */
const LOG_CAP = 200;

/**
 * Agent access (MCP server) — the persisted switches/port/token plus the live
 * listener status and the session's activity log. Persisted fields follow the
 * Settings contract (settings.ts subscribes to them); `running`/`boundPort`/
 * `error`/`log` are session-only.
 *
 * The listener itself lives in Rust (src-tauri/src/mcp.rs); this store is the
 * one place that tells it to start or stop, so the toggle, the port edit, a
 * token regeneration and startup hydration can never disagree about what
 * should be listening.
 */
export interface McpState {
  enabled: boolean;
  port: number;
  token: string;
  readOnly: boolean;
  allowCopy: boolean;
  /** Live listener state, mirrored from the last start/stop result. */
  running: boolean;
  boundPort: number | null;
  /** Last start failure (port in use, …), cleared on the next success. */
  error: string | null;
  /** Most-recent-first tool calls this session. */
  log: McpLogEntry[];

  /** Replace from persisted settings (startup / import) and apply. */
  hydrate: (s: McpSettings) => void;
  setEnabled: (on: boolean) => void;
  setPort: (port: number) => void;
  regenerateToken: () => void;
  setReadOnly: (on: boolean) => void;
  setAllowCopy: (on: boolean) => void;
  record: (entry: McpLogEntry) => void;
  clearLog: () => void;
  /** Persisted slice, for settings.ts. */
  settings: () => McpSettings;
}

export const useMcpStore = create<McpState>()((set, get) => {
  /** Bring the Rust listener in line with the persisted trio. Serialized via
   *  a chain so a quick toggle on→off→on cannot interleave two starts. */
  let chain: Promise<void> = Promise.resolve();
  const apply = (): void => {
    const { enabled, port, token } = get();
    chain = chain.then(async () => {
      try {
        if (enabled) {
          const bound = await mcpStart(port, token);
          set({ running: true, boundPort: bound, error: null });
        } else {
          await mcpStop();
          set({ running: false, boundPort: null, error: null });
        }
      } catch (err) {
        set({ running: false, boundPort: null, error: String(err) });
      }
    });
  };

  return {
    enabled: false,
    port: MCP_DEFAULT_PORT,
    token: "",
    readOnly: false,
    allowCopy: false,
    running: false,
    boundPort: null,
    error: null,
    log: [],

    hydrate: (s) => {
      set({
        enabled: s.enabled,
        port: s.port,
        token: s.token,
        readOnly: s.readOnly,
        allowCopy: s.allowCopy,
      });
      apply();
    },

    setEnabled: (on) => {
      if (get().enabled === on) return;
      set({ enabled: on });
      apply();
    },

    setPort: (port) => {
      const p = Math.round(Math.min(65535, Math.max(1024, port)));
      if (!Number.isFinite(p) || p === get().port) return;
      set({ port: p });
      if (get().enabled) apply();
    },

    regenerateToken: () => {
      set({ token: newMcpToken() });
      if (get().enabled) apply();
    },

    // Neither needs a listener restart: the dispatcher reads them per call.
    setReadOnly: (on) => set({ readOnly: on }),
    setAllowCopy: (on) => set({ allowCopy: on }),

    record: (entry) => set((s) => ({ log: [entry, ...s.log].slice(0, LOG_CAP) })),
    clearLog: () => set({ log: [] }),

    settings: () => {
      const { enabled, port, token, readOnly, allowCopy } = get();
      return { enabled, port, token, readOnly, allowCopy };
    },
  };
});
