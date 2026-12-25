# Deliverables: the `present` card, task outputs and the gallery

The agent can hand finished work to the user as a card, every task keeps a list of what it
produced, the user can copy a task's files into a folder of their choice, and a searchable gallery
shows what all tasks of the project produced. Everything is local: nothing is uploaded, and the
only files written outside Orvlet's data folder are the ones the user asks to save.

## The `present` tool

- Registered in the agent CLI's built-in tools
  (`apps/orvlet-cli/packages/core/src/tool/handlers/present.ts`, contract
  `apps/orvlet-cli/packages/contracts/src/tools/present.ts`). Read-only, low risk, no approval.
- Input: `{ summary: string, deliverables: [{ title, path?, kind: "file" | "artifact" | "link" |
  "diff" | "report", action?: "created" | "modified" | "deleted", description?, url? }] }` (at
  least one deliverable). Offered in the Full prompt profile (not in Compact or Minimal, whose
  tool lists stay small). The handler makes paths inside the workspace relative to it and echoes
  the list; it reads and writes nothing. It never claims that a file exists: the card checks.
- The tool is a declaration. Its result is part of the persisted transcript, so the card and the
  task's outputs are rebuilt from the transcript after a restart.

## Deliverables card (renderer)

`packages/ui/src/ToolCallBlocks/renderers/present.tsx`, dispatched by tool name in
`resolveRenderer.ts`, replaces the generic tool row for `present`:

- Header "Deliverables" with the number of items; the summary below it as plain text (not
  Markdown, so a summary cannot inject markup or load images).
- One row per deliverable: an icon by kind, the title, the path (for files) or host (for links),
  the action badge (Created, Modified, Deleted) and the description.
- File and artifact rows are buttons:
  - a path whose extension is an artifact kind (`specs/artifacts.md`: HTML, SVG, Markdown, Mermaid,
    images) opens **as an artifact** in the side pane;
  - any other path opens in the file preview (`onOpenCodeViewer`);
  - a `deleted` row is not a button;
  - a path outside the project (absolute elsewhere, or with `..`) is marked "Outside the project" and
    opens only after a confirmation naming the path. The same applies in the Deliverables dialog and
    the gallery, where such images are never thumbnailed.
- Link rows open the URL in the embedded browser (`onOpenBrowserUrl`) when it is `http` or
  `https`; other schemes are shown as text and cannot be opened.
- While the tool is running the card shows its summary only; a failed call falls back to the
  generic failure row.

## Task outputs index

The Host that owns the workspace keeps, per task, the list of things the task produced. It is a
projection of the transcript, derived by one owner, and never edited by the renderer.

- **Owner.** The Host's task index syncer (`orvletTaskIndexSyncer`), which already reads each
  session snapshot when a task is created, resumed and when a turn ends, derives the task's
  outputs from the snapshot's completed tool calls (`deriveTaskOutputs`, pure) and hands them to
  `TaskOutputStore` (`packages/services/src/task-outputs/`). No other component writes the store.
- **What counts as an output** (completed tool calls only, newest wins per path or URL):
  - each deliverable of a `present` call (`source: "present"`);
  - `Write`/`Edit`/`MultiEdit`/`ApplyPatch` of a file whose extension is an artifact kind
    (`source: "write"`);
  - `GenerateImage` results (`kind: "image"`) and `CreateDocument` results (`kind: "document"`).
- An entry is `{ id, kind: "file" | "artifact" | "image" | "document" | "link" | "report" |
  "diff", title, path?, url?, description?, action?, source, toolCallId, createdAt }`. Paths are
  workspace-relative when inside the workspace. Link URLs pass the shared secret redaction
  (`redactSecretText`) before they are stored; a URL that changes under redaction is dropped.
  At most 500 entries per task.
- **Storage.** `<orvlet data root>/task-outputs/v1/<workspaceHash>/<taskKey>.json`
  (`workspaceHash` = SHA-256 prefix of `workspaceIdentity?.trim() || workspacePath`, `taskKey` as
  in `specs/artifacts.md`), `{ version: 1, workspaceKey, taskId, title, updatedAt, outputs }`,
  runtime-validated on read, written atomically (temp file + rename, mode 0600). An unreadable
  file is set aside as `<name>.corrupt-<time>` and rebuilt at the next sync. Unchanged outputs are
  not rewritten. Temporary chats and subagent children are not indexed (they never reach the
  task index write this follows). A task the task index marks deleted is left out of search and
  its file is removed the next time the workspace is searched. This metadata (paths, titles, redacted link URLs) stays plaintext when encrypted
  storage is on (listed in `specs/encrypted-storage.md`), like review comments.
- **Remote workspaces.** The remote workspace's own Host derives and stores its outputs; the
  renderer reaches them through `useWorkspaceServices(path, remoteSessionId, workspaceIdentity)`.
  Outputs of two workspaces are never merged because their paths match.
- **Service** (`ITaskOutputService`, Host):
  - `listTaskOutputs({ taskId })` for the workspace the service is bound to;
  - `searchOutputs({ query?, kinds?, limit? (≤ 500) })` across the workspace's tasks, newest
    first, matching every query word (case-insensitive) against title, path, URL, description
    and task title;
  - `saveTaskOutputsToFolder({ taskId, destination })` (below).

## Deliverables dialog and the outputs folder

- The task menu (header "…" and the sidebar row's context menu) has **Deliverables…** and the
  command palette has **Deliverables…** and **Open artifacts gallery** (open task only). Like
  conversation export, they dispatch a window request `{ taskId, scope: "task" | "all" }`
  (`packages/ui/src/deliverables/taskOutputsRequests.ts`); the session pane showing that task
  answers with its workspace's services and opens the dialog
  (`packages/ui/src/deliverables/TaskOutputsDialog.tsx`). If no pane shows the task, a toast asks the
  user to open it.
- **This task** lists `listTaskOutputs`, grouped by kind (Artifacts, Images, Documents, Files,
  Diffs, Reports, Links), each row opening like a card row. The list is read when the dialog opens;
  the store is updated when a turn ends.
- **Save to folder…** (the task's outputs folder) asks for a folder with the native folder picker
  (`IPlatformService.selectDirectory`) and calls `saveTaskOutputsToFolder`. The Host creates
  `<destination>/<task title words>-<yyyy-mm-dd>/` (a numeric suffix when it exists; never
  overwrites) and copies every output file that still exists and whose `realpath` is inside the
  workspace, keeping relative paths. It writes `deliverables.md` (or `orvlet-deliverables.md` when a
  copied file already has that name) listing every entry (links, reports and descriptions included)
  and returns the folder, the copied files and the skipped entries with reasons (missing, outside
  the project, not a file, over 100 MiB in total). A toast offers **Reveal in Finder**. Nothing is
  written without the folder picker. Remote workspaces do not offer it (the copy would land on the
  remote host).

## Gallery

- **All tasks** in the dialog (and **Open artifacts gallery**) shows `searchOutputs` for the current
  workspace: a search field, kind filters (All, Images, Artifacts, Documents, Files, Links) and a
  grid. Image outputs show a thumbnail read through the workspace's file service
  (`readMediaPreview`, at most 2 MiB each); other kinds show an icon.
- Each card shows title, path or link, task title and date. Clicking opens the item as in the
  card (artifacts open in the side pane of the open task); **Open task** switches to the task
  through the normal task selection path.

## Verification

- `apps/orvlet-cli/packages/core/test/present-tool.test.ts`: registration and path handling.
- `packages/services/test/taskOutputs.test.ts`: derivation from a snapshot (present, Write of an
  artifact kind, GenerateImage, CreateDocument, failed calls ignored, newest wins, redacted and
  dropped URLs), store round trip, corrupt file recovery, search across tasks, and save to folder
  (containment, no overwrite, `deliverables.md`, skipped entries).
- `packages/ui/test/presentDeliverables.test.tsx`: the card renders every kind, opens artifacts,
  files and links through the right callbacks and does not render the summary as Markdown.
- `packages/ui/test/taskOutputsDialog.test.tsx`: requests reach one pane; the dialog lists and
  opens outputs, saves to the chosen folder, searches and filters the gallery; remote projects have
  no Save to folder.
- `tests/present-deliverables-agent.test.ts`: the real agent offers `present` (Full profile), a
  scripted model calls it, and the task outputs derived from the session's persisted messages are
  listed, searched and saved to a folder.
