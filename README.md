# BioViewer for Tern

A Tern plugin for molecular structures, EM density maps, small molecules and
Chimera marker files, using Mol* and MolStudio.

## Current support

Structure and map files open in a native block that embeds the interactive
MolStudio or classic Mol* page. The block runs on the file's machine; Tern draws
the page in the window's web engine. On a remote host, Tern loads the page and
its relative fetches through that host's link, so the viewer is rendered
locally without a tunnel.

Verified on Tern 0.9.41 (`efce075`), macOS window + Linux remote host:

- A browser block on a remote session renders `file:///tmp/...` through the
  window's loopback proxy (`http://127.0.0.1:<port>/...`), and the page's
  JavaScript and WebGL run (`renderer=WebKit WebGL`).
- The embedded `web` element uses the same page path for a program on a remote
  host, so the block itself carries the viewer.

Limits: the `web` element is at most 60% of the window's height (16:10), takes
pointer input after a click, and idles after 30 seconds without focus (a click
restores it). Tern 0.9.41's browser automation still cannot open or list a
browser block on a remote pane (`not_found`; the `browser blocks` call does not
expose a remote browser), so the plugin embeds the page instead of opening a
full browser pane.

## Architecture

- `plugin/host.luau` runs on the file's machine. It owns the native control block,
  embeds the viewer page (`web`), queues loads, and polls viewer state.
- `plugin/window.luau` routes supported files to the block and exposes the
  palette commands.
- `server/launch.mjs` starts a detached Node child, waits for readiness through
  IPC, and returns its endpoint. It works on macOS and Linux without `setsid`.
- `server/serve.mjs` binds to `127.0.0.1`, serves the viewer, streams files and
  accepts commands/events. File access and APIs require a random token.
- `viewer/` runs MolStudio (`/`) or the classic Mol* viewer (`/classic`).

There is one shared server per machine. Opening another block replays its
queued loads. Exported images save under the source machine's plugin data
`exports/` directory.

## Install

Requires Node >=18. Build and install the **complete bundle** on a Mac:

```sh
npm install
npm run build
./scripts/install-macos.sh
tern plugin reload bioviewer
```

The installer copies the Luau entries, Node scripts and viewer assets to
`~/Library/Application Support/Tern/plugins/bioviewer`. It records the real Node
executable in `node.path`, so a GUI daemon does not depend on shell-only version
manager configuration. Reinstall after removing or upgrading that Node runtime.
`BIOVIEWER_NODE` can override the executable.

For development, link the checkout's plugin directory:

```sh
npm install
npm run build
node -p 'process.execPath' > plugin/node.path
tern plugin link plugin
```

The host half runs on each source machine; the window half must also be installed
on the machine displaying Tern. Remote rendering needs a host running Tern
0.9.41 or later on macOS 14+ or Linux, with `access.toml` `forward` not
`"off"` (the default is `"any"`). `TERN_BIOVIEWER_INSTALL_DIR` overrides the
bundle destination when using the installer.

## Usage

- Open `.pdb .ent .cif .mmcif .mcif .mrc .map .ccp4 .sdf .sd .mol .mol2
  .pdbqt .cmm`, each optionally followed by `.gz`.
- Preview, replace and line-specific opens stay text.
- Palette: **BioViewer: Open** or **BioViewer: Toggle structure files opening in
  BioViewer**.
- The block accepts a path, `pdb 6giq`, `af P69905` or `emdb 1832`.
- Enter loads; **Studio** and **Classic** switch the embedded page; **Reload**
  reloads it; Esc clears the input.
- **Open with > BioViewer** opens the native control block without taking over
  the default file handler.
- In a remote session, `tern open` typed in a remote shell can still be handled
  by the remote daemon as a file block before the window route sees it; use the
  Files pane, the palette, or **Open with > BioViewer** to open the block.

Representation, color and opacity edits happen in the MolStudio panel. Click the
embedded page once to give it the pointer and keyboard.

## Transport CLI

The standalone transport tools can be used without a Tern browser pane:

```sh
printf '%s\n' '{"mode":"serve","dataDir":"/tmp/bioviewer"}' | node server/launch.mjs
```

The launcher prints one JSON object containing `port` and `token`. Send the token
as `x-bioviewer-token` for `/api/*` and `/file`. A tunnel job takes
`{"mode":"tunnel","target":"my-ssh-alias","port":12345,"token":"REMOTE_TOKEN","dataDir":"/tmp/bioviewer"}`
on stdin. It verifies the remote authenticated endpoint before returning a local
loopback endpoint, and honors OpenSSH configuration and ProxyJump. This transport
was tested with a real remote file; the plugin itself no longer uses it, keeping
it for standalone runs and hosts running an older Tern without remote `web` page
loading.

## Development checks

```sh
npm test
npx tsc -p viewer/tsconfig.json
npm run build
./scripts/dev.sh
```

`npm test` covers detached startup, token gates, file bytes, command delivery,
object-state replacement, exports and SSH failure handling. Actual plugin and
WebGL verification requires a real Tern window; headless scenarios do not prove
that the interactive page rendered.
