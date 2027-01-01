# BioViewer for Tern

BioViewer opens structure, cryo-EM, crystallography, small molecule, Chimera
marker, and sandboxed read-only PyMOL `.pse` files in a clean, full-pane
MolStudio WebView (no extra server chrome or classic viewer). Tern keeps the
preview beside your work and renders it locally.

![The 6GIQ structure in MolStudio, filling a zoomed Tern pane beside the Files tree](docs/screenshots/tern-preview.jpeg)

## Key features

- **Single BioViewer workspace per Tern tab (native Browser Block)**: Opens
  files in a native Tern Browser block rendering MolStudio's `<StudioWorkspace>`
  with its full tab bar, Grid overview, and camera-synced Split View. The
  Browser block's URL toolbar is hidden automatically whenever a Tern tab shows
  BioViewer (and restored automatically in tabs with ordinary browser blocks).
  Opening additional files in the same Tern tab loads them directly into the
  active BioViewer tab without spawning extra panes or reloading the bundle.
  Multi-finger trackpad gestures stay inside MolStudio without affecting Tern's
  global UI or idling out after 30 seconds.
- **Fast startup & remote compression**: Reuses one shared per-host server on a
  stable loopback port with build-time Brotli/gzip precompression, fingerprinted
  immutable asset caching (`app.js`/`app.css`), and streaming gzip (level 6,
  `>=16 KiB`) for data files.
- **Built-in WASM analysis engines**: Ships all seven MolStudio WebAssembly
  engines and workers (scene reactor, surface/superposition/morph, metrics/volume ops/SASA/
  Jiggle Fit/waters/pockets, FlashVESPER Mode B map fitting, crystallography
  MTZ/SF-CIF 3D FFT, MD trajectory decoding, and optional DAQ cryo-EM
  validation) alongside publication PNG/TIFF/JPEG, MP4/WebM, 3D geometry, and
  Blender exports.
- **Extended databases & docking/Cryo-EM tools**: Fetch PDB, X-ray Density,
  AlphaFold DB, EMDB, PubChem, PDB CCD, SMILES 3D, and ESM Atlas from the `+`
  menu, browse host files directly, browse `.pdbqt`/`.sdf` docking poses and
  biological assemblies, or inspect RELION `.star`/CryoSPARC `.cs`/`.mrcs` 2D
  classes.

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
| Structures | `.pdb`, `.ent`, `.cif`, `.mmcif`, `.mcif`, `.bcif`, `.gro`, `.xyz`, `.pqr` |
| Density & field maps | `.mrc`, `.map`, `.ccp4`, `.dsn6`, `.brix`, `.cube`, `.cub`, `.dx`, `.dscif` |
| Crystallographic data | `.mtz`, `.sfcif`, `.sf`, `.sf.cif` |
| Small molecules | `.sdf`, `.sd`, `.mol`, `.mol2`, `.pdbqt` |
| Chimera markers | `.cmm` |
| PyMOL sessions | `.pse` (sandboxed read-only import; no Python execution) |

All listed formats also accept a `.gz` suffix.

## Remote files

Install BioViewer on the machine running the Tern window and on every source
host. Browse the remote host's Files pane and open a file there. Tern forwards
the source host's loopback HTTP through its existing connection. Viewer assets
(`.js`, `.css`, `.wasm`) are streamed with Brotli or gzip HTTP compression, and
the source host streams gzip at level 6 for uncompressed data files of at least
16 KiB (including local previews). Smaller files and existing `.gz` files are
sent unchanged. The local WebView inflates the payload before MolStudio loads
it.

Remote forwarding must be allowed by the host's `access.toml`. Each preview
opens in a native Tern Browser block that stays interactive without idling out;
closing the block shuts down its loopback server after a short reload grace
period. MolStudio exports are saved to `exports/` in the source host's
BioViewer plugin-data directory.

## Installation

Use Tern 1.0.1 or later on a desktop and Node.js 24 or later. BioViewer has
been tested with a macOS 14+ desktop client and macOS and Linux source hosts;
it does not run on iOS or in Tern's web tab, which cannot run host halves.
Install the same release on the desktop and on each remote source host you
want to preview. Installing a Tern plugin runs its code with your user's
access; BioViewer starts a local Node service on loopback with a per-launch
token.

### Install a release

Download `bioviewer.tar.gz` from the [GitHub releases](https://github.com/shuuul/tern-bioviewer/releases).
In a shell on each machine that needs the plugin, run:

```sh
tar -xzf bioviewer.tar.gz
node -p 'process.execPath' > bioviewer/node.path
tern plugin install ./bioviewer
```

The archive includes the Node service and built WebView. For upgrades, add
`--force` to the install command. The `node.path` file records that machine's
Node executable for the Tern daemon. Refresh it if the executable moves, or
set `BIOVIEWER_NODE` in the daemon's environment.

Git installs (`tern plugin install github.com/…`) are not supported: the
package needs the built WebView and Node service, which the release archive
ships. Use the archive or build from source below.

### Build from source

```sh
npm ci
npm run build
TERN_BIOVIEWER_INSTALL_DIR="$(tern plugin dir)/bioviewer" ./scripts/install-macos.sh
tern plugin reload bioviewer
```

The source installer also works on Linux with the explicit destination above.

For development, link the plugin directory instead of copying the bundle:

```sh
npm ci
npm run build
node -p 'process.execPath' > plugin/node.path
tern plugin link plugin
```

## Development checks

```sh
npm run typecheck
npm run build
npm test
npm run verify:gestures
tern plugin test plugin
```

`npm run verify:gestures` drives a live Tern window (`tern --control`) to verify
URL-bar hiding, outer Tern gesture isolation (`font_size` unchanged), and
two-finger scroll / pinch (`ctrl+wheel` & WebKit `gesturechange`) / drag
passthrough into MolStudio's 3D camera. `tern plugin test plugin` runs the
headless Tern scenarios in `plugin/tests/` (the package must be loadable;
shots go to a temporary directory outside the package).

### Releases

Keep the npm package, lockfile, and Tern manifest versions in sync. Write the
release notes in `docs/releases/vMAJOR.MINOR.PATCH.md` following
[`docs/releases/README.md`](docs/releases/README.md), and commit them with the
release. Push an annotated `vMAJOR.MINOR.PATCH` tag for the release commit,
then manually run the Release workflow from that tag:

```sh
gh workflow run release.yml --ref v0.4.0
```

The workflow runs the checks, publishes the notes file as the GitHub Release
body, and puts one portable archive on a draft GitHub Release. Review the draft
and publish it from GitHub.

### Standalone transport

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

## License

BioViewer glue code in this repository is distributed under the [MIT license](LICENSE).
Release archives bundle compiled `@molstudio/core`, `@molstudio/react`, and
`@molstudio/flashvesper` artifacts (academic and non-profit research licenses;
see `THIRD_PARTY_NOTICES.txt` in the built bundle).
