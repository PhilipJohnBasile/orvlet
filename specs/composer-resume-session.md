# /resume: continue an earlier session from the composer (ledger row 1831)

## Product rule

Typing `/resume` (alone, no arguments) in the app composer opens a **Resume a session** dialog. It
lists the earlier sessions of this task's project, newest first, and filters them as the user types
by title, folder, conversation text or Git branch. A source filter narrows the list to sessions
**started from the CLI**. Selecting a row shows a preview of where that session left off (its last
message from the user and the last answer). **Resume** opens that session in this pane, with its full
saved context; the next message continues it.

`/resume` with arguments, with attachments, or when the CLI command catalog of this task already
defines a `resume` command is ordinary text, like `/cost` (`specs/model-cost-and-budgets.md`).
Nothing is sent to a model by opening the dialog, searching or previewing.

## State ownership (no second source of truth)

- **Sessions** are the agent session store's sessions. The CLI, ACP and the app share that store
  (`specs/cli-task-commands.md`, `specs/acp.md`), and the Host's task index
  (`TaskIndexRepo`, `specs/session-search.md`) already lists every session of a folder, including
  those the CLI started. The dialog adds no table, file or cache: it reads the list through
  `useGlobalTaskList` (the same query the command palette uses, so title, text and branch matching
  and ranking are exactly `specs/session-search.md`).
- **Origin** is one optional field of the session record (`session.origin`, added by migration
  `0010_session_origin`): `app` for a session the app started, `cli` for one a terminal `orvlet`
  process started. The task index carries the same optional field in `meta_json` (`origin`), read
  from the sessions-index summary and from the stored session. It is a label, not a second list.
  Existing records have no value; they are read as `app` (the conservative default: an old session
  is never claimed to have started in the CLI when the store did not record it). The CLI entry
  points (the TUI and `orvlet "<prompt>"`) set `sessionOrigin: "cli"` in their runtime config; the
  app and the protocol Host leave it unset, which stores `app`.
- **Preview** is read on demand from the session's saved messages (`readSessionMessages`) and is
  never persisted. Private `!!` rows (`specs/composer-context-references.md`) and model-only
  injected rows are left out.
- **Resume** reuses the existing pane switch (`onSessionCreated(sessionId)`, the same path as opening
  a fork or a branch from the tree explorer); the session itself is loaded by the existing
  `resumeTask` path. The dialog never edits, archives or deletes a session.

## Scope and routing

- Only sessions of this pane's workspace key (`workspaceIdentity?.trim() || workspacePath`) are
  listed. A remote identity is never merged with a local folder of the same path, and a session of
  another folder is not offered (open that project's tab instead).
- The open task, sub-agent child sessions (`parentTaskId`) and archived tasks are not listed.
- Folder: every row shows the folder name and, when recorded, the branch. Because the list is one
  project, a query that names the project folder is a folder filter (it keeps every session of the
  project); any other query goes through the task-index search for title, conversation text and
  branch.
- Source: **All sessions** is the default; **Started from the CLI** keeps only `origin: "cli"`.
  Rows started in the CLI carry a `CLI` label. A session with no recorded origin appears under
  **All sessions** only.

## Not covered

An old session whose store row predates migration `0010_session_origin` cannot be recognized after
the fact; it is read as `app`. The dialog has not been exercised in a running app or against a real
CLI-started session by an automated test (the app fixture would need a built Electron app); see the
receipt.

## Acceptance scenario

1. In a project, `orvlet` (CLI) runs a session titled "Fix login redirect" on branch `fix/login`;
   the app's task index learns it through the sessions-index sync, with `origin: "cli"`.
2. In the app composer the user types `/resume`. The dialog lists it with the folder, branch and
   `CLI` label.
3. Typing `login` or `fix/login` keeps it; typing `zzz` shows "No earlier session matches."
4. Choosing **Started from the CLI** keeps it and hides the app's own sessions; choosing **All
   sessions** shows both.
5. Selecting the row shows "You: …" and "Assistant: …" from its last turn; a `!!` shell row is
   never shown.
6. **Resume** closes the dialog and the pane shows that session; the composer sends the next
   message to it.

Verification: `packages/ui/test/resumeSessionPicker.row1831.test.ts` (candidate filtering by origin,
presentation and preview extraction from fixture messages including private and injected rows,
`/resume` parsing), `packages/ui/test/resumeSessionDialog.row1831.test.tsx` (the dialog view under
jsdom: source filter, CLI label, search placeholder, row selection, preview and Resume callback),
`apps/orvlet-cli/packages/adapters/test/session-origin.row1831.test.ts` (the session store stores
`cli`/`app` and defaults an old-style row to `app`),
`apps/orvlet-cli/packages/bootstrap/test/session-origin-index.row1831.test.ts` (stored summaries and
session snapshots carry the origin) and
`packages/services/test/taskIndexOrigin.row1831.test.ts` (the task index keeps and returns it, and a
write without one preserves the stored value).

## Executed

- `cd packages/ui && pnpm exec tsx --test test/resumeSessionPicker.row1831.test.ts
  test/resumeSessionDialog.row1831.test.tsx` — 7 tests pass (candidate/filter/preview model and the
  dialog view).
- `pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/session-origin.row1831.test.ts
  apps/orvlet-cli/packages/bootstrap/test/session-origin-index.row1831.test.ts
  packages/services/test/taskIndexOrigin.row1831.test.ts` — 6 tests pass (store default/origin,
  sessions-index/snapshot mapping, task-index persistence and preservation).
- `pnpm typecheck`, `pnpm lint`, `pnpm architecture:check` (new 0), `pnpm check:english` — all exit 0.

## Not run

- The dialog in the real Electron app, and a real `orvlet` CLI session visible in it. The Electron
  app was not built in this lane (no app build), so the row stays Partial.
