# Automatic rollback for contained program exceptions

## Goal

When a contained RunCode program exits with an unhandled runtime exception or reaches its execution timeout, Orvlet automatically restores workspace files that were changed by successful file tools called from that same RunCode invocation. The rollback is scoped to that invocation and remains visible and redoable in the task's checkpoint tree.

A completed program is not rolled back, including one that catches its own exception. An explicitly cancelled program is not rolled back: Stop remains the user's decision. Syntax/input failures before execution and failures from a nested tool call that the program catches do not trigger this behavior. If a nested call was started without awaiting it, RunCode waits for that already-started executor call to settle before recording completion or compensation.

## Ownership and flow

- `createNestedToolCallPort` owns the capture of successful nested tool results for one parent RunCode call. It continues to route every call through the regular executor, permission checks, hooks and approvals.
- The RunCode handler owns the failure decision. It drains nested calls already started by the sandbox before checkpointing or rolling back, so a late write cannot escape the invocation history. It asks its nested port to roll back only after a `failed` or `timed_out` process outcome or an unexpected runner exception, never after `cancelled` or `completed`.
- Core runtime checkpoint persistence owns durable history. Successful nested file changes are recorded as one task checkpoint. A failed RunCode that changed files records the nested mutation checkpoint followed by a compensation checkpoint for the paths actually restored. A cancelled RunCode records completed nested file changes but does not compensate them. Existing checkpoint planning and Redo derive from those records.
- The renderer and Main keep no rollback state. The Local Host/runtime for the task's workspace owns the mutation and checkpoint records.

## Scope and safety

1. Capture only successful nested tools whose output includes the same validated `filePath`, `originalFile`, `content` or deletion marker, and structured patch data already used by workspace checkpoints. Group repeated changes to one path into the first original state and final post-tool state.
2. Resolve every path through the workspace path rules and refuse rollback when a candidate escapes the task's workspace, is unreadable, or no longer has the exact content produced by the nested calls. Such paths are preserved and reported as skipped; this is the concurrent-edit boundary.
3. Restore the original state with an atomic filesystem operation and the observed filesystem revision. Creating a deleted file must fail if another file appeared at that path; deleting a file created by the nested call must require its observed revision. Do not overwrite concurrent changes. If the filesystem cannot guarantee conditional removal, skip rollback actions that need deletion, preserve the nested mutation, and direct the user to the workspace checkpoint for manual recovery.
4. Journal the compensation. If an operation fails, compensate completed rollback writes back to the post-RunCode state. Report a failed or partial rollback with counts; never claim the workspace was fully restored unless each eligible path was restored.
5. Do not infer file changes from shell output, process state, a diff printed by the program, or a tool error. Shell/Bash writes, user edits, external side effects, conversation history, and files changed by any other tool call are out of scope.
6. Keep tool approvals, sandbox enforcement, workspace identity, and per-task runtime ownership unchanged. Automatic rollback is a compensating write for already-approved nested file-tool changes, not permission to run tools or widen the sandbox.
7. Store paths, before/after contents and structured patches only in the existing session-scoped checkpoint artifact. User/model-visible summaries and logs carry counts and outcomes, not file content.

## Checkpoint and redo behavior

Successful nested file changes are checkpointed even when the contained program completes normally. The failed nested mutation is represented first as the pre-rollback checkpoint (first original contents, final post-tool contents). If rollback succeeds for a path, a following checkpoint records the compensating change (post-tool contents to restored contents). Restoring the earlier safe checkpoint leaves the file unchanged when automatic rollback fully succeeded. Restoring the pre-rollback checkpoint re-applies the failed program's file state through the existing restore/Redo flow. External edits still use the existing `externalEdit` policy and are never silently overwritten.

## Failure semantics

- No nested file changes: return the original RunCode failure without a rollback attempt.
- All eligible paths restored: keep the original exception/timeout and add a concise automatic rollback result.
- External, unreadable, unsupported, or out-of-workspace paths: leave them as found, list counts in the RunCode result, and retain checkpoint evidence for the actual nested mutation. Filesystems without conditional-removal support must preserve nested creates and avoid restoring nested deletes when that restoration could not be compensated safely.
- Filesystem write failure: attempt journal compensation; report both rollback and compensation outcome. Checkpoint evidence must describe only operations known to have completed.
- Stop/cancellation: do not start automatic rollback. Capture any successful nested file-tool changes in the checkpoint tree so partial work is visible and can be restored explicitly.

## Migration

No persisted preference or database migration is introduced. Existing checkpoint artifacts and older RunCode results remain readable. The behavior applies only to newly executed contained RunCode calls and only to mutation metadata returned by the nested file tools.

## Verification

Focused tests must exercise the real RunCode handler plus nested executor port and checkpoint persistence for: successful nested edit followed by exception; repeated edits to one path; timeout with an in-flight nested call; caught exception; Stop; external edit between nested write and rollback; file creation/deletion; unsupported conditional deletion; rollback failure and compensation; and checkpoint history/Redo. Filesystem adapter tests must cover conditional create, overwrite, remove, and a replacement at the final remove boundary. Real Electron/local-model acceptance is separate from these source-level gates.
