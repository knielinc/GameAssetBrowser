import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, exportableSettings, sanitize } from "./settings";

describe("sanitize — video tab", () => {
  it("gives a pre-video settings file a default video tab", () => {
    const old = { version: 2, tabs: { audio: { sortField: "duration" } } };
    const s = sanitize(old);
    expect(s.tabs.video.viewMode).toBe("grid");
    expect(s.tabs.video.sortField).toBe("name");
    expect(s.tabs.audio.sortField).toBe("duration");
  });

  it("keeps video-only sort and facets on video and strips them elsewhere", () => {
    const s = sanitize({
      version: 2,
      tabs: {
        video: { sortField: "res", filters: { duration: { min: 1, max: 9 }, res: { min: 720.4, max: null } } },
        document: { sortField: "res", filters: { duration: { min: 1, max: 9 } } },
      },
    });
    expect(s.tabs.video.sortField).toBe("res");
    expect(s.tabs.video.filters.duration).toEqual({ min: 1, max: 9 });
    expect(s.tabs.video.filters.res).toEqual({ min: 720, max: null });
    expect(s.tabs.document.sortField).toBe("name");
    expect(s.tabs.document.filters.duration).toEqual({ min: null, max: null });
  });

  it("drops an extension filter that is not a video extension", () => {
    const s = sanitize({ version: 2, tabs: { video: { extFilter: ["mp4", "png", "webm"] } } });
    expect(s.tabs.video.extFilter).toEqual(["mp4", "webm"]);
  });
});

describe("sanitize — agent access", () => {
  it("is off with a freshly minted token when the block is absent", () => {
    const s = sanitize({ version: 2 });
    expect(s.mcp.enabled).toBe(false);
    expect(s.mcp.readOnly).toBe(false);
    expect(s.mcp.allowCopy).toBe(false);
    expect(s.mcp.port).toBe(DEFAULT_SETTINGS.mcp.port);
    expect(s.mcp.token).toMatch(/^[0-9a-f]{32}$/);
  });

  it("mints a different token each time rather than a shared default", () => {
    expect(sanitize({ version: 2 }).mcp.token).not.toBe(sanitize({ version: 2 }).mcp.token);
  });

  it("keeps a valid stored block and clamps a privileged port", () => {
    const token = "0123456789abcdef0123456789abcdef";
    const s = sanitize({ version: 2, mcp: { enabled: true, port: 80, token, readOnly: true, allowCopy: true } });
    expect(s.mcp).toEqual({ enabled: true, port: 1024, token, readOnly: true, allowCopy: true });
  });

  it("replaces a short or non-hex token instead of trusting it", () => {
    for (const bad of ["", "short", "z".repeat(32), 42]) {
      const s = sanitize({ version: 2, mcp: { enabled: true, token: bad } });
      expect(s.mcp.token).toMatch(/^[0-9a-f]{32}$/);
      expect(s.mcp.token).not.toBe(bad);
    }
  });
});

describe("exportableSettings", () => {
  it("never carries the token, an open listener, or the copy permission", () => {
    const live = sanitize({
      version: 2,
      roots: ["C:\\Assets"],
      mcp: { enabled: true, port: 30000, token: "0123456789abcdef0123456789abcdef", readOnly: true, allowCopy: true },
    });
    const out = exportableSettings(live);
    expect(out.mcp).toEqual({ enabled: false, port: 30000, token: "", readOnly: true, allowCopy: false });
    expect(JSON.stringify(out)).not.toContain("0123456789abcdef");
    // Everything else rides along untouched, and the input is not mutated.
    expect(out.roots).toEqual(["C:\\Assets"]);
    expect(live.mcp.token).toBe("0123456789abcdef0123456789abcdef");
  });

  it("round-trips: an exported file imports with a new token and the server off", () => {
    const live = sanitize({ version: 2, mcp: { enabled: true, token: "f".repeat(32) } });
    const back = sanitize(JSON.parse(JSON.stringify(exportableSettings(live))));
    expect(back.mcp.enabled).toBe(false);
    expect(back.mcp.token).toMatch(/^[0-9a-f]{32}$/);
    expect(back.mcp.token).not.toBe("f".repeat(32));
  });
});
