import { useEffect, useState, type ReactElement } from "react";
import clsx from "clsx";
import { Check, Copy, RefreshCw, X } from "lucide-react";
import { useMcpStore } from "../stores/mcpStore";
import { mcpTools, toolAllowed } from "../mcp/server";

/** One labelled on/off row. */
function SwitchRow({
  on,
  onChange,
  label,
  hint,
}: {
  on: boolean;
  onChange: (v: boolean) => void;
  label: string;
  hint: string;
}): ReactElement {
  return (
    <div className="flex items-center gap-3 rounded-lg bg-bg px-3 py-2">
      <button
        type="button"
        role="switch"
        aria-checked={on}
        aria-label={label}
        className={clsx(
          "relative h-5 w-9 shrink-0 rounded-full transition-colors duration-[120ms]",
          on ? "bg-accent" : "bg-hover-strong",
        )}
        onClick={() => onChange(!on)}
      >
        <span
          className={clsx(
            "absolute top-0.5 h-4 w-4 rounded-full bg-white shadow-e1 transition-[left] duration-[120ms]",
            on ? "left-[18px]" : "left-0.5",
          )}
        />
      </button>
      <div className="min-w-0 flex-1">
        <div className="text-[12px] text-text">{label}</div>
        <div className="text-[11px] leading-snug text-dim">{hint}</div>
      </div>
    </div>
  );
}

const clock = (ts: number): string => {
  const d = new Date(ts);
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};

/** Copy-to-clipboard button with a 1.2 s "copied" tick. */
function CopyButton({ text, title }: { text: string; title: string }): ReactElement {
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (!done) return;
    const t = window.setTimeout(() => setDone(false), 1200);
    return () => window.clearTimeout(t);
  }, [done]);
  return (
    <button
      type="button"
      className="icon-btn shrink-0"
      title={title}
      onClick={() => {
        navigator.clipboard
          .writeText(text)
          .then(() => setDone(true))
          .catch((err: unknown) => console.error("clipboard write failed", err));
      }}
    >
      {done ? <Check size={13} className="text-kind-audio" /> : <Copy size={13} />}
    </button>
  );
}

function SectionLabel({ children }: { children: string }): ReactElement {
  return (
    <div className="mb-1.5 mt-4 text-[10px] font-medium uppercase tracking-wide text-faint first:mt-0">
      {children}
    </div>
  );
}

/** A read-only snippet with a copy button in its corner. */
function Snippet({ text, title }: { text: string; title: string }): ReactElement {
  return (
    <div className="relative rounded-lg bg-bg p-2.5 pr-9">
      <pre className="whitespace-pre-wrap break-all font-mono text-[10.5px] leading-relaxed text-text">
        {text}
      </pre>
      <div className="absolute right-1.5 top-1.5">
        <CopyButton text={text} title={title} />
      </div>
    </div>
  );
}

/**
 * "Agent access (MCP)…" (SettingsMenu): the switch for the loopback MCP server
 * that lets coding agents drive the app, its port and bearer token, the live
 * status, and ready-to-paste client configs. Same modal shell as
 * ExternalAppsModal. The server itself is Rust (src-tauri/src/mcp.rs); the tool
 * catalogue is src/mcp/server.ts.
 */
export default function McpModal({ onClose }: { onClose: () => void }): ReactElement {
  const enabled = useMcpStore((s) => s.enabled);
  const port = useMcpStore((s) => s.port);
  const token = useMcpStore((s) => s.token);
  const running = useMcpStore((s) => s.running);
  const boundPort = useMcpStore((s) => s.boundPort);
  const error = useMcpStore((s) => s.error);
  const setEnabled = useMcpStore((s) => s.setEnabled);
  const setPort = useMcpStore((s) => s.setPort);
  const regenerateToken = useMcpStore((s) => s.regenerateToken);
  const readOnly = useMcpStore((s) => s.readOnly);
  const allowCopy = useMcpStore((s) => s.allowCopy);
  const setReadOnly = useMcpStore((s) => s.setReadOnly);
  const setAllowCopy = useMcpStore((s) => s.setAllowCopy);
  const log = useMcpStore((s) => s.log);
  const clearLog = useMcpStore((s) => s.clearLog);

  // Port edits commit on blur/Enter, not per keystroke — each commit restarts
  // the listener, and a half-typed "27" would briefly bind port 27 (or fail).
  const [portDraft, setPortDraft] = useState(String(port));
  useEffect(() => setPortDraft(String(port)), [port]);
  const commitPort = (): void => {
    const n = Number(portDraft);
    if (Number.isFinite(n) && n >= 1024 && n <= 65535) setPort(n);
    else setPortDraft(String(port));
  };

  const [showToken, setShowToken] = useState(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.code === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    // Capture phase: beat the global shortcut handler (FullscreenPreview idiom).
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const url = `http://127.0.0.1:${boundPort ?? port}/mcp`;
  const claudeCmd = `claude mcp add --transport http game-asset-browser ${url} --header "Authorization: Bearer ${token}"`;
  const jsonCfg = JSON.stringify(
    {
      mcpServers: {
        "game-asset-browser": {
          type: "http",
          url,
          headers: { Authorization: `Bearer ${token}` },
        },
      },
    },
    null,
    2,
  );
  const masked = `${token.slice(0, 4)}${"•".repeat(Math.max(0, token.length - 8))}${token.slice(-4)}`;
  // Clients that only speak stdio (Claude Desktop) reach an HTTP server through
  // the `mcp-remote` shim; --allow-http because loopback is plain http.
  const stdioCfg = JSON.stringify(
    {
      mcpServers: {
        "game-asset-browser": {
          command: "npx",
          args: ["-y", "mcp-remote", url, "--allow-http", "--header", `Authorization: Bearer ${token}`],
        },
      },
    },
    null,
    2,
  );
  const tools = mcpTools();

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-bg/80 p-6"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      {/* max-h-full rather than 80vh — see the note in StatsModal: the UI-scale
          `zoom` makes viewport units overflow the visible area. */}
      <div className="flex max-h-full w-[560px] max-w-full flex-col rounded-xl bg-raised shadow-e2">
        <div className="flex shrink-0 items-center gap-2 px-4 pb-2 pt-3">
          <span className="text-[13px] font-medium">Agent access</span>
          <span className="text-[11px] text-dim">MCP server for coding agents</span>
          <button type="button" className="icon-btn ml-auto shrink-0" title="Close" onClick={onClose}>
            <X size={14} />
          </button>
        </div>

        <div className="facet-scroll min-h-0 flex-1 overflow-y-auto px-4 pb-4">
          <p className="text-[11.5px] leading-relaxed text-dim">
            Lets an agent (Claude Code, Cursor, any MCP client) browse this library, select and
            preview files, play audio, switch tabs and manage favorites — the same things you can do
            with the mouse. Loopback only; every request needs the token below.
          </p>

          <SectionLabel>Server</SectionLabel>
          <div className="flex items-center gap-3 rounded-lg bg-bg px-3 py-2">
            <button
              type="button"
              role="switch"
              aria-checked={enabled}
              title={enabled ? "Turn the MCP server off" : "Turn the MCP server on"}
              className={clsx(
                "relative h-5 w-9 shrink-0 rounded-full transition-colors duration-[120ms]",
                enabled ? "bg-accent" : "bg-hover-strong",
              )}
              onClick={() => setEnabled(!enabled)}
            >
              <span
                className={clsx(
                  "absolute top-0.5 h-4 w-4 rounded-full bg-white shadow-e1 transition-[left] duration-[120ms]",
                  enabled ? "left-[18px]" : "left-0.5",
                )}
              />
            </button>
            <div className="min-w-0 flex-1 text-[12px]">
              <div className="text-text">{enabled ? "Enabled" : "Off"}</div>
              <div className="truncate text-[11px] text-dim">
                {error !== null ? (
                  <span className="text-danger">{error}</span>
                ) : running ? (
                  <>
                    Listening on <span className="font-mono">{url}</span>
                  </>
                ) : enabled ? (
                  "Starting…"
                ) : (
                  "Nothing is listening. Agents cannot connect until this is on."
                )}
              </div>
            </div>
            <label className="flex shrink-0 items-center gap-1.5 text-[11px] text-dim">
              Port
              <input
                type="number"
                inputMode="numeric"
                min={1024}
                max={65535}
                value={portDraft}
                className="h-7 w-[76px] rounded-md border-0 bg-raised px-2 font-mono text-[11px] text-text outline-none focus:ring-2 focus:ring-accent/35"
                onChange={(e) => setPortDraft(e.currentTarget.value)}
                onBlur={commitPort}
                onKeyDown={(e) => {
                  if (e.key === "Enter") e.currentTarget.blur();
                }}
              />
            </label>
          </div>

          <SectionLabel>Token</SectionLabel>
          <div className="flex items-center gap-2 rounded-lg bg-bg px-3 py-2">
            <button
              type="button"
              className="min-w-0 flex-1 truncate text-left font-mono text-[11px] text-text"
              title={showToken ? "Click to hide" : "Click to reveal"}
              onClick={() => setShowToken((v) => !v)}
            >
              {showToken ? token : masked}
            </button>
            <CopyButton text={token} title="Copy token" />
            <button
              type="button"
              className="icon-btn shrink-0"
              title="Generate a new token (agents configured with the old one stop working)"
              onClick={regenerateToken}
            >
              <RefreshCw size={13} />
            </button>
          </div>
          <p className="mt-1.5 text-[10.5px] leading-snug text-faint">
            Sent as <span className="font-mono">Authorization: Bearer …</span> on every request. It is
            stored in settings.json — treat an exported settings file accordingly.
          </p>

          <SectionLabel>Permissions</SectionLabel>
          <div className="flex flex-col gap-1.5">
            <SwitchRow
              on={readOnly}
              onChange={setReadOnly}
              label="Read-only"
              hint="The agent can list, search and look at files, but cannot drive the window or change anything."
            />
            <SwitchRow
              on={allowCopy && !readOnly}
              onChange={setAllowCopy}
              label="Allow copying files out"
              hint="Enables copy_to_folder, so an agent can import picked assets into a project folder. Never overwrites existing files."
            />
          </div>

          <SectionLabel>Connect Claude Code</SectionLabel>
          <Snippet text={claudeCmd} title="Copy command" />

          <SectionLabel>Other HTTP clients (.mcp.json / Cursor / Windsurf)</SectionLabel>
          <Snippet text={jsonCfg} title="Copy JSON" />

          <SectionLabel>stdio-only clients (Claude Desktop) via mcp-remote</SectionLabel>
          <Snippet text={stdioCfg} title="Copy JSON" />

          <SectionLabel>Tools</SectionLabel>
          <div className="flex flex-wrap gap-1">
            {tools.map((t) => {
              const on = toolAllowed(t, readOnly, allowCopy);
              return (
                <span
                  key={t.name}
                  title={on ? (t.readOnly ? "Reads only" : "Drives the app") : "Turned off by the permissions above"}
                  className={clsx(
                    "rounded-full bg-bg px-2 py-0.5 font-mono text-[10px]",
                    on ? "text-dim" : "text-faint line-through opacity-60",
                  )}
                >
                  {t.name}
                </span>
              );
            })}
          </div>
          <p className="mt-2 text-[10.5px] leading-snug text-faint">
            The agent sees names, paths, metadata and thumbnails, and drives the UI. Removing a
            library folder always asks you first.
          </p>

          <div className="mb-1.5 mt-4 flex items-center">
            <span className="text-[10px] font-medium uppercase tracking-wide text-faint">
              Activity this session
            </span>
            {log.length > 0 && (
              <button
                type="button"
                className="ml-auto text-[10.5px] text-dim transition-colors duration-[120ms] hover:text-text"
                onClick={clearLog}
              >
                Clear
              </button>
            )}
          </div>
          {log.length === 0 ? (
            <p className="text-[11px] text-dim">No tool calls yet.</p>
          ) : (
            <div className="facet-scroll max-h-40 overflow-y-auto rounded-lg bg-bg p-1.5">
              {log.map((e, i) => (
                <div key={`${e.ts}-${i}`} className="flex items-baseline gap-2 px-1 py-0.5 font-mono text-[10px]">
                  <span className="shrink-0 tabular-nums text-faint">{clock(e.ts)}</span>
                  <span className={clsx("shrink-0", e.ok ? "text-text" : "text-danger")}>{e.tool}</span>
                  <span className="min-w-0 flex-1 truncate text-dim" title={e.ok ? e.args : `${e.args}\n${e.error ?? ""}`}>
                    {e.ok ? e.args : (e.error ?? e.args)}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
