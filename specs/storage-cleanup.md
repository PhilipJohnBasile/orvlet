# Storage cleanup with preview

## Goal

A user can reclaim disk space used by Orvlet without risking their work. Cleanup always starts with a
dry run that lists exactly what would be deleted and how large it is; nothing is deleted until the user
confirms. Tasks, sessions, settings, credentials, memories and projects are never candidates.

## Entry points

- Resource Manager → Storage → **Clean up…** (desktop).
- Settings → Data & storage → **Storage cleanup** → **Review and clean up…** (desktop). This runs
  `DesktopCommandIds.OpenStorageCleanup`: Main records a one-shot intent and opens (or focuses) the
  Resource Manager, whose renderer consumes the intent on load and on focus, switches to Storage and
  opens the preview. Nothing is deleted from Settings.

## Per-category Clean

The Storage tab's per-category **Clean** buttons (list and detail) never delete on one click: every
cleanable category (subagent transcripts, model trajectories, development traces, logs, backups,
exports) first opens a confirmation that names the category, what is deleted, its size and that it
cannot be undone; **Cancel** deletes nothing. Categories that cannot be cleaned (sessions, tool
outputs, runtimes, settings and credentials, other) have no button.

## Ownership

- Main owns the single `IStorageService` (as for scanning and per-category cleaning). The cleanup
  controller (`packages/services/src/storage/app/storageCleanup.ts`) owns the latest preview and at most
  one run. Pure rules live in `domain/cleanupPlan.ts`; file IO in `adapters/fsCleaner.ts`; orphaned
  worktree sizing in `adapters/orphanedWorktrees.ts`.
- Orphaned worktrees come from the Git worktree service (`listOrphansAcrossRepositories`, read-only,
  and `removeOrphan` with `confirm: true` for each selected path). Main uses the service statelessly and
  keeps no worktree state (`specs/worktrees.md`).

## Groups

| Group | What | Rule |
| --- | --- | --- |
| `caches` | `cli/image-cache`, `cli/pdf-cache`, `cli/video-cache`, `cache`, `tmp`, `editor-icon`, `v2/cache` | files not modified for 24 h |
| `oldLogs` | `v2/logs`, `cli/log`, `logs`, `v2/crash` (not `v2/crash/live`), `v2/perf`, `feedback/logs` | files older than 7 days |
| `tempExports` | `export-log`, `export-log-stage` | files older than 24 h |
| `staleRuntimeCopies` | `v2/runtime/provider/<platform>/<version>/<copy>/…` | this platform, and a version other than the running app or a copy other than `endpoint-local` |
| `orphanedWorktrees` | directories in a managed worktree bucket that Git no longer lists | bucket inspected only when its metadata names a repository that still maps to it; unchecked by default |
| `releasedBrowserProfiles` | per-task embedded browser profile folders (`<Electron session data>/Partitions/orvlet-browser-task-*`) whose task was archived or deleted | only folders recorded in `browser-task-profiles.json` when Main released them (`specs/browser-use.md`, "Browser profiles"); a folder whose partition is still loaded in this process is skipped until the next start; checked by default |

Every file candidate must also pass `isUserDataStoragePath` = false: protected basenames, the session
store and config categories, backups, SQLite databases, credentials and settings files, and the
`v2/sessions`, `v2/checkpoints`, `v2/provider`, `cli/db`, `cli/memories`, `cli/plugins`, `agents`,
`commands`, `skills`, `workflows`, `workspace`, `projects`, `plugin-workspace`, `security` and
`worktrees` prefixes are rejected even if a scope were widened by mistake.

Main supplies the validated full `ORVLET_VERSION` used by the bundled CLI when
identifying the active runtime copy. Calendar releases retain all four parts,
including the daily build ordinal; Apple's three-part short bundle version must
not classify the active copy as stale. Unbundled development falls back to
Electron's app version. Historical semver directories keep their identities.

## Sequence

```text
Clean up… → previewCleanup() → groups (size, files, largest 50 entries, selectedByDefault)
         → user selects groups → Clean up {size}… → confirmation ("can't be undone") → Delete
         → runCleanup({previewId, groupIds}) → progress events (throttled, final status always sent)
         → Cancel → cancelCleanup(runId): stops before the next item
         → outcome: freed space, kept (changed) items, failures → rescan
```

- A preview id is valid until the next preview or its own run: a run consumes it, and an unknown or old
  id is rejected ("review it again"). Only one run at a time.
- Each file is re-checked immediately before deletion (`lstat`): it must still be a regular file inside
  the root, with the previewed size and a modification time no newer than in the preview. Otherwise it
  is kept and counted as skipped. Empty parent directories are pruned up to the scope directory.
- Worktree removal goes through `removeOrphan`, which re-checks containment and that Git still does not
  list the directory.
- Browser profile removal goes through Main's released-profile port, which re-checks that the folder is
  still recorded as released, is a direct child of the `Partitions` folder with the task-partition name,
  and is not loaded in this process.
- A running scan is cancelled before deletion starts; the UI rescans after the run.
- Progress reports processed/total items, freed bytes, deleted/skipped counts and failures. Canceling
  keeps what was already deleted and reports it.

## Failure semantics

Listing errors are reported in the preview and do not stop other groups. Deletion failures are
recorded per path and do not stop the run. No retry is attempted. Paths are logged only as part of
failures returned to the local window; nothing leaves the machine.

## Verification

- `packages/services/test/storageCleanup.test.ts`: group rules, user-data rejection, stale copy
  detection, preview → run with real temporary files, changed-file skip, cancel, stale preview
  rejection and orphaned-worktree listing with a real repository.
- `packages/ui/test/storageCleanupPresentation.test.ts`: default selection, selected bytes, outcome.
- `packages/ui/test/storageCategoryClean.test.ts`: every per-category Clean asks for confirmation and
  each cleanable category has its confirmation text.
