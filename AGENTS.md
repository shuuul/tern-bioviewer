# Tern BioViewer

This plugin opens one BioViewer workspace (`<StudioWorkspace>`) per Tern tab in
a native Tern Browser block, reusing a shared per-host Node server and loading
additional files from the same Tern tab directly into the active BioViewer tab.

```mermaid
flowchart LR
    Open["Files pane, CLI, or Carly"] -->|routes or opens| Window["plugin/window.luau"]
    Window -->|cx.hosts:send open| Host["plugin/host.luau"]
    Host -->|reuses or starts| Launcher["server/launch.mjs"]
    Launcher -->|spawns shared workspace| Server["server/serve.mjs"]
    Window -->|opens/focuses Browser block + hides URL bar| Browser["Tern Browser block"]
    Server -->|precompressed assets + gzipped file bytes| Preview["viewer/src/services/preview.ts"]
    Preview -->|long-polls & loads into active tab| Studio["MolStudio StudioWorkspace"]
```

- `plugin/` contains the Tern manifest and Luau entry points. `window.luau` tracks one BioViewer Browser block per Tern tab and toggles `.tn-pane.web .kit-web-bar` via `tern.css("bioviewer-bar", ...)` only on tabs showing BioViewer. Use `tern plugin types` and `tern docs` from the installed Tern to check host and window APIs.
- `server/` contains the Node HTTP transport (`mode: "workspace"` shared per-host server on loopback port `47831` plus legacy `mode: "serve"`) and its integration tests. Keep listeners on loopback, serve only explicitly opened or allowlisted files, and authenticate file and API requests.
- `viewer/` contains the TypeScript and React viewer (`<StudioWorkspace>` with tab bar, Grid overview, Split View, and `HostFileProvider`). Keep format-specific loading in the preview service, keep build-time fingerprinted `.br`/`.gz` assets and all seven MolStudio WASM modules and seven worker bundles staged under `viewer/dist/assets/` via `esbuild.js` and `viewer/src/services/studioEngines.ts`.
- `plugin/tests/` holds the headless Tern scenarios run by `tern plugin test plugin`. Keep `min_tern_version` out of `plugin/plugin.toml` unless the minimum moves to Tern 1.0.8 or later, since older Tern rejects that key as an unknown field.
- Use Node.js 24 or later. Run `npm ci` to install, `npm test` for transport tests, `npm run typecheck` for types, `npm run build` for the WebView bundle, `npm run verify:gestures` to verify URL-bar hiding, Tern gesture isolation, and multi-finger scroll/pinch/drag passthrough into MolStudio's 3D camera in a live Tern window, and `tern plugin test plugin` for the Tern plugin scenarios.
- `scripts/package-plugin.sh DESTINATION` stages a portable plugin from the production build. Keep the package, lockfile, and manifest versions in sync, and write the release notes in `docs/releases/vX.Y.Z.md` following `docs/releases/README.md`. The manually dispatched `.github/workflows/release.yml` verifies versions and notes, builds a tagged release, and publishes the notes and one archive to its GitHub Release draft.
