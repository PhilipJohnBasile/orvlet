# CLI task commands: /usage, /export, /import and /tasks

## Implemented scope

The command center exposes `/usage`, `/export`, `/tasks` and file-based `/import` in the TUI.
`orvlet -p` routes these commands locally: usage, export and task listing/archive changes work;
import and opening a task require the TUI. These commands never submit a prompt to a model.
Task opening uses the existing resume path and rebuilds the app for the selected task's stored local
directory, including an existing worktree directory. It never changes another session's working
directory or merges state because paths match. Remote identities are never opened or archived by
this CLI. Export creates a new 0600 file exclusively; import reads
one regular file with a 20 MiB limit, including a file that grows while read. Workspace filters
accept quoted paths with spaces; unmatched quotes fail with usage.

Cursor database access, the standalone `orvlet tasks` command, `/worktree` and `--worktree` are
**planned**, not implemented. Their design is retained below as future work. The Cursor converter
is pure and available, but no database reader is connected; `/import cursor` explicitly reports
that the capability is unavailable. Existing saved data is not migrated.

## Ownership and paths

- The CLI's in-process runtime (`createOrvletApp`, one app per open session, replaced by `/new`,
  `/resume`, `/fork`) owns sessions, models and the transcript. The command center
  (`cli/src/command-center/`) decides and formats; bootstrap owns every read or write of the agent
  session store through public functions exported from `@orvlet/bootstrap`
  (`readOrvletUsageStats`, `listOrvletSessions`, `setOrvletSessionArchived`,
  `importOrvletTaskBundle`, `readOrvletContinuationDigest`), each opening the same store the
  sessions use, like `listOrvletSessions` already does. Results that cross into the CLI are
  validated at runtime (`appUsageSnapshotSchema`, `parseTaskBundle`).
- The TUI owns only layout and input: it shows results, pickers and a prefilled draft, and follows the existing
  resume result. It never reads files or the store.
- The CLI owns files it writes (`/export`) and bounded reads of the file the user selects (`/import`).
- Workspace identity is `workspaceIdentity?.trim() || workspacePath`. Sessions the CLI creates have
  no workspace identity (a local workspace); sessions a desktop Host created for a remote
  workspace carry one (`SessionInfo.workspaceID`). A path alone never selects or merges such a
  session.

## Private `!!` rows

Private shell messages (`specs/composer-context-references.md`) never reach a model and never leave
the owner's view:

- `/export` reads the transcript through `loadSessionTranscript`, which drops every private row
  (`withoutPrivateShellMessages`); every exported file says so in its header ("Private shell
  commands (`!!`) and their output are not included."), and the command's reply repeats it.
- `/worktree`'s summary digest is built from `readModelVisibleMessages` (private and shell-carrier
  rows removed) with `buildTaskContinuationDigest`, which filters again.
- `/usage` shows task titles only; a task opened with a private command is titled "Shell command".

## /usage

`/usage [7d|30d|all]` (default `30d`) shows local usage analytics computed from the agent database
with the same aggregation as the desktop's `v4/usage/stats` (`buildAppUsageSnapshot`) in the
local time zone:

- a summary line (tokens: input, output, reasoning, cache read; cost with `formatCostUsd`
  semantics: "—" without prices, "≥" when some tokens were unpriced; tasks, turns, tool calls and
  their error rate, active days, current streak);
- daily tokens as a sparkline with the first and last date;
- tokens by model (bar, share, tokens, requests), at most 8;
- tool activity (calls, errors), at most 8;
- top tasks by tokens (title and tokens), at most 5.

No prompt or answer text is read. It works in the TUI and in `orvlet -p /usage`. An empty database
says "No usage recorded in this range." An unknown range answers with the usage line.

## /export

`/export [--format markdown|bundle] [path]` saves the open task.

- Content: real user messages, assistant text and one line per tool call (name, subject — command,
  file, URL, pattern or query — and status). Reasoning, tool output and attachments are left out.
  Private `!!` rows are left out (above).
- Every string passes the export redaction (`redactExportText`: keys, tokens, credentials in URLs,
  home-folder paths). The reply gives the number of redacted values.
- `markdown` (default): a title heading, the header line "Exported from Orvlet on <date>. Secrets,
  tokens and home-folder paths are redacted. Private shell commands (`!!`) and their output are not
  included.", then `## User` / `## Assistant` sections, tool lines as `> **Tool** Bash `…`
  (completed)`, code fences longer than any backtick run inside.
- `bundle`: an `orvlet-task` version 1 file (`specs/task-bundles.md`, `buildTaskBundle`), which
  `/import` and the desktop's Import task… read back.
- Path: default `<workspace>/<title words>-<YYYY-MM-DD>.md` (or `.orvlet-task.json`); a relative
  path resolves against the workspace. An existing file is never overwritten ("<path> already
  exists. Choose another path."); the parent folder must exist; the file is created with mode 0600.
- A task without messages: "Nothing to export yet." Works in the TUI and in `orvlet -p`.

## /import

`/import <path>` and `/import cursor [conversation id]` add a conversation from a file or another
tool as a **new task** in the current workspace and open it. Nothing runs and nothing is sent: the
next message the user writes continues it.

- Files: an Orvlet task bundle or the older conversation export, a Claude Code session (`.jsonl`) or
  a Codex session (rollout `.jsonl`), detected and converted by `readTaskImportFile` (at most
  20 MiB). The same untrusted-content rules as the desktop import apply (`specs/task-bundles.md`):
  a leading notice, tool calls as "[Imported tool call, not run] …" lines, redaction, no model,
  mode, permission rule or trust decision from the file.
- **Planned Cursor reader** (not implemented, local and read-only): `/import cursor` opens Cursor's chat database
  `<home>/Library/Application Support/Cursor/User/globalStorage/state.vscdb` (macOS) or
  `<home>/.config/Cursor/User/globalStorage/state.vscdb` (Linux) with SQLite in read-only mode and
  lists its composer conversations (`cursorDiskKV` rows `composerData:<id>`; messages inline in
  `conversation` or as `bubbleId:<composerId>:<bubbleId>` rows) newest first, at most 100, in a
  picker; Enter imports the chosen one (`/import cursor <id>`). Bubble type 1 is the user, type 2
  the assistant; a bubble's `toolFormerData.name` becomes an imported tool line. Cursor's files are
  never written, copied or watched. The format is Cursor's private storage, not a documented
  interface: records that do not have this shape are skipped and counted in the reply; a missing
  database says "No Cursor chat history was found at <path>."
- Creation: bootstrap `importOrvletTaskBundle` validates the bundle again with `parseTaskBundle`,
  converts it with `taskBundleToImportMessages` and writes a new session (title "Imported: <title>",
  directory = the workspace, no workspace identity, messages with `metadata.migrationSource =
  "taskBundle"`) in one pass before anything opens it. The TUI then resumes that session like
  `/resume <id>` and shows the imported record. The session and every imported message/part are committed by one `SessionStorePort.commitTaskImportBundle` transaction. A failed write rolls back the entire new session; no existing task is modified. Stores without this operation refuse before writing. Existing session, message and part IDs are rejected rather than upserted, and every message/part must belong to the new session.
- TUI only; `orvlet -p /import …` answers "This command is only available in the terminal UI."

## /tasks

A task dashboard over the root sessions of the agent database.

- `/tasks new [title]` creates, persists and opens a local task through the same app replacement
  path as `/new`. The optional title is explicit user metadata, never a model prompt. The default
  title is "New task". `/tasks rename <id> <title>` renames the currently open task through the
  runtime title command and its existing title event. Open another task before renaming it;
  this avoids writing behind a runtime owned by another client. Titles must be nonempty, at most
  256 characters and contain no control characters. Both operations require an idle TUI.
- `/tasks stop [full-current-id]` cancels this TUI's active turn through its existing AbortController.
  It does not stop another client's runtime, manufacture completion, or cancel unrelated tasks.
  A different id is refused; an idle task reports that no turn is running. Cancellation completes
  through the normal runtime event/finalization path. Other `/tasks` commands are refused while
  a turn runs and never become steering prompts. These commands do not accept attachments.

- `/tasks [--all] [--status active|archived|all] [--workspace <identity>] [text]` opens a picker:
  title (or id), short id, status, workspace identity (with "(remote)" when the session carries a
  workspace identity), updated and created times; newest updated first, at most 100; typing
  filters by title, id and identity. Enter opens the task (`/tasks open <id>`).
- Scope: by default this workspace only, which means sessions whose directory is the workspace
  path **and** that carry no workspace identity (`workspaceID: null`). `--workspace <identity>`
  lists the sessions whose stored identity is exactly that value, or, when no session carries it,
  the local sessions of that path. `--all` lists every workspace. Remote-identity sessions are never
  mixed into a local listing because their path matches.
- Status: `active` (default) hides archived tasks, `archived` shows only them, `all` both. Archive
  state is the agent store's `time.archived` (the runtime refuses to resume an archived session);
  the desktop's own task archive in the Host's task index is separate state and is not changed.
- `/tasks open <id>` resumes the task in this TUI (like `/resume <id>`). It refuses an archived
  task ("This task is archived. Unarchive it first: /tasks unarchive <id>.") and a task with a
  remote workspace identity ("This task belongs to the workspace <identity>. Open it from the Orvlet
  window that owns that workspace."), so a remote session id is never resumed against a local
  path. For a local task in another directory, including a worktree, the TUI replaces its app using
  that task's stored directory. Dotenv and default project configuration discovery run against the
  selected directory. A missing directory fails the replacement and leaves the existing app open. The new
  task becomes the TUI's current workspace for subsequent task creation and workspace-scoped
  commands. The CLI does not create or remove the Host-owned worktree.
- `/tasks archive <id>` and `/tasks unarchive <id>` change `time.archived` only for local-identity sessions. The open task cannot be
  archived ("Open another task before archiving this one."). An id may be given in full or as a
  unique prefix of at least 6 characters, resolved against all root sessions before display limiting; an unknown or ambiguous id is refused and nothing
  changes.
- `/tasks delete <id> --confirm` explicitly hard-deletes an idle local root task and its descendant
  session records. Without the exact confirmation flag it reports usage; the open task and remote
  identities are refused. Resolving an ambiguous prefix never admits deletion. Worktree directories,
  branches and immutable audit-log rows are preserved. This is ordinary deletion, separate from
  temporary-chat privacy purge; it makes no secure-erasure claim.
- The SQLite store is the single writer-admission owner. Every connection has a random owner token
  and process id. Loading a session records that owner; database INSERT/UPDATE guards record owners
  for all session-referencing state, including parent/child links. Ownership lasts until the connection
  closes. A writer process whose liveness is unknown is protected; only ESRCH establishes death.
  Deletion checks all owners (including its own) and the complete bounded descendant tree under
  `BEGIN IMMEDIATE`, then removes task records and commits tombstones in that same transaction.
  A live descendant owner, a remote descendant, an oversized tree or any transaction error refuses
  the whole deletion. Separate simultaneous delete calls are serialized; the second reports missing.
- Tombstone guards refuse stale task recreation and late transcript/state writes. Read-only audit
  history is retained as a hash chain and is not rewritten. Stores without deletion admission refuse
  before writing. Additive migration introduces the admission tables; no user data is reset. Old
  connections without the required SQLite owner functions fail closed on guarded writes and must
  reopen. Applications must close their owning connection before deleting that task from another
  client. The command does not infer ownership from a missing terminal handoff lease.
- **Planned standalone command, not implemented:** `orvlet tasks [list] [--all] [--status …] [--workspace …] [--json]`, `orvlet tasks archive <id>`,
  `orvlet tasks unarchive <id>` and `orvlet tasks open <id>` (the TUI resuming that task, the same
  refusals) are the non-interactive forms. `--json` prints `{ tasks: [{ id, title, directory,
  workspaceIdentity, remote, archived, createdAt, updatedAt, parentId }] }`. `orvlet -p /tasks`
  prints the list.

## Planned /worktree and --worktree (not implemented)

- `orvlet --worktree [name]` (with the TUI or `-p`) creates a managed worktree of the current
  repository from its `HEAD` and runs in it: the workspace is the worktree directory. `name` is the
  branch slug source (default `task`). Uncommitted changes are not carried.
- `/worktree [--clean] [next step]` in the TUI continues the open task in a new worktree, as the
  desktop does (`specs/worktrees.md`, "Continue a task in a new worktree"): (1) the task is
  summarized with its own model exactly as for `/fresh` (`buildTaskContinuationRequest("fresh")`,
  `generateWorkspaceText`, query source `task_continuation`, 1,200 output tokens, 120-second
  deadline); a failed or empty summary creates nothing; (2) the worktree is created from `HEAD`,
  carrying uncommitted changes unless `--clean`; (3) a new task starts in the worktree and the TUI
  switches to it (workspace path and branch in the result); its first message is the continuation
  message of `specs/worktrees.md`, sent when a next step was given and otherwise left in the
  composer. The source task is not changed. Refused while a turn runs, outside a Git repository,
  with nothing to summarize ("Nothing to summarize yet."), and while no model is set up.
- Layout and safety follow `specs/worktrees.md`: `~/.orvlet/worktrees/<repoHash>/<taskId>`
  (`repoHash` from the real path of `git rev-parse --git-common-dir`), metadata in
  `.meta/<taskId>.json` (`createdBy: "user"`, `continuedFrom: { sessionId, title, workspacePath }`
  for `/worktree`), branch `orvlet/<slug>` with a suffix when taken, checked with
  `git check-ref-format --branch`, `HEAD` resolved with `rev-parse --verify --end-of-options`, Git
  run with argument arrays. Carrying uses `git stash create` and `git stash apply --index` in the
  new worktree plus a copy of untracked, non-ignored regular files (at most 5 MiB each, 500 files);
  a merge, rebase or cherry-pick in progress or conflicted files refuse before anything is created.
  The CLI does not read the desktop's Git settings (prefix, folder, fetch); it never fetches.
  Nothing is merged, removed or pruned by these commands.

## Commands only in the TUI

`/import` answers "This command is only available in the terminal UI." in
`orvlet -p` / `orvlet exec`. `/usage`, `/export` and task listing/archive work in both; opening a task requires the TUI. `/worktree` is not registered.

## Verification

- `apps/orvlet-cli/packages/cli/test/cli-task-commands.test.ts` exercises registered commands
  with real bootstrap store functions and isolated files: import, session list and identity scope,
  archive and unarchive, export/no-overwrite/redaction, usage and headless refusal.
- The runner Git snapshot tests cover the central hardened helper and its private index.
- Real terminals, a packaged CLI, real providers, real Cursor databases and the planned worktree
  commands are separate acceptance gates. Unit tests do not establish those outcomes.
