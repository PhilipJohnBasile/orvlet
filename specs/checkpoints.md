# Checkpoint tree: restore and redo

## Goal

Autonomous work is cheap to undo. Every task has a timeline of checkpoints (one per turn and one per
file-changing tool batch). The user can open it, see what each checkpoint changed, restore the
conversation, the files or both to any checkpoint with an exact preview, and redo: whatever a
restore undid is kept as a branch that can be re-applied. Edits the user made outside the agent are
never discarded silently.

## Ownership

- The agent runtime of the task (`apps/orvlet-cli/packages/core/src/runtime/methods/checkpoint-tree.ts`)
  owns the timeline, plans and applies restores. The planning rules are pure functions in
  `apps/orvlet-cli/packages/core/src/runtime/helpers/checkpoint-tree-plan.ts`.
- The v4 gateway exposes two read-only queries and one command. The command goes through the
  session's `CommandInbox` like every other command (per-session FIFO admission, CAS on
  `baseRevision`), so it is ordered with prompts, queue operations and other rewinds.
- The renderer only reads and asks (`packages/ui/src/v4/CheckpointTreeDialog.tsx`). Main owns no
  checkpoint state.
- Requests are routed to the Host and runtime of the task's own workspace
  (`workspaceIdentity?.trim() || workspacePath`, plus the remote session ID for remote workspaces),
  the same way as `v4/conversation/fileChanges`. File paths are resolved against the runtime's
  workspace root, which is the worktree directory for a worktree task.

## Checkpoints

A checkpoint id is one of:

| Id | State it names |
| --- | --- |
| `start` | Before the first turn of the task. |
| `turn:<userMessageId>` | After the whole turn started by that user message (active branch only). |
| `step:<checkpointId>` | Right after one file-changing tool batch: consecutive `CheckpointCreated` records of one assistant message. The id is the batch's last record. |
| `restore:<restoreId>` | The state a restore replaced (its redo target). |
| `compaction:<boundaryId>` | The full conversation just before that context compaction (see "Before a compaction"). |

- Only file changes that produce a workspace checkpoint (Write, Edit, ApplyPatch and other tools
  that report `originalFile`/`structuredPatch`) are tracked. RunCode also records successful nested
  file-tool mutations from that invocation. On an unhandled RunCode exception or timeout, it records
  the nested mutation and any completed automatic compensation as ordered checkpoints. Changes made by shell
  commands are not captured; the list says so and never claims they are restorable.
- The list (`v4/conversation/checkpoints`) returns, in order: `start`; each turn of the active
  branch with its prompt preview, time and changed files (path, additions, deletions) and its step
  checkpoints; each restore point as a **branch** entry attached after the checkpoint it restored
  to, naming the turns it undid; and each fork of this task (`SessionForked`) as an informational
  entry. The files of a turn are read from the checkpoint artifacts; an unreadable artifact is
  reported as such.

## File history and restore plan

- The disk has one linear history per task: tool checkpoint records and restore records, ordered
  by time (then sequence). Conversation branches do not change that order.
- Restoring files to checkpoint X undoes, newest first, every record after X. For each path the
  target is the `before` content of the earliest record after X (`null` means the file did not
  exist) and the **expected current** content is the `after` content of the newest record.
- Mutation snapshots use `null` only for a path that did not exist; `""` is a valid original state
  for an existing empty text file. Write results, restore and compensation preserve this distinction.
- Each path in the preview has one status:
  - `restore` / `create` / `delete`: the file will be written, created or deleted; the preview
    carries a diff from the current content to the target;
  - `unchanged`: current content already equals the target (nothing is written);
  - `externalEdit`: the current content is neither the expected content nor the target. Something
    other than the agent (usually the user) changed it after the checkpoint;
  - `unreadable`: the file or its checkpoint artifact could not be read. An unreadable path blocks
    the restore.
- A restore is never applied while any path is `externalEdit` unless the request says what to do
  with those paths:
  - `keep`: skip them; the user's version stays and is not part of the restore;
  - `overwrite`: restore them too. The user's version is saved in the restore point, so Redo brings
    it back.
  Without a choice the command returns `blocked` with the preview and writes nothing.
- Writes are journaled; if one fails, every file already written is put back and the restore
  reports failure. The file state is re-read and re-planned when the command runs, so a preview is
  never trusted as the plan.
- Automatic RunCode rollback is limited to successful nested file-tool changes from that RunCode
  invocation. It checks current content and filesystem revision, skips changed or unreadable files,
  and preserves candidates requiring conditional deletion when the filesystem cannot guarantee it;
  their nested mutation remains available for manual checkpoint recovery. It records only completed
  compensation. It never reverts shell writes, user edits or other calls. Stop records completed
  nested file changes but never starts automatic rollback.

## Conversation restore

- `turn:<id>` keeps the active-branch messages up to and including that turn; `start` keeps none.
  A `step:` checkpoint sits inside a turn and cannot restore the conversation (files only).
- The runtime commits the new active branch with the append-only branch cut already used by edit
  and retry (`session.revert.keptMessageIDs` + `branchCutAfterMessageID`, new `branchGeneration`),
  cancels running background work of removed turns (fail closed) and rebuilds history, read-file
  state and context. Removed messages stay in the store.
- A conversation restore does not emit an applied `RewindTriggered` cut; the gateway rebuilds the
  conversation projection from the transcript instead, and subscribers resync. This is what lets a
  redo bring rows back. The rebuild merges the active transcript with the runtime's in-memory events;
  events of finished turns whose messages are stored but not on the active branch are dropped
  (`inactiveTurnIds` in `cold-event-merge.ts`), so an undone turn cannot reappear from memory.

## Before a compaction

Context compaction replaces older turns in the model's context with a summary or a note
(`specs/model-context-compaction.md`); the original messages stay in the store. The timeline shows
every compaction of the active branch as a **Before compaction** entry, attached after the turn in
which it happened, with its time, whether it was automatic, and the context size before and after.

- Restoring it keeps the active-branch messages of the last turn that had finished before the
  compaction (all of them when the compaction ran as its own `/compact` turn; the turns before the
  interrupted one when it ran inside a turn), and nothing from the compaction itself. The rebuilt
  history has no compaction boundary in it, so the model sees the full, unsummarized conversation
  of that point again. Turns after it leave the conversation and are kept as an undone branch, like
  any restore, so Redo brings the compacted state back.
- It is conversation-only: files and "both" are unavailable with the reason
  `compactionConversationOnly` ("Only the conversation goes back to a compaction; use a turn to
  restore files."). Everything else (CommandInbox admission, CAS, running guard, restore point,
  redo, background-work cancellation) is the conversation restore above.

## Restore modes

`mode` is `both` (default when available), `files` or `conversation`. `both` writes files first and
commits the conversation inside the same journal: if the conversation commit fails the files are
put back. A mode that is unavailable for the checkpoint is reported with a reason and is not
offered as an enabled choice.

## Restore points and redo

- Every applied restore records a restore point (session entry `runtime/checkpoint_restore`):
  target checkpoint, mode, time, the active message ids before and after, and a file snapshot
  artifact with the before/after content of each written path. The snapshot is stored like a tool
  checkpoint artifact, so the file history treats a restore as one more record.
- `restore:<id>` (Redo) returns to the state before that restore: the conversation branch it
  replaced and the files it changed. It is itself a restore, so it records a restore point and can
  be undone again.
- Conversation redo is unavailable when the restore did not change the conversation, or when a
  later edit or retry cut a message of that branch (the projection would cut it again).
- The UI lists restore points newest first as branches; nothing is ever deleted by restore or redo.

## Safety

- The command is rejected while a turn of the task is running (`guard.checkpointRestoreBusy`) and,
  through CAS, when the conversation changed after the user looked at it (`stale`).
- A restore never runs a shell command, never calls Git and never touches paths that are not in
  the plan.
- Logs carry ids, counts and statuses, never file contents or prompts.

## Interface

- **Open**: ⇧⌘H / Ctrl+Shift+H (`openCheckpoints`, rebindable in Settings → Shortcuts; not in the
  reserved list or a macOS menu reservation, unique among the defaults), or **Checkpoints…** in the
  command palette while a task is open. Both ask the open task's pane through a window event
  (`packages/ui/src/v4/checkpointTreeRequests.ts`); with no task open a toast says so.
- The dialog has a `listbox` of checkpoints on the left (↑/↓ move, Home/End and Page Up/Down jump,
  Enter moves focus to the Restore/Redo button; nothing is restored without pressing it). Each option
  has an accessible label such as "Turn 2, Add a README, 3 files" or "Undone branch, Undid turns
  3–4, restored at 10:42". The details on the right show the files the checkpoint changed, the mode
  choice (a `radiogroup`; unavailable modes are disabled with their reason) and the restore preview:
  how many turns leave or come back to the conversation and every file that changes, with its status
  and an expandable diff. External edits are listed with **Keep my edits** and **Overwrite (saved
  for Redo)**; Restore stays disabled until one is chosen.
- After a restore a toast summarizes it with **Redo** (10 s), which applies the new restore point
  with the same mode. If Redo is blocked (for example by a new external edit), the dialog opens on
  that branch so the user can decide.
- After a restore that wrote files, the runtime adds a system reminder to the model context naming
  the changed files, so the next turn does not rely on edits that were undone. It is in-memory
  context, not a transcript message.

## Verification

- `apps/orvlet-cli/packages/core/test/checkpoint-tree.test.ts`: timeline construction, restore
  plans for each mode, external-edit detection (block, keep, overwrite), journal compensation,
  redo of files and conversation, and redo availability.
- `packages/ui/test/checkpointTree.test.ts`: list flattening, keyboard navigation and labels,
  shortcut default and conflict check.
- `apps/orvlet-cli/packages/bootstrap/test/v4-compaction-checkpoints.test.ts`: through the real agent
  with a scripted model, a turn that is compacted lists a `compaction:` checkpoint; restoring it
  brings the unsummarized messages back into the next model request (no summary text), the preview
  offers the conversation only, and Redo returns to the compacted state.
- Manual: isolated profile with a local model; three turns that edit files, restore to turn 1,
  edit a file by hand, restore again (protection), redo.

## Git hardening

Orvlet's own Git here is hardened as described in `specs/git-hardening.md`. Every Git call of a checkpoint runs at `internal-write`.

## Bounded row1166 boundary and persistence candidate

This candidate captures a validated content-free scratchpad checkpoint reference in the stable
completed-turn anchor before TurnComplete publication. It reuses the registered root runtime
owner and operation queue, ignores tool allowlist visibility only for this internal maintenance
read, and checks branch/owner lifetime before and after storage awaits. Child task boundaries do
not acquire another scratchpad owner. Explicit empty references differ from absent legacy metadata.

SessionStorePort gains an optional commitConversationBranchBundle operation. The owning runtime
prepares a new branch and immutable same-session scratchpad/redo entries; the adapter atomically
compares the complete prior revert, ordered persisted message IDs and exact guarded entry sets,
then writes the branch and entries. It refuses foreign IDs, changed admission, reused immutable
entry IDs, malformed input and non-JSON state. Its SQLite transaction has no awaited work inside
it. Storage failure rolls back every write. Existing tool/CommandInbox/Host admission and the
root scratchpad queue remain the authorities; this storage operation grants no tool permission.

This bounded candidate does not yet route normal fork, edit/retry, checkpoint apply or redo
through the new contract. Those consumers must resolve/remap exact historical references,
prepare target/prior states through the existing root queue, and preserve workspace-file
compensation and post-commit failure reporting. File-only restore stays unchanged. Legacy
missing metadata is not interpreted as empty. Full row1166 remains Partial; actual normal
fork/restore/redo, app restart and authorized cross-agent/workflow model acceptance are pending.


### Exact scratchpad consumer transitions (row 1166 successor)

The registered runtime root remains the sole scratchpad owner. Normal fork copies every retained immutable completed-turn reference into child-owned immutable snapshots and rewrites copied anchors; its final copied boundary determines child current state. Selection side chats inherit no scratchpad authority. Preparation and atomic fork commit share the existing root queue.

Checkpoint apply and edit/retry rewind select the exact completed-turn reference of the kept branch, with an explicit initial empty checkpoint for an empty branch. Missing legacy references are unavailable when saved scratchpad history exists; absence is never substituted with the latest or a timestamp-selected state. A legacy conversation with no scratchpad history may keep its absent boundary without fabricating a snapshot.

Same-session transitions hold the existing root queue through preparation and atomic branch/scratchpad/redo persistence. Restore records retain both exact prior and target scratchpad references. Redo uses the saved prior reference, including after cold reopen. Storage compare-and-swap validates the prior branch, ordered transcript and both immutable entry sets. No second queue or cache owns scratchpad state.

Workspace writes retain their existing compensation before the durable conversation transaction. After commit, generation advances immediately and projection/event failures are surfaced as committed-state failures; workspace writes are not compensated against an already committed branch. Files-only and within-turn step restores do not transition scratchpad state. Tool visibility does not grant maintenance access: internal transitions require the registered root, current branch and session ownership, and retain ordinary Host command and approval admission. Actual Electron UI, remote identity and restart acceptance remain separate gates.

## Row 1166 reviewed consumer correction

The existing public atomic fork transaction returns an explicit committed/replayed outcome. Its SQLite writer transaction admits the exact source command fact and parent source CAS before owner-prepared workspace callbacks. Replay returns the exact existing child and invokes no workspace callback or fresh parent notification. Successful source admission keeps that same writer lock through preparation, child/fact persistence and precommit compensation. Callbacks perform only already-admitted workspace effects; they cannot create command identity, nested storage writes or a parallel owner. Compensation occurs while the transaction remains exclusive, before rollback; failures retain uncertainty and the original cause. A new command fact from another store connection therefore cannot arrive between workspace preparation and commit.

Legacy message and cascade Both rewind preplan the conversation cut and all relevant file artifacts, then enter the registered root checkpoint queue. Exact scratchpad boundary/owner/branch preparation precedes journaled workspace mutation; public branch CAS then commits. Any precommit refusal compensates successful file writes, while a durable branch commit is marked before registry/projection/events and retains restored files on later failures. Both emits a joint scope-correct event after durable commit; a refused transition never publishes a successful workspace restore. Pure Workspace scope retains its existing path. No timestamp fallback, fabricated empty legacy snapshot, altered workspace identity or approval bypass is introduced.


### Connection-wide atomic fork admission

The existing SQLite SessionStore connection admits an atomic fork exclusively before any asynchronous key loading or transaction preparation. Every public database operation, including an already-returned workflow journal port and synchronous permission/close operations, holds ordinary connection admission until its synchronous result or asynchronous promise settles. Ordinary operations retain existing concurrency outside a fork. A fork refuses while an ordinary operation is still in flight; other operations refuse explicitly while a fork owns the connection. No unrelated operation may acknowledge a write within that fork transaction. This is connection resource admission, not a second task or command owner, and supplies no command identity or approval.

Exclusive admission remains held through workspace preparation, durable commit or rollback, and awaited precommit compensation, including abort or compensation failure. It releases in all settlement paths after the transaction settles. Busy refusal requires an explicit caller retry after settlement; no hidden retry or success is fabricated. Replay and source CAS still precede workspace effects. The connection guard does not race a callback against a timer: aborted callbacks must settle all started effects before compensation and release.
