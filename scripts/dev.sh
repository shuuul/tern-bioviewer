#!/bin/sh
# Dev loop: rebuild the viewer bundle and reload the plugin.
set -e
cd "$(dirname "$0")/.."
npm run build
node -p 'process.execPath' > plugin/node.path
tern plugin reload bioviewer
