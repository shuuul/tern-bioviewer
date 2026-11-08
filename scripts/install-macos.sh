#!/bin/sh
# Install the BioViewer plugin's window half on a Mac running Tern.
#
# The window half (routes, palette commands) runs from the window machine's
# own plugins folder — see tern's architecture docs. Run this on the Mac:
#
#   curl -fsSL https://raw.githubusercontent.com/shuuul/tern-bioviewer/main/scripts/install-macos.sh | sh
#
# or from a clone:  ./scripts/install-macos.sh
set -e

PLUGINS="$HOME/Library/Application Support/Tern/plugins"
DEST="$PLUGINS/bioviewer"

if [ -d "$(dirname "$0")/../plugin" ]; then
  SRC="$(cd "$(dirname "$0")/../plugin" && pwd)"
elif [ -d ./plugin ]; then
  SRC="$(cd ./plugin && pwd)"
else
  TMP=$(mktemp -d)
  trap 'rm -rf "$TMP"' EXIT
  REPO="${TERN_BIOVIEWER_REPO:-git@github.com:shuuul/tern-bioviewer.git}"
  git clone --depth 1 "$REPO" "$TMP/repo"
  SRC="$TMP/repo/plugin"
fi

mkdir -p "$PLUGINS"
# A linked or copied package at DEST: replace it wholesale.
rm -rf "$DEST"
mkdir -p "$DEST"
cp "$SRC/plugin.toml" "$SRC/host.luau" "$SRC/window.luau" "$DEST/"

echo "installed → $DEST"
echo "Reload in Tern: Preferences › Plugins › bioviewer › Reload, or from any"
echo "session: tern plugin reload bioviewer"
