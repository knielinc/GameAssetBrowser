import { describe, expect, it, vi } from "vitest";
import { playerLoad } from "../ipc/commands";
import { refreshLoadedTrack, usePlayerStore } from "./playerStore";
import { useLibraryStore } from "./libraryStore";
import { assetKey, thumbKeyFor } from "../thumbKey";
import type { FileEntry, ThumbInfo } from "../types";
import { sourceUrl } from "../model/loadModel";
import { videoUrl } from "../components/video/video";

vi.mock("../ipc/commands", () => ({ playerLoad: vi.fn() }));

const file: FileEntry = {
  path: "/art/é.png", name: "é.png", id: 0, size: 12, ext: "png", kind: "texture",
  modified: 1700000000, revision: "12-1700000000123456789-42",
};
const edit = { ...file, revision: "12-1700000000123456790-42" };

function scan(gen: number, files: FileEntry[]) {
  const lib = useLibraryStore.getState();
  lib.beginScan(gen);
  lib.appendFiles(files);
  lib.finishScan({ gen, total: files.length, elapsedMs: 1 });
}

describe("live file revisions", () => {
  it("mirrors the Rust thumbnail keys without rounding nanoseconds", () => {
    expect(thumbKeyFor(file)).toBe("c0152c5c97de84da");
    expect(thumbKeyFor(file, "a")).toBe("1ef1d8af9f9284a5");
    expect(thumbKeyFor(file, "m")).toBe("c63af5805b860cf9");
  });

  it("invalidates the webview caches even when size and whole seconds match", () => {
    expect(assetKey(file)).not.toBe(assetKey(edit));
    for (const ext of ["png", "exr"]) {
      const url = (f: FileEntry) => sourceUrl(f.path, ext, "aces", 0, f.revision);
      expect(url(file)).not.toBe(url(edit));
    }
    expect(videoUrl("clip.webm", file.revision)).not.toBe(videoUrl("clip.webm", edit.revision));
  });

  it("carries only unchanged thumbnails and rejects stale results and dimensions", () => {
    const lib = useLibraryStore.getState;
    const model = { ...file, path: "/art/a.obj", kind: "model" as const, id: 1 };
    const info = { sourceWidth: 40, sourceHeight: 50 } as ThumbInfo;
    const old = thumbKeyFor(file);
    const modelKey = thumbKeyFor(model, "m");
    scan(1, [file, model]);
    lib().mergeThumbs([[0, info, old]]);
    lib().setModelThumbs([[1, modelKey]]);
    scan(2, [edit, model]);
    expect(lib().thumbs.has(0)).toBe(false);
    lib().mergeThumbs([[0, info, old]]);
    expect(lib().dims.has(0)).toBe(false);
    expect(lib().thumbs.has(0)).toBe(false);
    lib().mergeThumbs([[0, info, thumbKeyFor(edit)]]);
    expect(lib().thumbs.get(0)?.key).toBe(thumbKeyFor(edit));

    scan(3, [{ ...model, id: 0 }, { ...edit, id: 1 }]);
    lib().setModelThumbs([[1, modelKey]]);
    lib().mergeThumbs([[0, info, old]]);
    expect(lib().thumbs.get(0)?.key).toBe(modelKey);
    expect(lib().thumbs.get(1)?.key).toBe(thumbKeyFor(edit));
  });

  it("reopens a changed audio preview once without starting paused playback", () => {
    const audio = { ...file, kind: "audio" as const, path: "sound.wav", ext: "wav" };
    usePlayerStore.setState({
      currentPath: audio.path, currentRevision: audio.revision, playing: false,
      peaks: new Float32Array([0.25]), duration: 2,
    });
    scan(4, [audio]);
    refreshLoadedTrack();
    expect(playerLoad).not.toHaveBeenCalled();

    scan(5, [{ ...audio, revision: edit.revision }]);
    refreshLoadedTrack();
    refreshLoadedTrack();
    expect(playerLoad).toHaveBeenCalledExactlyOnceWith(audio.path, false);
    expect(usePlayerStore.getState()).toMatchObject({ peaks: null, duration: 0, playing: false });
  });
});
