# Tern BioViewer

This plugin previews one source file per Tern block. The source host serves
file bytes and Tern renders MolStudio in the local window.

```mermaid
flowchart LR
    Open["Files pane, CLI, or Carly"] -->|routes or opens| Window["plugin/window.luau"]
    Window -->|cx.hosts:send serve| Host["plugin/host.luau"]
    Host -->|starts| Launcher["server/launch.mjs"]
    Launcher -->|spawns| Server["server/serve.mjs"]
    Window -->|opens Browser block| Browser["Tern Browser block"]
    Server -->|reads| File["Source file"]
    Server -->|streams via Tern| Preview["viewer/src/services/preview.ts"]
    Preview -->|loads & heartbeats| Studio["MolStudio"]
```

- `plugin/` contains the Tern manifest and Luau entry points. Use `tern plugin types` and `tern docs` from the installed Tern to check host and window APIs.
- `server/` contains the Node HTTP transport and its integration tests. Keep listeners on loopback, bind each server to its launch file, and authenticate file and API requests.
- `viewer/` contains the TypeScript and React viewer. Keep format-specific loading in the preview service, and keep all six MolStudio WASM modules and seven worker bundles staged under `viewer/dist/assets/` via `esbuild.js` and `viewer/src/services/studioEngines.ts`.
- Use Node.js 24 or later. Run `npm ci` to install, `npm test` for transport tests, `npm run typecheck` for types, and `npm run build` for the WebView bundle. Verify interactive WebGL and remote forwarding in a Tern window.
- `scripts/package-plugin.sh DESTINATION` stages a portable plugin from the production build. Keep the package, lockfile, and manifest versions in sync. The manually dispatched `.github/workflows/release.yml` builds a tagged release and uploads one archive to its GitHub Release draft.
