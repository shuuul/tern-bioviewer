# Tern BioViewer

This plugin previews one source file per Tern block. The source host serves
file bytes and Tern renders MolStudio in the local window.

```mermaid
flowchart LR
    Open["Files pane, CLI, or Carly"] -->|routes or opens| Window["plugin/window.luau"]
    Window -->|opens on source host| Block["plugin/host.luau"]
    Block -->|starts| Launcher["server/launch.mjs"]
    Launcher -->|spawns| Server["server/serve.mjs"]
    Block -->|keeps alive| Server
    Server -->|reads| File["Source file"]
    Server -->|streams via Tern| Preview["viewer/src/services/preview.ts"]
    Preview -->|loads| Studio["MolStudio"]
```

- `plugin/` contains the Tern manifest and Luau entry points. Use `tern plugin types` and `tern docs` from the installed Tern to check host and window APIs.
- `server/` contains the Node HTTP transport and its integration tests. Keep listeners on loopback, bind each server to its launch file, and authenticate file and API requests.
- `viewer/` contains the TypeScript and React viewer. Keep format-specific loading in the preview service.
- Run `npm ci` to install, `npm test` for transport tests, `npx tsc -p viewer/tsconfig.json` for types, and `npm run build` for the WebView bundle. Verify interactive WebGL and remote forwarding in a Tern window.
