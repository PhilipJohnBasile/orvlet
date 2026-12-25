# IDE companion: the Orvlet extension for VS Code

A small VS Code extension (`extensions/vscode`, Apache-2.0, no telemetry) that shares what the user
is looking at in the editor with the matching Orvlet project, and lets the user ask Orvlet about a
selection or jump to a task. It is a client of the local bridge that already serves
`orvlet mcp serve` (`specs/mcp-server-mode.md`): same Unix socket, same token, same switch.

## Goal and non-goals

- The user sees in Orvlet's composer a small chip **From VS Code: src/app.ts:12–20** and decides
  whether the selection goes with the next message (**Include**) or not (**×** removes it).
  Nothing from the editor is sent to a model unless the user includes it or confirms a task start
  that names it.
- The extension never starts or continues a task on its own: **Ask Orvlet about selection** uses
  the bridge's `tasks.start` (Orvlet's "start a task?" sheet) for a new task and `tasks.send`
  (the "send a message?" sheet that `orvlet send` uses, `specs/headless-cli.md`) for an existing
  one. Nothing happens unless the user presses **Start Task** or **Send** in Orvlet; the pending
  limits of those methods apply unchanged.
- Not offered: reading files through the bridge, sharing anything outside the workspace folder,
  remote (`vscode-remote://`, virtual) folders, untrusted workspaces, other IDEs (the same messages
  would work for them later).
- Nothing is installed into VS Code by Orvlet. The `.vsix` is built by
  `pnpm --dir extensions/vscode package` and installed by the user
  (`code --install-extension <file>`).

## Ownership and event order

```text
VS Code editor events ─ debounce 400 ms ─> companion (extension host; holds only its own
   source id, sequence counter, paused flag and the last payload it sent)
      │ one connection per request (hello + token, like the CLI)
      ▼
Main (McpBridgeController): schema check, secret/containment guard on the shared text,
      relay; keeps no IDE state
      ▼ context.publish / context.clear to every ready main window
window renderer (McpBridgeHost → ideContextStore): the single owner of received IDE context,
      per workspace key; the composer reads it and serializes it only on send
```

- **One owner.** The received context lives only in the window's `ideContextStore`
  (`packages/ui/src/mcp-bridge/ideContextStore.ts`), in memory. It is never persisted, never sent
  to the Local Host or the agent except inside a message the user sends, and it is cleared when the
  bridge stops or the window reloads.
- **Context lifetime.** A context stays until a newer one from the editor, a clear, the user's
  × or a send that included it replaces it.
- **Stale defense.** Each extension instance has a random `source` id (per activation) and a
  monotonically increasing `sequence`. A window keeps, per `(workspace, source)`, the highest
  sequence it has applied and ignores a publish or clear whose sequence is not newer. Requests can
  arrive out of order (one connection each), so the sequence, not the arrival order, decides.
- **Content changes.** A change to the active document schedules the same 400 ms debounced refresh
  as a selection change, even when the selection's range does not move. Changes to background
  documents are ignored. This keeps the published selection text and line numbers current without
  polling.
- **Clear.** When the user pauses sharing, the editor leaves the folder, or the extension
  deactivates, it sends `context.clear` for the folder it last published; the window drops the
  context of that source. A clear never removes another source's context.

## Connection

- The extension reads the bridge file exactly like the CLI (the shared client
  `@orvlet/shared/mcp-bridge-client`, which `orvlet mcp serve` also uses): `orvlet.bridgeFile`
  (a machine-scoped setting, so a workspace cannot redirect it), else `ORVLET_MCP_BRIDGE_FILE`,
  else `ORVLET_DESKTOP_USER_DATA_DIR/mcp-bridge/bridge.json`, else
  `~/Library/Application Support/Orvlet/mcp-bridge/bridge.json`. The file must be a regular file
  owned by the user with no group or other permission bits, pointing at a socket owned by the user;
  otherwise nothing is sent.
- `client.name` is VS Code's own `env.appName` (for example "Visual Studio Code" or "Cursor"),
  self-reported like any bridge client.
- It is off unless Orvlet's **Use Orvlet from other apps** is on: with the switch off there is no
  bridge file and every request fails with the CLI's "not running" message. The extension then
  shows **Orvlet: not connected** in its status bar item and does nothing else.
- Publishing happens only in response to editor events; a failed publish is not retried. The
  token is never logged or shown.

## What is shared

For the active editor, when its document is a `file:` document inside a `file:` workspace folder of
a trusted workspace:

| Field | Content | Limit |
| --- | --- | --- |
| `workspace` | the workspace folder's absolute path (the folder that contains the document) | 4,096 characters, absolute |
| `context.app` | `env.appName` | 60 characters |
| `context.activeFile` | the document's path relative to the folder, `/`-separated | 1,024 characters |
| `context.selection` | `{ path, startLine, endLine, text, truncated? }` of the primary selection when it is not empty; lines are 1-based and inclusive | text 8,000 characters (longer selections are cut and marked `truncated`) |
| `context.openFiles` | relative paths of the other text tabs inside the same folder | 50 paths |
| `context.diagnostics` | severity, range, message and optional source/code for diagnostics in the active document only | 20 diagnostics, 750 characters each and 6,000 total message characters |
| `context.diagnosticsOmitted` | count of additional active-file diagnostics omitted by the editor limit | 100,000 |

- **Relative paths only.** A path must not be absolute, contain `\`, a NUL or control character,
  an empty, `.` or `..` segment, or start with `~`. Documents outside the folder, untitled
  documents and other schemes are never shared.
- **Diagnostics.** Only diagnostics returned for the active text document are considered; they are
  included with the same context payload and remain excluded from a model message until the user
  includes the chip or confirms a task request. Messages, source labels and codes are bounded and
  control characters are removed. No diagnostic contents from other open files are read or shared.
- **Secret files.** The extension does not send a selection or diagnostics from a file that may
  contain secrets (`isSecretFilePath`, the rule of `specs/tool-approvals.md`); the chip then shows
  only the file name. Main applies the full guard again to any shared text before it reaches a
  window: the file must exist, `realpath` of the file must be inside `realpath` of the folder,
  neither the given path nor the real path may be a secret path, and a file with more than one hard
  link is refused (`hardLinkMayExposeSecret`). A refused selection or diagnostics payload fails
  the request with `refused` and the reason; nothing is delivered.
- **Pause.** The status bar item (**Orvlet** with a link icon while sharing, **Orvlet: paused**)
  and the commands **Orvlet: Pause sharing** / **Orvlet: Resume sharing** pause automatic sharing
  for this VS Code window. Pausing sends `context.clear`. The setting `orvlet.shareEditorContext`
  (default on) turns automatic sharing off entirely. The two commands below are explicit user
  actions and share the current context once even while paused or off.

## Matching the project

- The window accepts context only for a **local** project (no remote endpoint) whose workspace key
  (`workspaceIdentity?.trim() || workspacePath`) equals the folder path exactly. A path never
  matches a remote workspace identity, and a remote project whose path happens to be equal is not
  matched. When no window has the project, `context.publish` answers `not_found` ("Open this
  folder as a project in Orvlet first.") and the status bar item says so.
- The chip appears in every composer of that project (new task and existing tasks) in the windows
  that have it open; include and remove act for the project in that window.

## The chip

- Label: **From VS Code: src/app.ts:12–20** (or `:12` for one line, or the file alone without a
  selection; the app name is the one reported). Its hover card lists the selection (first lines),
  active-file diagnostics (up to five visible), the active file and the open files.
- Initially **not included**: a dashed chip with an **Include** action. Included: a normal chip.
  **×** removes the current context until the editor sends a newer one.
- On send, an included context is appended to the message with the composer's existing selection
  block (`# userselect:`), as items `{ path: "src/app.ts:12-20", text: <selection> }`, the active
  file when there is no selection, and one item listing the open files. The message bubble shows
  them like other selections. After a successful send the chip goes back to not included and the
  sent context is removed, so it is not attached twice.

## Commands

- **Ask Orvlet about selection** (`orvlet.askAboutSelection`, editor context menu and command
  palette): publishes the current context at once, lists the project's tasks (`tasks.list`), and
  offers **New task…** or a task to continue, then asks for the question.
  - New task: also asks for the mode (Ask before changes or Plan), then calls `tasks.start` with
    `context` (the same payload). Main guards it, and the sheet adds "It includes the selection from
    src/app.ts, lines 12–20 (9 lines), and the names of 3 open files from VS Code." Only
    **Start Task** starts it.
  - Existing task: `tasks.send` with `text` and `context`; the Send sheet adds the same sentence.
    A remote task is refused (`not_found`): IDE context belongs to a folder on this Mac.
  - The extension waits up to 80 seconds for the answer and reports it ("The user did not start
    the task in Orvlet. Nothing was started." is shown as information, not retried). After a start
    or send it offers **Open in Orvlet** (`tasks.open`).
  - The window adds the context to the text exactly like an included chip (the `# userselect:`
    block), so the task's first message or the new message shows it as selections.
- **Open task in Orvlet** (`orvlet.openTask`): lists the tasks of the current folder's project (all
  projects when there is no folder) and opens the chosen one (`tasks.open`).
- **Review Orvlet task diff** (`orvlet.reviewTaskDiff`): lists local tasks for the active folder, then
  opens a read-only `diff` language document in VS Code: the extension serves it from a text
  document content provider on the `orvlet-diff:` scheme (an in-memory path ending in `.diff`, the
  20 most recent kept), so it cannot be edited and closing it never asks to save; nothing is
  written to disk. The document contains only successful,
  non-private file-diff rows in that task's loaded conversation window; it states when older rows
  or files were omitted. It does not read current files or claim a complete Git diff.

## Bridge methods (additions to `specs/mcp-server-mode.md`)

| Method | Params | Result |
| --- | --- | --- |
| `context.publish` | `{ workspace, source, sequence, context }` | `{ delivered: true }` |
| `context.clear` | `{ workspace, source, sequence }` | `{ cleared: boolean }` |
| `tasks.open` | `{ taskId }` | `{ opened: true }` |
| `tasks.diff` | `{ taskId, workspace }` | bounded successful file-diff rows from the selected local task |
| `tasks.start` | adds optional `context` | unchanged |
| `tasks.send` | adds optional `context` | unchanged |

- All params are strict schemas (`@orvlet/shared/mcp-bridge`, `@orvlet/shared/ide-context`);
  `source` is 8–64 characters of `[A-Za-z0-9_-]`; the 64 KiB line limit still applies.
- `context.publish` / `context.clear` go to every ready window; `not_found` when none has the
  project. `tasks.open` asks windows front to back; the first that lists the task answers, and Main
  focuses that window and opens the task exactly like a notification click. `not_found` otherwise.
- `tasks.start` with `context` requires a local project, `tasks.send` with `context` a local task
  (a remote one is `not_found`); the context is guarded against the project's or the task's folder
  before any sheet is shown.
- `tasks.open` uses the same task lookup as `tasks.send` and then Main's notification-click path
  (`openTaskFromNotification`), so the window is focused and the task shown; Shortcuts'
  `open-task` link (`specs/shortcuts-and-spotlight.md`) is unchanged.
- `orvlet mcp serve` does not expose these methods as MCP tools. `tasks.diff` is a bridge-only
  companion method and does not expand the curated MCP tool surface.

## Failure semantics

- Switch off, app not running, or unsafe bridge file: status bar **Orvlet: not connected**; the
  commands show the CLI's message. Nothing is queued.
- A declined or timed-out start: "The task was not started in Orvlet." Nothing is retried.
- A window that closes during a request fails it (`unavailable`), as for other bridge methods.

## Verification

- `extensions/vscode/test/companion.test.ts`: the companion's logic (VS Code-free) with a stub UI
  and a fake bridge that checks every request against the bridge's strict schemas: what is published (relative paths, open files, truncation), diff selection/rendering, nothing for outside,
  untitled or remote documents, no selection text from secret files, pause/resume and clear,
  sequence increments and deduplication, the ask flow (new task with the confirmation refused and
  accepted, a message to an existing task) and open task. The VS Code glue (`src/extension.ts`)
  is typechecked against a local declaration of the API it uses (`src/vscode.d.ts`); it is not
  run in tests (`@vscode/test-electron` is not available offline).
- `extensions/vscode/test/package-vsix.test.ts`: the `.vsix` archive, its manifest, the CommonJS
  bundle requiring only `vscode` and Node built-ins, the license and the bundled packages' notices.
- `tests/mcp-bridge-ide-context.test.ts`: Main on a real socket with the shared client: schema
  refusals (absolute and `..` paths, oversize text, unknown fields, bad source), task-diff task and
  workspace scoping and the task-diff path guard, the secret guard
  (secret name, symlink to a secret or outside the folder, hard link, missing file), relay to
  windows and `not_found`, `context.clear`, `tasks.open` focusing the window, `tasks.start` with
  context (sheet text, remote project refused), `tasks.send` with context (remote task refused).
- `packages/ui/test/ideContextStore.test.ts`: stale sequences ignored, clear per source, remove and
  reappear on a newer publish, include and consume, prompt items, and project matching (remote
  never matched by path).
- `packages/ui/test/taskDiffProjection.test.ts`: only successful, non-private recorded diff rows
  are included; secret files are omitted; count, patch size and older-row disclosures are bounded.
- Real app, isolated profile: a scripted client standing in for VS Code publishes a selection and
  the chip appears in the project's composer. What was not exercised (a real VS Code, the `.vsix`
  installed) is reported as such.

- Real editor, automated (`scripts/verify-vscode-companion-automated.mjs`, run 2026-10-06 with
  VS Code 1.141.0-insider): the packaged VSIX installed by VS Code's own CLI into disposable
  user-data and extensions directories, the editor and the source desktop both launched through
  Playwright's Electron launcher, and every action typed or clicked into the two real windows
  (Quick Open, Go to Line, line selection, command palette, Orvlet's Settings → MCP switch,
  Include, ×, Send, the tool approval). VS Code runs with `--disable-workspace-trust`: its startup
  trust prompt is a native dialog and the Workspace Trust editor did not render reliably under
  automation (one independent rerun timed out there), so the untrusted-workspace refusal stays
  covered only by `extensions/vscode/test/companion.test.ts`. Checked: "not connected"
  with the switch off; the chip "From VS Code: src/app.ts:2" not included; a send without Include
  carries no editor text; Include sends the selection, the active file and the open file
  `src/helper.ts` once as `# userselect:` items; Pause/Resume; × removes; a `.env` selection shares
  only the file name; a file outside the folder clears the context; **Open task in Orvlet** opens
  the chosen task; **Review Orvlet task diff** on a task whose scripted Read + Write of an existing
  `src/notes.md` was approved in Orvlet opens the `orvlet-diff:` document with
  `diff -- src/notes.md (+1 -1)`: the status bar language is Diff, typing changes nothing, the tab
  never becomes dirty and closing it shows no dialog; **Ask Orvlet about selection** → New task →
  question → Ask before changes reaches Orvlet's native Start Task sheet (its buttons pressed by
  title through Accessibility with `tests/fixtures/native-sheet-press.swift`, compiled and passed in
  `ORVLET_NATIVE_SHEET_PRESS`; the runner must already have Accessibility, nothing requests it):
  **Don't Start** starts nothing and VS Code reports "The user did not start the task", **Start
  Task** starts one task whose request carries the question and the selection, and **Open in
  Orvlet** shows it; switching the bridge off disconnects; fixture file hashes unchanged. Without
  `ORVLET_NATIVE_SHEET_PRESS` the sheet is left unanswered and Main's 50 s limit ends it with
  "Nobody confirmed the task in Orvlet. Nothing was started." VS Code's `window.dialogStyle:
  custom` does not help here: the sheet belongs to Orvlet's window, not VS Code's. Scripted
  loopback model. Three consecutive runs under one Electron lock passed 13/13 each (2026-10-06).
  The Send sheet for an existing task is not exercised by this script.

### Real-editor acceptance boundary

The next qualification uses the existing installed VS Code Insiders application with a newly
created temporary user-data directory and extension directory. The repository packager builds
the actual VSIX, and the editor's ordinary CLI installs it only into that disposable directory.
No existing editor profile, extension installation, account, workspace trust setting or user file
is changed. The fixture's harmless project and out-of-project file are created for this run.

`scripts/verify-vscode-companion-host.mjs` observes the actual source Orvlet desktop, normal Local
Host, real authenticated bridge and real packaged companion. An operator uses native UI for
editor trust, file/selection changes, command-palette choices and Orvlet's confirmation sheets.
Fixture checkpoints acknowledge those manual actions; they do not substitute bridge responses,
publish context, accept approvals or call VS Code APIs on behalf of the extension.

Required evidence covers open files and primary selection, default excluded context, explicit
Include and Remove, pause/resume, outside-workspace and synthetic secret-file handling, declined
and accepted new/existing task requests, and task opening. Provider request receipts distinguish
the scripted conversation transport from real model-quality acceptance. File hashes must remain
unchanged. This qualifies only the exercised VS Code workflows. JetBrains has no qualified plugin build/runtime
path here and remains open. IDE-side task-diff documents are a separate VS Code workflow and must
pass a real-editor check before that behavior is called accepted. No real-editor completion is claimed
until its receipt passes.


## Diagnostics, task diffs and JetBrains boundary

- Diagnostics are refreshed from VS Code's active-document diagnostic events. A trusted local file,
  workspace path validation and the same Main secret/hard-link guard apply before publication.
  Diagnostics are plain text context and require the existing explicit Include or task confirmation
  before they enter a model message.
- Task diffs are not reconstructed from the current workspace. Orvlet projects successful file-diff
  tool rows from a selected local task's loaded conversation window, applies per-file and total caps,
  and returns a bounded bridge result. Main revalidates the workspace path and rejects known secret,
  outside, symlinked-out or multiply-linked files before returning the result. The extension opens a
  read-only VS Code document in `diff` language (`orvlet-diff:` content provider); older/unloaded
  history is disclosed. This is not a
  complete repository diff and may omit history not loaded in the conversation.
- JetBrains remains an explicit product requirement and acceptance gate. Do not claim parity until a
  plugin has a buildable SDK/project, the same local-only and confirmation boundaries, focused tests,
  and qualified editor acceptance.

## TODO CodeLens (row 1869)

With **orvlet.todoCodeLens** on (default) and a trusted workspace, the extension shows the CodeLens
**Ask Orvlet to address this TODO** above each TODO comment of an ordinary `file:` document in a
workspace folder (`todoLenses.ts`: `TODO` as a word after a comment marker, `//`, `#`, `--`, `;`, `%`,
`/*`, `<!--`, docstrings or a block comment line; at most 200 lenses; documents over 2,000,000
characters, files that may contain secrets and non-`file:` documents get none).

Choosing it runs `orvlet.addressTodo`: the extension reads the comment line from the active document
(never from the lens), publishes the editor context with that line as the selection (so the comment
and the file are the context), asks which mode to use (Ask before changes or Plan), and calls
`tasks.start` with the prompt "Address this TODO in <file> (line N): <comment> …". Orvlet shows its
Start Task sheet and nothing runs until the user confirms it there. A secret file, an untrusted
workspace or a document that is not the active editor starts nothing.
