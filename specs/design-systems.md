# Design systems (versioned, licensed, non-destructive import)

## Goal

A project keeps reusable **design systems**: tokens, component stylesheets, fonts and assets with
a licence on every file. The user imports a design-system package (a ZIP archive), turns a
selection of its licensed resources into an immutable **version**, and applies one version to
several HTML artifacts (prototypes on the design canvas, `specs/design-canvas.md`). Everything is
local. Nothing is fetched: a font that exists only at a network address is reported as
unavailable and its fallback stack is used. This follows the design-system part of
`specs/dashboard-motion-parity.md`; no code was copied from any product.

## Ownership

The workspace's Local Host owns the library. The artifact service of the host that owns the
workspace adds the operations (`withDesignSystems`, `packages/services/src/artifacts/designSystems.ts`).
Every call carries `taskId`, `workspacePath` and the optional `workspaceIdentity`, and the Host
refuses a task that does not belong to that workspace, exactly like `createDesignDocument`. The
renderer reaches the operations through the workspace's own `IArtifactService`, so a remote
workspace keeps its library on the remote host. Main has no role. All file I/O is asynchronous.
One import per system runs at a time: a file lock on the system's state file serializes Host
processes that share the folder.

## Package format

The archive holds `design-system.json` at its root, or inside one top-level folder (as Finder
creates). Contract (`@orvlet/shared/design-systems`, validated at runtime):

- `schema: 1`, `id` (`[a-z0-9][a-z0-9-]{0,63}`), `name`, `version` (`[0-9A-Za-z.+-]{1,32}`),
  optional package `license` (an SPDX expression such as `MIT` or `OFL-1.1`, or `LicenseRef-…`).
- `tokens`: flat map of up to 500 names (`[a-z0-9][a-z0-9.-]*`) to values of at most 200
  characters. A value may not contain `url(`, `@`, `;`, `{`, `}`, `<`, `>`, `\` or a quote
  mismatch, so tokens can never load anything or break out of a declaration.
- `components`: `{ name, path, license? }`, each a `.css` file. A component stylesheet that uses
  `@import` or `url(` is refused (it could load a resource the version does not contain).
- `assets`: `{ path, license?, source? }`, images (`png jpg jpeg gif webp avif svg`).
- `fonts`: `{ family, path?, url?, license?, weight?, style?, fallback }`. A font with `path`
  must be `woff2 woff ttf otf`. A font with only `url` is **network-only**.

An item's licence is its own `license`, else the package `license`. `NONE`, `NOASSERTION`, an
empty value or a missing value means **unlicensed**. Tokens carry the package `license`; a package without one has
unlicensed tokens, which are listed but cannot enter a version.

## Import

`importDesignSystem({ taskId, workspacePath, workspaceIdentity?, archivePath })`:

1. The archive must be a regular file (not a link) of at most 32 MiB. The Host hashes it
   (SHA-256) before reading entries and again after the write phase, and reports both hashes. It
   opens the archive read-only and never moves, rewrites or deletes it.
2. Bounds: at most 2,000 entries, 64 MiB declared unpacked in total, 8 MiB per file, and a
   compression ratio of at most 200:1 per entry. Decompression is limited to the declared size and
   checked against the entry CRC. A corrupt or ambiguous central directory, ZIP64, multi-part
   archives, overlapping entry data and an archive over a total bound are refused as a whole; nothing is written.
3. Per-entry refusals (the entry is refused, the rest continue): absolute paths, drive letters,
   backslashes, `.`/`..` segments, names that are not valid UTF-8, symbolic links and other
   non-file types, encrypted entries, unsupported compression, a per-file size or ratio over its bound, CRC or size
   mismatch, and names that collide case-insensitively (every member of the colliding group is
   refused, since which one is meant is ambiguous). A refused entry's bytes are never written, and an item whose entry was refused is `missing`.
   macOS `__MACOSX/` metadata and `.DS_Store` files are ignored.
4. Every manifest item gets one outcome. Declared files missing from the archive are `missing`.
   Each safe token gets the outcome of the manifest that holds it (or `unlicensed`); an unsafe
   token is `refused`. Network-only fonts are `network-unavailable` (never fetched). Unlicensed items are imported
   but marked `unlicensed — not applied` and cannot enter a version. Archive files the manifest
   does not declare are `unsupported`: they are not imported and stay recoverable in the original
   archive.
5. Write phase into `<workspace>/design/systems/<id>/package/`, per file, compared with the
   SHA-256 the previous import wrote (`.import/state.json`):
   - destination equals incoming: `unchanged`, not written;
   - no destination and no previous import of it: `added`;
   - destination equals the previous import (not edited) and incoming differs: `updated`;
   - otherwise the destination was edited or deleted by the user: `conflict`. The destination is
     kept, and the incoming file is written to `.import/review/<importId>/<path>` for review.
   Writes are atomic (temporary file and rename), refuse symbolic-link targets and parents, and
   re-check containment with `realpath`.
6. **Identical import is a no-op.** When the archive hash equals the last import's hash and every
   item is `unchanged` (or has the same non-writing outcome as before), the Host writes nothing at
   all (no state, report or review file) and returns the report with `noop: true`.
7. Otherwise the report (`.import/reports/<importId>.json`) and state are saved. Reports survive
   restart and are listed by `listDesignSystems`.

## Versions

`createDesignSystemVersion({ …scope, systemId, version?, selection })` selects tokens, components,
assets and fonts by name/path from the package's current working copy (user edits included). Each
selected item must be declared, present, valid and licensed; a network-only font cannot be
selected. Any refusal names every rejected item and writes nothing. The snapshot
`<workspace>/design/systems/<id>/versions/<version>/` holds `version.json` (name, version,
creation time, per-file path, SHA-256, size, licence, the archive hash and import id that brought
it, and whether the user edited it after import), the generated `tokens.css` and copies of the
selected files. It is written to a temporary folder and renamed, never changed afterwards.
Creating the same version again with identical content returns it (`created: false`); a different
selection under an existing version name is refused.

`tokens.css` contains `:root { --ds-<token>: <value>; }`, one `@font-face` per selected local font
with a relative `url()`, and for each selected font `--ds-font-<family>: "<family>", <fallback>`.

## Applying a version

`applyDesignSystem({ …scope, artifactPath, systemId, version })` works on an HTML file inside the
workspace. The Host copies the version's `tokens.css`, components, fonts and assets into
`<artifact folder>/design-systems/<id>@<version>/` (an existing copy with different bytes is a
user edit and refuses the apply), replaces the block between
`<!-- orvlet-design-system:begin -->` and `<!-- orvlet-design-system:end -->` (inserted before
`</head>` when absent) with stylesheet links plus `preload` links for fonts and assets, and
captures a new artifact version (`specs/artifacts.md`). The links make every file part of the
captured version, so the sandbox renders the system offline. Applying the same version again
captures no new version. Switching versions relinks the page and leaves the earlier copy in place.

## Interface

`listDesignSystems` returns each system's name, package version, selectable resources (with
licence and the reason a resource cannot be selected), version names and the ten newest import
reports.

The design canvas has a **Design system** row (main window only; a task window's read-only lease
refuses every design-system call): **Import package…** opens the native file dialog through
`IPlatformService.selectFile`, then shows the per-item report; **Resources for a new version**
lists the resources with checkboxes (licensed, available ones preselected; unlicensed and
network-only ones disabled with their reason) and a version name; a select lists versions;
**Apply to prototypes** applies the chosen version to every prototype on the board.

## Limits

No package registry, network font download, automatic merge of conflicts or deletion of imported
files exists. Markdown slide decks are not styled by a design system.

## Verification

Executed (row 1575, `docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1575/`):
`packages/services/test/designSystems.test.ts` 6/6, including hostile archives; `pnpm typecheck`;
`pnpm architecture:check`; focused oxlint; the built-desktop scenario
`tests/fixtures/editor-design-rows-real-app.mjs 1575`, 8/8 (import, version, apply to two
prototypes with the rendered tokens checked in both sandbox guests, an identical no-op, an edited
conflict, restart). Not run: the full test suite, an installed app, remote-workspace routing.
