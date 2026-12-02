#!/bin/sh
# Install a complete, relocatable BioViewer bundle from this checkout.
set -eu

ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
DEST=${TERN_BIOVIEWER_INSTALL_DIR:-"$HOME/Library/Application Support/Tern/plugins/bioviewer"}

if [ ! -f "$ROOT/viewer/dist/index.html" ]; then
  echo "Build the viewer first: npm install && npm run build" >&2
  exit 1
fi

mkdir -p "$DEST/server" "$DEST/viewer/dist"
cp "$ROOT/plugin/plugin.toml" "$ROOT"/plugin/*.luau "$ROOT/plugin/preview.css" "$DEST/"
cp "$ROOT/server/serve.mjs" "$ROOT/server/launch.mjs" "$ROOT/server/tunnel.mjs" "$DEST/server/"
cp -R "$ROOT/viewer/dist/." "$DEST/viewer/dist/"
# Resolve version-manager shims now; GUI daemons may not have their config.
node -p 'process.execPath' > "$DEST/node.path"

printf 'Installed BioViewer → %s\n' "$DEST"
printf 'Reload with: tern plugin reload bioviewer\n'
