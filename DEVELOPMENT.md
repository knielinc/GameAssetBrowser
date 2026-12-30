# Development

Build, architecture, and release notes for Game Asset Browser. For what the app actually
does, see the [README](README.md).

## Getting started

Prerequisites: **Node 20+** and **Rust (stable)**, plus your platform's Tauri toolchain:

- **Windows** — Visual Studio Build Tools with the C++ workload; WebView2 (bundled on
  Windows 11).
- **macOS** — Xcode Command Line Tools (`xcode-select --install`).
- **Linux** — `webkit2gtk-4.1` and the usual build deps, e.g. on Ubuntu:
  ```bash
  sudo apt install libwebkit2gtk-4.1-dev build-essential curl wget file \
    libssl-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev patchelf \
    libasound2-dev gstreamer1.0-plugins-base gstreamer1.0-plugins-good gstreamer1.0-tools
  ```

Then:

```bash
npm install
npm run tauri dev      # run the app with hot reload
npm run tauri build    # produce a release build + installer for the current OS
```

The Linux AppImage must include GStreamer plugins. WebKitGTK needs them even for
video thumbnails in the All tab. An empty plugin directory can crash the renderer
and leave the window black. On Arch, install `gst-plugins-base` and `gst-plugins-good`
and set `GSTREAMER_HELPERS_DIR=/usr/lib/gstreamer-1.0` when building so linuxdeploy
finds `gst-plugin-scanner`. Check a built image with
`bash scripts/check-appimage-media.sh src-tauri/target/release/bundle/appimage/*.AppImage`.

Tauri can't cross‑compile — build each OS on that OS (or in CI, one runner per target).
On Windows, `npm run export` also drops a standalone, portable `GameAssetBrowser.exe` into
`export/`, alongside the license and attribution files.

Checks before committing — the same gate CI runs before it spends three platform builds:

```bash
npm run build          # tsc + vite build
npm test               # vitest run
cargo check            # from src-tauri/, for the Rust side
```

## How it works

- **Tauri 2** (Rust backend) + **React / TypeScript** (Vite) frontend + **three.js** for
  3D. `src-tauri/src/types.rs` and `src/types.ts` are a pinned IPC contract — keep them
  mirrored.
- **Native decode, zero‑copy serve.** Audio plays on a dedicated Rust thread that owns the
  `rodio` output stream; textures, models, layered art, and documents are decoded in Rust
  and handed to the webview over custom URI schemes (`thumb://`, `tex://`, `model://`,
  `preview://`, `cels://`, `doc://`, `video://`) — thumbnails and raw RGBA never round‑trip
  as JSON. On Windows these resolve as `http://<scheme>.localhost`; see `schemeBase` for
  the per‑platform form. Video is the one kind Rust never decodes: `video://` is a
  Range‑capable file server and the webview's own media stack plays the clip; the grid's
  poster frame is grabbed from a `<video>` element (`src/components/video/videoThumb.ts`).
- **MCP server for agents** (`src-tauri/src/mcp.rs`, Settings → Agent access). A minimal
  Streamable‑HTTP JSON‑RPC listener on `127.0.0.1`, bearer‑token gated, off by default. Rust
  is transport only: `tools/list` and `tools/call` are forwarded to the webview as
  `mcp:request` events and answered through the `mcp_respond` command, because the library,
  selection, filters and player all live in the frontend stores. The tool catalogue is
  `src/mcp/server.ts`.
- **One canvas for the whole grid.** Thumbnails upload into a WebGL2 texture array and draw
  as a single instanced call behind the cells, which stay ordinary DOM so selection, badges,
  and chrome keep working. Alignment is re‑measured from the DOM every frame, so the canvas
  can't drift from the cells it paints behind.
- **Streamed scans, in‑memory views.** Scans arrive as batched events; durations,
  dimensions, and thumbnails are probed lazily by capped worker pools. Filtering, sorting,
  the folder tree, and facet counts are all derived in the frontend from the in‑memory file
  list — no IPC round‑trips while you type or click.
- **Theming is CSS custom properties on `:root`.** `src/stores/theme.ts` writes a per‑theme
  set plus a mode‑scoped set (`LIGHT_MODE` / `DARK_MODE`) for the tokens that have to flip
  between light and dark, and Tailwind's `@theme` block in `src/styles.css` declares the
  defaults those override. Canvas and WebGL surfaces read the same vars through
  `getComputedStyle` at draw‑setup time, since a canvas holds pixels rather than live
  `var()` references.

## Releasing

| Command | What it does |
| --- | --- |
| `npm run licenses` | Regenerate `THIRD-PARTY-LICENSES.md` from the cargo + npm trees |
| `npm run licenses:check` | Fail if that file is out of date (used by CI) |
| `npm run export` | Portable single‑exe build (regenerates attributions, signs if configured) |
| `npm run release` | Full installer build (MSI + NSIS), signed if configured |

**CI.** `.github/workflows/release.yml` is a manual `workflow_dispatch` release to itch.io
(`kniti/gab`). It computes the next patch version from the latest `vX.Y.Z` tag, runs a cheap
typecheck + unit‑test gate before spending three platform builds, builds Windows / macOS
(universal) / Linux, verifies the attribution file is current, uploads via `butler`, then
commits the version bump back to `main` and tags it. Without a `BUTLER_API_KEY` secret it
still builds — it just skips the upload, the commit, and the tag.

**Versioning.** `scripts/stamp-version.mjs <x.y.z>` writes the release version into every file
that reports one: `package.json` (which `vite.config.ts`'s `buildStamp()` bakes into the About
dialog, and which `export-release.ps1` writes into `VERSION.txt`), `package-lock.json`, and
`tauri.conf.json` (the installer's version). Nothing in `src-tauri/src` reads
`CARGO_PKG_VERSION` and the bundle version comes from the Tauri config, so `Cargo.toml` and
`Cargo.lock` are deliberately left alone.

CI runs that script twice: once per build job, so the artifacts carry the right version, and
once in the itch job, to commit the same bump back. That second run is what keeps the repo
honest — the build jobs stamp into workspaces that are then thrown away, so without it
`package.json` would keep its old version and every build that is *not* the release workflow
would report that stale number in the About dialog: a local `npm run tauri build`,
`npm run export`, or a licensee building from source.

The tag is pushed before the branch update, because the tag is what the next run reads to
compute the following version. If `main` moved during the ~45‑minute build, or branch
protection refuses the push, the fast‑forward fails and the job emits a warning rather than
failing — the release is already out and correctly tagged, and the bump can be applied
afterwards with `git cherry-pick <tag>`.

**Code signing.** Unsigned Windows binaries trip SmartScreen, and Smart App Control blocks
them outright (the `os error 4551` noted in `src-tauri/Cargo.toml`). `src-tauri/tauri.windows.conf.json`
is merged automatically into every Windows build and points Tauri's `signCommand` at
`scripts/sign.ps1`, which is driven entirely by environment variables — an unconfigured
machine still builds, it just builds unsigned and says so. Set `GAB_SIGN_METHOD` to
`trustedsigning` (Azure Trusted Signing — cheapest sane option for a solo dev, no hardware
token), `signtool` (an OV/EV cert on a token or in the cert store), or `custom` (any other
cloud‑HSM provider); see the header of `scripts/sign.ps1` for the variables each one needs.
In CI the same variables come from repository secrets, and `trustedsigning` additionally
installs Microsoft's `sign` dotnet tool on the runner. Tauri throws away the sign command's
output — a failure shows up only as ``failed to bundle project: `failed to run powershell` `` —
so `sign.ps1` mirrors every run to `sign.log` in the repo root, which the release workflow
prints when a Windows build fails.

Repository secrets, by method (Settings → Secrets and variables → Actions). `GAB_SIGN_METHOD`
is the switch: leave it unset and the release still builds, unsigned.

| Method | Secrets |
| --- | --- |
| `trustedsigning` | `GAB_SIGN_ENDPOINT`, `GAB_SIGN_ACCOUNT`, `GAB_SIGN_PROFILE`, plus `AZURE_CLIENT_ID` / `AZURE_TENANT_ID` / `AZURE_CLIENT_SECRET` for the service principal |
| `signtool` | `WINDOWS_CERTIFICATE` (base64 `.pfx`), `WINDOWS_CERTIFICATE_PASSWORD`; `GAB_SIGN_THUMBPRINT` only to disambiguate a store holding several certs |
| `custom` | `GAB_SIGN_COMMAND` (`{FILE}` is replaced with the path) |

`GAB_SIGN_TIMESTAMP_URL` is optional everywhere and defaults to DigiCert's RFC‑3161 server.

The `signtool` path imports the `.pfx` into the runner's `CurrentUser\My` store and exports the
certificate's thumbprint for `sign.ps1`; the file is deleted right after the import. Because a
`.pfx` carries an exportable private key, that path is for self-signed or enterprise-internal
certificates — a publicly trusted code-signing key has had to live on hardware or in a cloud HSM
since June 2023, which is what `trustedsigning` and `custom` are for.

Two things the bundler does not cover, both handled explicitly in the release workflow: the
portable exe is copied out of `target/release` rather than produced by the bundler, so it gets
its own `sign.ps1` call, and every staged `.exe` is then checked with `Get-AuthenticodeSignature`
— anything not `Valid` fails the release, because a signature that doesn't chain to a trusted
root looks fine on the build machine and trips SmartScreen on every customer's.

**Installers.** NSIS installs **per‑user** (`installMode: currentUser`) so there is no UAC
prompt — an admin elevation on first run costs more conversions than a per‑machine install
is worth. English and German, no language picker.

**Attributions.** Generated, not hand‑written — rerun `npm run licenses` whenever
dependencies change. It emits three artifacts:

| Artifact | Size | Consumer |
| --- | --- | --- |
| `THIRD-PARTY-LICENSES.md` | ~2.1 MB | Humans / compliance review; bundled + shipped beside the portable exe |
| `src/generated/thirdParty.json` | ~52 KB | The About dialog's component list |
| `src/generated/thirdPartyTexts.json` | ~2.1 MB | Individual license texts, fetched only on expand |

The generator detects the workspace's own crates structurally (a `Cargo.lock` entry with no
`source` is local), so adding another path crate needs no edit, and it fails loudly on any
dependency with a copyleft, noncommercial, or missing license. The notices ship embedded in
the binary (Settings → **About** → *Third-party licenses*), as a bundled installer resource,
and as a file beside the portable exe.
