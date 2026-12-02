#!/bin/sh
# Install a complete, relocatable BioViewer bundle from this checkout.
set -eu

ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
DEST=${TERN_BIOVIEWER_INSTALL_DIR:-"$HOME/Library/Application Support/Tern/plugins/bioviewer"}

NODE_PATH=$(node -e '
  if (Number.parseInt(process.versions.node, 10) < 24) {
    console.error("Node.js 24 or later is required.");
    process.exit(1);
  }
  console.log(process.execPath);
')
STAGING=$(mktemp -d)
trap 'rm -r -- "$STAGING"' EXIT

"$ROOT/scripts/package-plugin.sh" "$STAGING/bioviewer"
mkdir -p "$DEST"
cp -R "$STAGING/bioviewer/." "$DEST/"
# Resolve version-manager shims now; GUI daemons may not have their config.
printf '%s\n' "$NODE_PATH" > "$DEST/node.path"

printf 'Installed BioViewer → %s\n' "$DEST"
printf 'Reload with: tern plugin reload bioviewer\n'
