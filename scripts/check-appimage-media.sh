#!/usr/bin/env bash
# Run on the build host. A working system GStreamer installation can hide an
# empty AppImage plugin directory when testing the loose Tauri executable.
set -euo pipefail
if [[ $# != 1 || ! -x "$1" ]]; then
  echo "Usage: bash $0 path/to/GAB.AppImage" >&2
  exit 1
fi

image=$(realpath "$1")
work=$(mktemp -d)
trap 'rm -r -- "$work"' EXIT
(cd "$work" && "$image" --appimage-extract >/dev/null)
export APPDIR="$work/squashfs-root"
hook="$APPDIR/apprun-hooks/linuxdeploy-plugin-gstreamer.sh"
if [[ ! -f "$hook" ]] || ! grep -Fq "linuxdeploy-plugin-gstreamer.sh" "$APPDIR/AppRun"; then
  echo "Missing AppImage GStreamer hook. Check bundleMediaFramework." >&2
  exit 1
fi
# Use the packaged scanner and plugins with a fresh registry, as on first launch.
source "$hook"
export LD_LIBRARY_PATH="$APPDIR/usr/lib"
export GST_REGISTRY_1_0="$work/registry.bin"
if [[ ! -x "$GST_PLUGIN_SCANNER_1_0" ]]; then
  echo "Missing bundled gst-plugin-scanner" >&2
  exit 1
fi
for element in appsink autoaudiosink playbin matroskademux vp8dec; do
  if ! gst-inspect-1.0 "$element" >/dev/null; then
    echo "Cannot load bundled GStreamer element: $element" >&2
    exit 1
  fi
done
