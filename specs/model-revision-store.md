# Content-addressed model revisions

Row 2286 (`ModelRevisionStore.swift`). A finished model folder with a manifest (`flint-int4.json`, or the file hashes in `.orvlet-model.json`) is moved to `<models>/.revisions/<sha256 of the manifest>` and its public name becomes a symbolic link to that directory. The download install step does this after the blob-cache step.

- Two revisions have two hashes, so they coexist; the same manifest has one revision.
- If the revision already exists, the incoming folder is left where it is (no user data is deleted).
- `remove(digest:)` deletes that revision's directory and the links that point at it; other revisions and their links are untouched.
- A folder without a manifest, or already a link, is not moved.

Not covered: the pinned Node.js runtime for remote hosts uses the same content-addressed layout
(`node/.revisions/<sha256 of the runtime manifest>` with `node/<version>/<platform>` links;
`specs/ssh-remote-workspaces.md`, "Node.js runtime on demand"), beyond the model store's own copy.

## Upgrade and rollback (row 2666)

`upgradeModel {repository, id: <installed folder name>, source?, format?, revision?}` reads the repository again (its current commit, or the
40-hex pin in `revision`) and starts an ordinary download of it into staging, marked `upgradeOf`. A plain installed folder is first adopted into `.revisions/` (row 2286's move and link, with files the hub lists without a SHA-256 counted by their Git blob id), and it is refused unless it is then a link whose `.orvlet-model.json` names the same repository and source at a different revision. The license
is the one the hub reports now. Nothing in the installed revision changes while the download runs.

Only after every file verified does the install step move the staging folder to `.revisions/<manifest sha256>` and replace the model's link
with a new link (a link renamed over the old one, so the name never disappears). The previous revision directory is left in place as the
backup, and its digest is written to `.revisions/.previous-<folder>`. A new revision with the same manifest changes nothing. A revision whose
files have no SHA-256 (no manifest) is refused with the installed model unchanged. `rollbackModel {id}` points the link back at the digest in
that marker and records the one it left, so a second call undoes the rollback. Removing the backup revision (`remove(digest:)`) ends rollback
for that model. The engine never upgrades by itself: the call is the user's (or a schedule the user set), and the download is an ordinary
one in the Downloads list. No UI is added by this row.

## Background upgrade and backups (row 2666, 2026-11-02)

- In Settings → Model library → Library, **Check now** explains why an engine is unavailable.
  Before checking, ask the engine supervisor whether the engine is available without launching it.
  When explicitly disabled, unsupported or absent, skip the automatic check without querying the
  library, scanning folders or writing a check timestamp. Show failures of an available engine.

- Main starts one upgrade check per runtime version, 20 s after launch (at most once a day), in
  `packages/desktop/src/main/orvletModelUpgradeScheduler.ts`. It reads each installed model's `.orvlet-model.json`
  repository/revision, reads the repository's current revision from the Hub, and starts `upgradeModel` for a model
  whose revision is older. No prompt or model is loaded. The result is persisted at `<data root>/model-upgrades.json`,
  shown in Settings → Model library → Library ("Model updates"), and "Check now" runs the same check on demand.
- `upgradeModel` downloads the new revision beside the installed copy and moves the model's link only after every file
  verifies; the previous revision directory stays under `<models>/.revisions` and `.previous-<folder>` names it.
- The same card shows the disk every unlinked revision uses and clears them (`clearModelBackups`: unlinked revision
  directories and the `.previous-*` markers that named them only). A rollback button points a model back at the
  revision its marker names; clearing backups makes that rollback unavailable, as the engine already reports.
- Offline mode refuses the check with the existing offline message; a Hub failure is recorded per model and leaves the
  installed files untouched.

Executed: unit tests `tests/orvlet-model-upgrades-2666.test.ts`; real-app receipt
`docs/parity-workstreams/receipts/w131-20261102/2666/`.
