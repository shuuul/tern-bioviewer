# BioViewer for Tern

A [Tern](https://stencil.so/tern) plugin that brings the
[BioViewer](https://github.com/shuuul/bioviewer) VS Code extension's molecular
visualization to the terminal: PDB/mmCIF structures, EM density maps, small
molecules and Chimera marker files, rendered by [Mol*](https://molstar.org/).

## Architecture

Tern blocks draw native UI node trees — there is no WebGL in a block — so the
viewer is split in three:

```
plugin/ (Luau, in the session daemon)
  window.luau  routes .pdb/.cif/.mrc/.sdf/.cmm(+ .gz) opens to the block
  host.luau    the "BioViewer" block: status, object list, events, load input

server/serve.mjs (Node ≥18, zero deps)
  one process per machine: serves the viewer bundle, streams local files,
  holds the command queue the block pushes to and the state it polls

viewer/ (React + @molstudio/react + Mol*)
  studio page (/)   — MolStudio objects list + inspector, like the VS Code UI
  classic page (/classic) — Mol*'s own full viewer
```

The block spawns the server with `setsid` (it survives plugin reloads and
daemon restarts), then `cx:open`s the viewer URL, which Tern turns into a
browser pane. Loads queue on the server, so a file opened before the pane
exists still lands.

## Install

```sh
cd tern-bioviewer
npm install
npm run build            # writes viewer/dist
tern plugin link plugin  # live-reloads on `tern plugin reload bioviewer`
```

Requires `node` on PATH. Exported images land in
`<state>/plugin-data/bioviewer/exports/`.

## Deploying the two halves

A plugin has **two halves that live on different machines** (Tern
architecture):

| Half | File | Runs where | Install |
| --- | --- | --- | --- |
| host | `host.luau` | the daemon / pane machine | `tern plugin link plugin` (this machine) |
| window | `window.luau` | **every window's own machine** | see below |

When your Tern window attaches to a remote daemon (e.g. metacube via
SSH), `tern open` routes run on the **window machine**, so `window.luau` must
be in the Mac's plugins folder too. The host half stays on the daemon machine
(that's where the files and the Mol* server are).

On the Mac:

```sh
git clone git@github.com:shuuul/tern-bioviewer.git && cd tern-bioviewer
./scripts/install-macos.sh        # copies plugin/ to ~/Library/Application Support/Tern/plugins/bioviewer
```

then reload (Preferences › Plugins, or `tern plugin reload bioviewer` from a
session). The clone only needs `plugin/` — the viewer bundle and server stay
on the daemon machine.

## Usage

- Right-click / open any supported file — `.pdb .ent .cif .mmcif .mcif .mrc
  .map .ccp4 .sdf .sd .mol .mol2 .pdbqt .cmm` (each also `.gz`) — it opens in
  a BioViewer block. Preview and replace opens stay text.
- Palette: **BioViewer: Open** for an empty block;
  **BioViewer: Toggle structure files opening in BioViewer** switches routing.
- In the block's input: a path, `pdb 6giq`, `af P69905`, `emdb 1832`.
  Enter loads; `o` opens the viewer pane; Esc clears.
- "Open with › BioViewer" on a matching file opens the block without taking
  over the default.
## Dev

```sh
./scripts/dev.sh         # rebuild + reload
tern plugin types DIR    # tern.d.luau for luau-lsp; luau-analyze --defs works too
```

The viewer is testable without Tern: `BIOVIEWER_PORT=4877 node
server/serve.mjs`, open `http://127.0.0.1:4877/`, then drive it with
`POST /api/load` (`{"command":"loadFile","path":"...","loadCommand":"loadStructure","format":"mmcif","label":"x","isCompressed":false}`).

## Known gaps vs the VS Code extension

- The block shows the object list and event log; per-object
  representation/color/opacity edits happen in the MolStudio panel for now.
- `tern serve`/`tern shot` (headless) don't load real plugins, so block-level
  testing needs a real window.
- Exported files save to the plugin data dir rather than prompting a dialog.
