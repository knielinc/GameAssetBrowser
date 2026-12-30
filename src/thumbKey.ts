import type { FileEntry } from "./types";

/** Shared identity for carrying unchanged files between scans and for
 * document/video caches. Revision includes size and filesystem timestamps. */
export function assetKey(file: Pick<FileEntry, "path" | "revision">): string {
  return `${file.path}|${file.revision}`;
}

// MUST match the constants in thumbs.rs.
const CACHE_VERSION = 4;
const THUMB_EDGE = 256;

/** Cache-key namespace, mirroring the `kind` prefix in `thumbs::hash_key`:
 *  "t" = texture image decode, "a" = audio cover art / rendered waveform,
 *  "m" = model render. */
export type ThumbKind = "t" | "a" | "m";

const FNV_OFFSET = 0xcbf29ce484222325n;
const FNV_PRIME = 0x100000001b3n;
const MASK64 = (1n << 64n) - 1n;

/** FNV-1a/64 over the UTF-8 bytes of `{kind}:4:256:{revision}:{path}` —
 *  an exact port of `hash_key`/`hex_key` in thumbs.rs. */
export function thumbKeyFor({ path, revision }: Pick<FileEntry, "path" | "revision">, kind: ThumbKind = "t"): string {
  const raw = `${kind}:${CACHE_VERSION}:${THUMB_EDGE}:${revision}:${path}`;
  const bytes = new TextEncoder().encode(raw);
  let h = FNV_OFFSET;
  for (const b of bytes) {
    h = ((h ^ BigInt(b)) * FNV_PRIME) & MASK64;
  }
  return h.toString(16).padStart(16, "0");
}
