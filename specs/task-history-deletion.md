# Deleting a task's history

Deleting a task (the task list's **Delete task…**, deleting archived tasks, or `orvlet task delete`
in the CLI) removes what Orvlet keeps of that task, not only its place in the list. Parity row 1511
(v292: "removed content is no longer exposed").

## What is removed

| Store | What the task left | On deletion |
| --- | --- | --- |
| Agent session store (`~/.orvlet/sessions.db`, or `ORVLET_SESSION_DB_PATH`) | The session tree (the task, its subagents, side chats and workflow children): messages, parts, entries, inputs, todos, prompt recall rows (`input_history`), workflow and activity rows. A fork made from the task is not part of it: a fork is a task of its own in the task list (it keeps its parent link and is deleted only by deleting the fork itself), so it and everything under it stay. A fork keeps its own copy of the conversation (its messages were copied when it was made) | Deleted in one transaction by the store's deletion admission (`specs/cli-task-deletion-admission.md`). The connection runs with `secure_delete`, so freed pages are zeroed, and the write-ahead log is checkpointed and truncated. Only the session ids stay, in the `deleted_task_id` tombstone that refuses stale writes. |
| Per-session files beside the store (`<cli storage>/exec`, `sessions`, `agents`, `artifacts`, `image-cache`, `pdf-cache`, `video-cache`) | Tool outputs, subagent records, artifacts, attachment copies | Removed, except an artifact file (`artifacts/<session>/…`: a stored tool output, attachment or artifact) that a surviving session still links as `orvlet-artifact://<deleted session>/<id>`, which a fork's copied messages do. That file stays at its path so the fork's link still opens; the derived attachment copies in the caches are removed and made again from it when needed. See "Forks". |
| Model input/output records (`<cli storage>/debug/model-io-<session>.jsonl` in development builds, `<cli storage>/rollout/model-io-<session>.jsonl` in packaged builds, which keep the three most recent sessions) | The full model requests and answers | Removed. |
| Profile and recipe snapshots (`session-agent-profiles`, `session-permission-profiles`, `session-recipe-limits`) | The task's settings at its start | Removed. |
| Orvlet Engine caches | The task's KV cache in the engine's memory | Dropped (one attempt, 2 s budget). |
| Desktop task index (`~/.orvlet/v2/tasks-index.sqlite`) | Title, search text, sealed text, metadata, search vectors, held inbound messages, collection membership, annotations | The row stays as a tombstone so a stale sync cannot bring the task back, but its title, search text, sealed text and metadata are cleared (only identity, kind and times stay); the full-text index is merged so no segment keeps the words; freed pages are zeroed (`secure_delete`) and the log is checkpointed. |
| Composer recall (the last 30 prompts per project, in the app's local storage) | The prompts sent to the task | Each entry is tagged with the task it was sent to (a draft sends to its prewarmed session; a prompt sent before the draft had a session is tagged when the draft becomes the task); deleting the task removes its entries in every project. Entries saved before tagging have no task and stay until recall is cleared. |
| Unsent composer draft (app local storage) | Text typed for the task and not sent | Removed. |
| Startup shell snapshot (app local storage) | The sidebar as last shown, with the task's name | Dropped; the next capture (within 15 s, or when the window hides) writes one without the task. |
| App window storage files (`<session data>/Local Storage/leveldb`) | Chromium keeps removed localStorage values (sent prompts, cleared drafts) in its log and table files until a compaction | Rewritten: see "App window storage". |
| Supervised browser tab recovery (`browser-tab-recovery.json` in the app's user data) | The URL, title and navigation entries of the task's supervised agent tabs | Removed with the task's browser profile release (archive or delete; `specs/browser-use.md`, "Attention supervision (row 1531)"). |
| Project memory | Memories the task wrote | Not deleted: a memory supported only by deleted tasks is hidden for the user's review (`specs/memory-review-corrections.md`, "Deleting a source task"). |
| Audit log (`audit_log` in the session store) | One record per tool approval and execution: tool name, outcome, a digest of the input | Kept: it is an append-only, hash-chained record and holds no message text (`specs/audit-log.md`). |
| Git snapshot refs (`refs/orvlet/snapshots/<session>/…`) | Workspace file snapshots, never conversation text | Removed after 14 days with any other stale snapshot (`specs/interrupted-turns.md`). |

## App window storage

Chromium writes localStorage to a LevelDB database and removing a value only appends a deletion
record; the old value stays in the log or table files until a compaction, which may never come. So
after the renderer has removed a deleted task's recall entries and draft, it asks Main
(`purgeLocalStorageResidue`, `orvlet:purge-local-storage-residue`; several deletions within 0.5 s
share one call). Main (`packages/desktop/src/main/localStorageResiduePurge.ts`), one call at a time:

1. reads the requesting window's whole localStorage (the IPC gate admits only Orvlet's own windows);
2. checks the database's `META:<origin>` records; if any origin other than the window's is there, it
   stops and changes nothing, so no other page's data is lost;
3. clears the session's localStorage (`clearStorageData({ storages: ["localstorage"] })`), which makes
   Chromium delete and recreate the database (clearing one origin does not: its old values stay in
   the files);
4. writes the copy back through that window, or another Orvlet window of the same origin if it
   closed meanwhile, and flushes.

Other windows see the values go and come back within the same moment; a value another window writes
between steps 1 and 4 is lost. If no window can write the copy back (the app quits in between), the
app's localStorage starts empty: interface preferences kept there return to their defaults.

## Who deletes it

- **Desktop.** The Host writes the tombstone first (the task leaves the list at once), then asks the
  agent process that owns the task's local workspace, through `task/deleteHistory` (`{ workspacePath,
  workspaceIdentity?, taskIds }`), to delete the history. That process closes each session of the
  deletion tree it holds open (never a fork: an open fork keeps running), then deletes the session trees; its own claims on them do not refuse the deletion, any other
  live process's claim does. The agent answers `{ deletedTaskIds, deletedSessionIds, refused,
  walCleared }`. The Host marks the tombstones of `deletedTaskIds` done; a task that was refused or
  not reached keeps its tombstone marked `historyPurgePending` and is retried each time the
  workspace's task list initializes (at most 500 tasks per attempt). The agent starts for this
  without a model. A task already gone from the store counts as deleted.
- **CLI.** `orvlet task delete` runs the same store deletion and file removal in the CLI process.
- **Temporary chats** are purged when closed (`specs/temporary-chat.md`).

## Forks

A fork (`forkAssistant`, `task_type = 'fork'`) is a task of its own. Deleting its parent:

- does not delete it, nor anything under it (`TASK_DELETION_TREE` in
  `adapters/.../session-deletion-admission.ts` stops at a fork; `listSessionTree`, which still
  includes forks, keeps refusing to move a task that has linked children);
- does not close it: the agent closes only the sessions of the deletion tree
  (`listSessionDeletionTree`), so a fork open in this window, even with a running turn, keeps
  running;
- keeps the stored files its copied messages link. After the rows are deleted the store reads the
  surviving sessions' parts and entries (opened with the storage key when encrypted) for
  `orvlet-artifact://<deleted session>/<id>` links; the deleted session's artifact files whose names
  hold a linked id stay, everything else of it goes. If the store cannot read them (the storage key
  is not available), every artifact file of the deleted sessions is kept rather than breaking a fork;
- the delete confirmation says so: "Forks of this chat are not deleted: each keeps its own copy of
  the conversation and the files it links.", preceded by the number of forks the window's task
  list holds ("This chat has 2 forks.") when it has any.

A surviving fork can be renamed and can save more messages or parts, including after the
database is reopened. A write to that fork does not acquire a claim on its former parent.
The parent tombstone still rejects a stale write or a new fork of the deleted task.

A kept file stays after its last linking fork is deleted too (it belongs to no surviving session's
tree); it is removed by no later deletion. Deleting the fork itself removes the fork's own tree as
for any task.

A temporary chat cannot be forked (`guard.forkTemporaryChat`, `specs/temporary-chat.md`).

### Copied image previews

When rebuilding a fork's transcript, the V4 host can expose the saved image of a local file pick as
the copied user attachment's `previewRef`. Keep its submitted `ref` and stored intent unchanged.
The child must have a matching system fork notice after the copied message. The message's recorded
source must name that direct parent. At the same attachment index, the child's own file part must
match the message, original path and stored image URI owned by that parent. If any evidence is
missing or disagrees, leave the attachment unchanged. This applies to existing transcripts without
a migration and requires no lookup of the deleted task.

The same exact image can then appear in a copied assistant reply through the existing user row
permission. A link in Markdown, a retained file or a parent ID alone grants no preview access.
Sharing permissions and the gateway's session ownership checks stay unchanged.

## Limits

- A remote workspace's history lives on its host; deleting such a task in the desktop removes only
  the local tombstone's text. Its host keeps the history until it is deleted there.
- When another process keeps reading a database while it is deleted, its log may not be truncated
  at once (`walCleared: false`); the zeroed pages reach the main file at the next checkpoint.
- Copies outside Orvlet (Time Machine, file sync, an exported task bundle) are not reached.

## Verification

- `apps/orvlet-cli/packages/bootstrap/test/fork-image-preview.test.ts` checks the saved preview
  during cold replay and rejects mismatched ownership, paths, indexes and unrelated Markdown links.
- `tests/task-history-deletion-row1511.test.ts`: the real protocol agent answers two tasks; one is
  deleted through `task/deleteHistory`; its rows, per-session files and `debug/`/`rollout/` model
  records are gone and no byte of its unique marker remains anywhere in the isolated home (UTF-8 or
  UTF-16); the other task is untouched; a second call is a no-op; the store still refuses a task
  another connection holds open.
- `apps/orvlet-cli/packages/adapters/test/forkSurvivesParentDeletion.test.ts`: the store keeps a fork
  and its rows when its parent is deleted, and lists the links surviving sessions hold.
- `tests/fixtures/ui-live-fork-survives-parent-delete.row1511.mjs` deletes the parent during
  a fork's active turn, checks that unlinked files disappear, restarts the same source or
  pinned packaged application, and sends a new message from the surviving task. Its local
  scripted provider distinguishes the new answer from the two restored answers.
- `tests/task-history-fork-survives-row1511.test.ts`: through the real protocol agent, a fork with a
  running turn survives its parent's `task/deleteHistory`, finishes its turn, and the parent's
  artifact file its copied messages link still exists while the parent's other files are gone.
- `packages/services/test/taskHistoryDeletionTombstone.test.ts`: no byte of a deleted task's title,
  search text or metadata remains in the task index files; the tombstone stays pending until marked.
- `packages/ui/test/promptHistoryTaskDeletion.test.ts`: recall entries of a deleted task are removed
  in every project; untagged entries stay.
- `tests/local-storage-residue-purge-row1511.test.ts`: the copy, clear and write-back order, the
  refusal when another origin is in the database, the fallback window, one purge at a time.
- `tests/fixtures/memory-source-deletion-electron-row1511.mjs`: in the real app, after Delete task
  and a relaunch, the whole disposable home (including the Electron profile) holds no byte of the
  deleted task's unique prompt marker, in UTF-8 or UTF-16.

## Bound scheduled tasks (row 3212)

Deleting a task also deletes the scheduled tasks bound to it (`targetTaskId`, for example a research
follow-up). `deleteTaskHistory` on the Host's agent service calls
`AutomationService.deleteBoundToTasks(workspace, taskIds)` before the agent process removes the
history; the lookup is scoped by workspace key (`workspaceIdentity?.trim() || workspacePath`), so a
same-named task id in another workspace is untouched. The call is idempotent, so the retry of a
pending history deletion is harmless. Unbound scheduled tasks are never removed. Executed:
`pnpm exec tsx --test packages/services/test/automationTaskDeletion.row3212.test.ts`.

The renderer cleanup (`packages/ui/src/lib/taskListMetaSync.ts`) also leaves no in-memory visual reply
page for the deleted task (`forgetVisualReplyPagesForTask`; the stored page goes with the task's transcript),
clears its Settled/snoozed shelf entry, and cancels a pending Resume-at-reset continuation. A deleted
open task clears `activeTaskId` rather than selecting another task, so a snoozed task is not opened.
Executed: `pnpm exec tsx --test packages/ui/test/taskDeletionCleanup.row3212.test.ts` and the Electron
fixture `tests/fixtures/task-deletion-cascade.row3212.mjs` (the deleted open task's page and Settled
entry go with it; the snoozed task is not opened and still wakes).

## Browser recordings (row 3212)

A deleted thread also takes its browser recordings with it. The Local Host's delete proxy already
posts the deleted task ids to main (`BrowserTaskProfilesRelease`); that handler now additionally
calls `BrowserGuestManager.forgetTaskRecordings(taskIds)`, which aborts the task's running
recordings, forgets its terminal results instead of keeping them for the one-hour result TTL, and
removes their video artifacts immediately. The decision rule is pure and unit-tested
(`packages/desktop/src/main/browserView/browserRecordingLifetime.ts`). Recordings are in-flight
results, not history: nothing of them survives an app restart, and other tasks' recordings are
never touched. Executed: `pnpm exec tsx --test packages/desktop/test/browserRecordingLifetime.row3212.test.ts`.

## Project removal counts only listed threads (row 3212)

The sidebar's remove-project gate (`hasRunningListedWorkspaceChat`) counts only the threads the
project list shows — including resting, snoozed and not-yet-loaded ones, whose live state comes
from the sessions index the window already subscribes to. A loaded runtime of a thread outside the
list never opens the confirmation dialog. Executed:
`pnpm exec tsx --test packages/ui/test/workspaceRemovalSafety.row3212.test.ts`.

## Retrying interrupted file cleanup

For `task/deleteHistory`, the SQLite store records the admitted deletion tree in the same
transaction that removes its rows. A private `local_setting` entry holds the exact session ids,
a random nonce and digests binding the operation to the root, storage folder and workspace key
(`workspaceIdentity?.trim() || workspacePath`). It holds no paths, titles, messages or credentials.
Only the store creates or acknowledges this entry. No schema migration or wire change is needed.

The Host's existing retry can resume this operation after a restart. The store checks the scope,
the recorded ids and their tombstones, refuses live or malformed entries and reads the remaining
artifact links again. A failed file removal leaves the entry pending. The agent acknowledges
the entry only after cleanup succeeds. Acknowledgement keeps the ordinary stale-write tombstones.
Deletions committed by older agents have no recorded tree, so a retry cannot infer their descendants.

`apps/orvlet-cli/packages/bootstrap/test/session-file-cleanup-retry.test.ts` exercises a failed
removal, reopening the store, refusal under a different identity and successful recovery with a
surviving fork.
