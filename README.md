# BioViewer for Tern

BioViewer opens structure, EM density, small molecule, and Chimera marker files
in an embedded MolStudio preview. Tern keeps the preview beside your work and
renders it in the window's WebView.

![The 6GIQ structure in MolStudio, filling a zoomed Tern pane beside the Files tree](docs/screenshots/tern-preview.jpeg)

## Key features

- **File previews** open in a Tern pane and resize with it. MolStudio provides
  controls for representations, colors, opacity, and image exports.
- **Remote files** are served from their source host and rendered in the local
  Tern window. Large files are compressed in transit.
- **Agent access** lets a terminal agent or Carly open a specific file.

## Open a file

Open the file from Tern's Files pane, or choose **Open with BioViewer** from its
context menu. To expand the preview across the tab, focus its block and use
Tern's **Zoom block** shortcut (`Shift+Cmd+Enter` on macOS). If the WebView has
keyboard focus, press `Esc` first. Tern's text preview, replace, and
line-specific opens keep their usual behavior.

### Open from an agent

An agent running inside the Tern session can use `tern open "/absolute/path.mrc"`.
Run the command in a pane on the file's host with a desktop window showing that
session, so the window can route the open to BioViewer. If Tern handles a
remote CLI open in the daemon without a window route, use the Files pane or
the Carly export.

A Carly agent can open a file directly on the active host:

```lua
return await(plugins.bioviewer.open_file("/absolute/path.mrc"))
```

Carly returns the preview pane ID. Switch to the host that owns the file before
calling the export.

## Supported formats

| Type | Extensions |
| --- | --- |
| Structures | `.pdb`, `.ent`, `.cif`, `.mmcif`, `.mcif` |
| Density maps | `.mrc`, `.map`, `.ccp4` |
| Small molecules | `.sdf`, `.sd`, `.mol`, `.mol2`, `.pdbqt` |
| Chimera markers | `.cmm` |

All listed formats also accept a `.gz` suffix.

## Remote files

Install BioViewer on the machine running the Tern window and on every source
host. Browse the remote host's Files pane and open a file there. Tern forwards
the source host's loopback HTTP through its existing connection. The source
streams gzip at level 1 for uncompressed files of at least 1 MiB, including
local previews. Smaller files and existing gzip files are sent unchanged.
The local WebView inflates the payload before MolStudio loads it.

Tern 0.9.41 or later is required on macOS 14+ or Linux. Remote forwarding must
be allowed by the host's `access.toml`. Tern activates pointer input after a
click in the preview and suspends an unfocused WebView after 30 seconds. Click
it again to resume. MolStudio exports are saved to `exports/` in the source
host's BioViewer plugin-data directory.

## Install

Requires Node 18 or later. Build the bundle, then install it into the active
Tern plugin directory on each machine:

```sh
npm ci
npm run build
TERN_BIOVIEWER_INSTALL_DIR="$(tern plugin dir)/bioviewer" ./scripts/install-macos.sh
tern plugin reload bioviewer
```

The installer also works on Linux with the explicit destination above. It
records the current Node executable in `node.path` for the GUI daemon.
Reinstall if the executable moves, or set `BIOVIEWER_NODE` to override it.

For development, link the plugin directory instead of copying the bundle:

```sh
npm ci
npm run build
node -p 'process.execPath' > plugin/node.path
tern plugin link plugin
```

## Development checks

```sh
npm test
npx tsc -p viewer/tsconfig.json
npm run build
```

The loopback service ties each preview to one source file and expires about a
minute after its block stops polling. To run the transport separately, pass an
absolute file path to the launcher:

```sh
printf '%s\n' '{"mode":"serve","dataDir":"/tmp/bioviewer","file":"/absolute/path.mrc"}' | node server/launch.mjs
```

The launcher returns `port` and `token`. Open its loopback URL with
`?token=TOKEN` to view the file. The optional standalone SSH transport takes
`{"mode":"tunnel","target":"my-ssh-alias","port":12345,"token":"REMOTE_TOKEN","dataDir":"/tmp/bioviewer"}`
on stdin and returns an authenticated local endpoint.
