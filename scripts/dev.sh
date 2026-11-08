#!/bin/sh
# Dev loop: rebuild the viewer bundle and reload the plugin.
set -e
cd "$(dirname "$0")/.."
npm run build
tern plugin reload bioviewer
