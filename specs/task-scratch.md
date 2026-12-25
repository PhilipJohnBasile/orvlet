# Per-task scratch folders (ledger row 1681)

Agents write notes, intermediate data and throwaway scripts while they work. Those files are not
deliverables and should not crowd Artifacts, task outputs or review. Each task gets a scratch
folder for them.

## Location and ownership

- `<orvlet data root>/task-scratch/v1/<workspaceHash>/<taskKey>/`, with `workspaceHash` and
  `taskKey` exactly as for task outputs (`specs/present-deliverables.md`, "Storage";
  `workspaceHash` from `workspaceIdentity?.trim() || workspacePath`). The Host that owns the
  workspace owns the folder; a remote workspace's Host keeps its own. Two workspaces never share a
  folder because their paths match. Created on first use with mode 0700
  (`ensureTaskScratchDir`).
- The folder is in the task data directory, outside the workspace, so Git review, the review pane
  and the workspace file watcher never see it by construction.

## Rules (`packages/services/src/task-scratch/taskScratch.ts`)

- **Outputs.** `deriveTaskOutputs(messages, workspacePath, { scratchDir })` drops every output whose
  path is inside the task's scratch folder (Write/Edit/ApplyPatch, `present`, generated images and
  documents). `createTaskOutputStore({ scratchDirFor })` supplies the folder; the Host wires it in
  `packages/services/src/node.ts`. Scratch files therefore never appear in Artifacts, the
  Deliverables dialog or the gallery.
- **Listing.** `listTaskScratchFiles` lists regular files (no symlinks followed, depth ≤ 6, ≤ 500
  entries), newest first, for a collapsed **Scratch** section.
- **Promote.** `promoteTaskScratchFile({ file, workspacePath, destination? })` copies one regular
  file whose real path is inside the scratch folder into the workspace (default: its name at the
  workspace root; a `-2`, `-3`… suffix when taken; never overwrites; the destination must stay in
  the workspace). The copy is then an ordinary workspace file the user can open as an artifact.
- **Changes.** A file write inside the task's scratch folder still gets its workspace checkpoint
  (rewind works), but it is not recorded in the turn's change summary (`N files changed` with Undo):
  the runtime skips candidates for which `isInsideTaskScratchDirectory` holds
  (`apps/orvlet-cli/packages/core/src/runtime/methods/tools.ts`). The end-of-turn "Activity & checks"
  card (the task walkthrough, `buildTaskWalkthrough({ scratchDirs })`) does not count them either: the
  Host's walkthrough service passes the task's scratch folder and its resolved path.
- **Removal.** Only deleting the task removes its folder: the task service adapter's deletion path
  (`deleteTask`, `deleteArchivedTask`, `deleteArchivedTasks`) calls `removeTaskScratch` for local
  workspaces. Archiving keeps it.

## The agent's scratch folder

- The CLI computes the same folder (`@orvlet/shared/task-scratch-node`, the same keys as the Host)
  from its storage root (`<data root>/cli` gives `<data root>/task-scratch/v1`), the workspace key and
  the session id, for main tasks only (child sessions have none), creates it with mode 0700 when the
  context is built, and names it in the environment section ("Scratch folder for this task") with the
  rule that notes, intermediate data and throwaway scripts go there and deliverables go in the
  project.
- **Write permission.** File tools may read and write inside the scratch folder without the
  "outside this project" ask, like the memory folder; nothing else outside the project changes.
  Shell commands keep the command sandbox's rules.

## RPC and the Scratch section

- `ITaskOutputService.listTaskScratch({ workspaceKey, taskId })` returns the folder and its files;
  `promoteTaskScratchFile({ workspaceKey, taskId, workspacePath, file })` copies one into the
  workspace and returns its path. Read-only task windows may list but not promote.
- The Deliverables dialog of a task shows a collapsed **Scratch** section (file count in the
  summary) under the outputs, with **Promote** per file; a promoted file is an ordinary workspace
  file that opens as an artifact.

## Verification

- `packages/services/test/taskScratchRpc.row1681.test.ts`: the shared key functions match the
  Host's, the service lists and promotes through its RPC methods, and the CLI environment names the
  folder while file tools may write there without asking.

- `packages/services/test/taskScratch.row1681.test.ts`: folder identity per workspace key and task,
  output derivation excluding scratch writes while a deliverable stays, listing without symlinks,
  promote (containment, no overwrite, suffixes, refusal outside the workspace or the folder), and
  removal limited to the task's own folder.
