#!/bin/sh
set -eu

if [ "$#" -ne 1 ] || [ -z "$1" ]; then
  echo "Usage: $0 DESTINATION" >&2
  exit 1
fi

ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
DEST=$1

if [ -e "$DEST" ] || [ -L "$DEST" ]; then
  echo "Destination already exists: $DEST" >&2
  exit 1
fi

for file in index.html assets/app.js assets/app.css THIRD_PARTY_NOTICES.txt; do
  if [ ! -s "$ROOT/viewer/dist/$file" ]; then
    echo "Missing viewer/dist/$file. Run npm ci && npm run build first." >&2
    exit 1
  fi
done

mkdir -p "$DEST/server" "$DEST/viewer/dist"
cp "$ROOT/plugin/plugin.toml" "$ROOT"/plugin/*.luau "$ROOT/plugin/preview.css" "$DEST/"
cp "$ROOT/server/serve.mjs" "$ROOT/server/launch.mjs" "$ROOT/server/tunnel.mjs" "$DEST/server/"
cp "$ROOT/viewer/dist/index.html" "$DEST/viewer/dist/"
cp -R "$ROOT/viewer/dist/assets" "$DEST/viewer/dist/"
cp "$ROOT/LICENSE" "$ROOT/viewer/dist/THIRD_PARTY_NOTICES.txt" "$DEST/"
