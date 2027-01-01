# Release notes

Every release keeps its GitHub Release notes in `docs/releases/vX.Y.Z.md`.
The Release workflow reads that file from the tagged commit and publishes it
as the release body with the title `BioViewer for Tern vX.Y.Z`. Do not use
GitHub's generated notes.

## Writing rules

- Commit `docs/releases/vMAJOR.MINOR.PATCH.md` with the release; the filename
  must match the tag exactly.
- Open with a one-to-three sentence summary of what changed for users. Mention
  the main feature, engine, or fix, not the commit list.
- Write from the user's side: observable behavior, formats, shortcuts, and
  upgrade steps. Leave out commit hashes, file paths, internal refactors,
  test-only changes, and CI details unless they change what users can do.
- Use only the sections that apply, in this order:
  `## Added`, `## Changed`, `## Fixed`, `## Removed`,
  `## Breaking changes`, `## Upgrade notes`.
  Each bullet is one short sentence or paragraph; put the user-visible effect
  first, then the detail.
- Add `## Upgrade notes` when users must reinstall remote hosts, change a
  setting, or take any other manual step. Keep it short; if install steps are
  unchanged, say so or omit the section.
- Always end with `## Install` using the current requirements and commands
  from the README, then the compare link for the previous tag:
  `**Full changelog**: https://github.com/shuuul/tern-bioviewer/compare/vPREV...vNEXT`.
  Omit the compare link for the first release.

## Template

```markdown
One short paragraph about this release.

## Added

- A user-visible addition.

## Changed

- A user-visible change.

## Fixed

- A user-visible fix.

## Upgrade notes

- What users need to do, if anything.

## Install

Requires Tern 1.0.1 or later on a desktop (macOS or Linux) and Node.js 24 or
later; iOS and the Tern web tab are not supported. Download `bioviewer.tar.gz`,
then run:

```sh
tar -xzf bioviewer.tar.gz
node -p 'process.execPath' > bioviewer/node.path
tern plugin install ./bioviewer
```

For upgrades, add `--force` to the install command. Install the same release on
the desktop and each remote source host you want to preview. See the
[README](https://github.com/shuuul/tern-bioviewer/blob/vX.Y.Z/README.md) for
details.

**Full changelog**: https://github.com/shuuul/tern-bioviewer/compare/vPREV...vX.Y.Z
```

## Release checklist

1. Upgrade dependencies and run the checks in the README.
2. Bump `package.json`, `package-lock.json`, and `plugin/plugin.toml` to the
   same version.
3. Write `docs/releases/vX.Y.Z.md` following the rules above.
4. Commit, tag `vX.Y.Z` with an annotated tag, and push the commit and tag.
5. Run `gh workflow run release.yml --ref vX.Y.Z`.
6. Review the draft GitHub Release (title, notes, and `bioviewer.tar.gz` asset),
   then publish it.
