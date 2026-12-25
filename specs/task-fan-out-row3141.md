# Multi-model send in the new-task composer (row 3141)

Row 3141 of the 2026-11-05 audit: shift-clicking models in the new-task model picker selects
several; Send starts one ordinary task per selected model, each in its own managed worktree for a
Git project, while the composer stays open and the user can choose the base branch.

This is a composer and Host feature. It is not the best-of-N comparison surface
(`specs/attempts.md`) and not a room, council or shared conversation: every task is an ordinary
task with its own session, model, prompt, attachments, permission mode and approvals.

## Selection (renderer)

- The model picker gains multi-selection **only in a new-task draft** (`sessionId === null`).
  Existing tasks keep the single-choice switching behavior unchanged.
- A plain click selects one model exactly as before and clears any multi-selection. Shift-click
  adds the clicked model to the selection, or removes it when it is already selected. The first
  shift-click seeds the selection with the draft's current model and the clicked model, so the
  count names the tasks that Send will start.
- Locked, hidden, not-ready and otherwise unavailable models cannot be added: the picker already
  refuses their selection. The selection holds provider/model values, not display names.
- Selection has no arbitrary model-count cap; the serialized UTF-8 request object is limited to 4 MiB before any effect; the existing prompt and attachment bounds also apply. The toolbar shows the
  count ("3 models") with a clear control while more than one model is selected. The picker shows
  one English hint that Shift-click starts one task per model.
- Switching workspace, starting a different draft, choosing a plain model or completing a fan-out
  clears the selection. The selection is renderer memory only; it is not persisted and it is never
  read by an existing task.

## Send (renderer + Host)

Send with two or more selected models freezes one snapshot and opens a confirmation dialog:

- the prompt text exactly as it would be sent (including visibly serialized composer contexts);
- the attachment references prepared for send;
- every selected model completed through `completeNewModelSelection` (provider, model and its
  reasoning level), or reported unavailable and excluded;
- the existing submission mode (`build`, `edit`, `plan`, `yolo` or `turbo`), with the same runtime
  policy admission as an ordinary task. Each task's later mode changes and every approval remain
  that task's own. No permission mode is widened by fan-out.
- the base branch (Git projects): an editable field seeded from **Start new worktrees from** and the
  project's current branch, listing local branches. Empty means the Host's configured default.

Nothing is sent before the user confirms. The snapshot is frozen at Send: editing the draft while
the dialog is open changes the next draft, not the tasks being started. The composer remains open
and Orvlet does not navigate to one of the created tasks.

## Host ownership

`ITaskFanOutService` is served by the Host that owns the project (the window's Local Host or the
remote Host for a remote workspace). It owns every batch record and is the only writer:

`<data root>/task-fan-out/v1/<batchId>.json`

```text
batchId, workspacePath, workspaceIdentity, prompt, baseRef?, mode, attachments[],
entries[]: { entryId, providerId, modelId, options?, status, taskId?, worktreePath?, branch?, error? }
```

For each entry, in request order:

1. If the batch already records this `entryId` with status `created`, reuse it and do nothing.
2. If the project's Host reports a Git repository, create one managed worktree with
   `createWorktree` (`createdBy: "user"`, `taskId: "fan-<batch-sha256-24>-<entry-sha1-8>"`, the user's base branch
   when given, the repository's `.worktreeinclude` files copied like an ordinary worktree task) and
   use the worktree path as the task's workspace. Its
   identity is the normal `workspaceIdentity?.trim() || workspacePath` of the worktree. A retry
   reuses the recorded worktree path instead of creating another.
3. Create an ordinary task with `createTask`: the entry's model selection, the mode, and immediate
   persistence under a durable creation admission receipt. A retry reuses the recorded
   task id.
4. Send the frozen prompt and attachments with a stable trace and message id
   (`fanout:<batchId>:<entryId>`), so a retry after an ambiguous acknowledgement is admitted once.
5. Persist the updated entry. A failure records its reason and does not stop the remaining entries.

A Git project therefore gets one managed worktree per selected model; a folder that is not a Git
repository gets one ordinary task per model in that folder under the same workspace identity.
Remote workspaces are handled by their own Host: the remote identity and session ids are preserved
and never merged with a local path that happens to match.

The service never removes a worktree, task or branch on failure: worktrees follow
`specs/worktrees.md` (nothing is removed without an explicit user action), and the created tasks are
the user's.

## Partial failure and retry

- Batch status is `started` (every entry created), `partial` (some created) or `failed` (none).
- A retry sends the same `batchId` and entries. Created entries are returned from the record, so no
  second worktree, task or prompt is created for them; only failed entries are attempted again.
- The dialog lists each model's state and a **Retry failed** action. The composer draft and its
  attachments stay until every entry has been created; then the text is cleared unless the user
  edited it while the dialog was open. Dismissing a partial batch leaves the draft and the Host
  record in place, so a later retry starts the same batch again.
- Unavailable models are reported before any work begins and never become a fabricated task.

## Boundaries

- No network call, account, entitlement or shared server is added. The Host uses existing task
  creation, attachment references and managed-worktree admission.
- Compare, Rooms, councils, attempts and their state are untouched.
- The created tasks keep their own sessions, approvals, leases, CommandInbox admissions and
  workspace identity. The parent composer never adopts their state.

## Verification

- `packages/shared/test/taskFanOutValidation.row3141.test.ts`
- `packages/services/test/taskFanOutService.row3141.test.ts`
- `packages/ui/test/taskFanOutSelection.row3141.test.ts`
- `packages/ui/test/taskFanOutPicker.row3141.test.tsx`

Real-runtime acceptance (run by the parent, not this workstream):
launch the Apple Silicon macOS desktop app (`pnpm dev` or packaged `.app`), then
shift-click three models in a new task, choose a base branch, confirm, and check three tasks, three
managed worktrees and the kept composer.

## Completion corrections (2026-11-06)

The Host freezes and durably stores the validated request before effects. A reused batch id must
match that request exactly, including entries, prompt, attachments, mode and starting branch;
conflicting concurrent or later requests are rejected. Record write failures stop admission and
are surfaced, rather than reported as success. Worktree and task acknowledgements are checkpointed
before prompt admission. Corrupt records fail closed and are retained for inspection.

The dialog retains the same snapshot and batch id after dismissal of a partial or uncertain batch.
Send reopens that batch for explicit retry; it does not create another batch from the retained draft.
The starting branch freezes at the first attempt. Switching draft/workspace invalidates draft cleanup
so a late completion cannot clear a different draft. Remote session routing is frozen with the snapshot
and resolves through the existing workspace-service hook; disconnected remotes never use the local Host.
Prompt whitespace is preserved. No settings migration or existing-task model switching changes.

An interrupted worktree/task creation without an acknowledged id is uncertain: retries fail closed
for that entry rather than creating a possible duplicate. Exact owner-receipt recovery is described below; missing proof remains uncertain. Prompt admission retries retain the same message/trace id through the existing inbox.

The frozen request also carries the selected agent profile, permission-profile request (including
its existing explicit widening confirmation), and per-turn withheld tools. The ordinary task facade
forwards the permission profile through its existing session-create protocol; it is never removed
by compatibility fallback. Each created task still resolves and enforces that profile in the runtime.
Withheld tools travel as the existing prompt denylist. No permission decision is fabricated.

Before starting the frozen batch, the composer adopts its staged attachment references using the
existing attachment-transfer service. This retains references if only some prompts are admitted
or the acknowledgement is lost. Cancel before starting leaves the ordinary draft unchanged.

## Durable creation recovery (2026-11-06)

The batch owner checkpoints a versioned operation id for each entry before creation. The ordinary
task facade owns a separate creation admission record, exclusive-created before calling the runtime:
operation id, exact normalized create arguments, random immutable session trace, planned/accepted
phase and accepted task id. Reusing an operation with different arguments is refused. Fan-out uses
ordinary immediate session persistence so a persisted session can be found after a lost create reply.
On restart the facade queries the actual runtime store by that exact trace and workspace identity,
then verifies the returned snapshot's trace, workspace, mode and model before rebuilding its task
index. An absent, conflicting, ambiguous or incomplete proof stays uncertain; it never causes another
create. Accepted records are saved before returning the task id. No task identity is inferred from
its title, model or filesystem path. Permission and agent profiles stay in the exact stored request
and pass through ordinary runtime profile establishment; no compatibility fallback removes them.

Managed-worktree creation stores the operation's exact frozen request in its existing metadata before
Git effects. Its owner reconciles only the exact allocation id, operation request, parent identity,
repository and verified Git checkout/branch. It does not recreate or remove an uncertain checkout or
rerun setup scripts. An incomplete checkout/setup remains explicitly uncertain. Historical pending
records without an operation receipt remain held. Prompt replay keeps ordinary CommandInbox admission
and the same message id, including after the task facade and batch owner restart.

The frozen remote session id is included in the batch and creation admission request; a different
remote attachment cannot reuse it. Worktree identity remains its own path on the owning Host.

Selection has no arbitrary model-count limit. The serialized UTF-8 request object is limited to 4 MiB before any effect; the existing prompt and attachment bounds remain in force; entries are created sequentially and recovery remains per entry.

Runtime qualification of an empty creation is explicit. The historical `immediate` presentation
flag alone does not write a session row. A runtime-validated creation operation (id + SHA-256 of the
Host's exact frozen create request) therefore invokes the existing runtime's
`ensureSessionPersistedForExternalActivity` after model/profile establishment, then saves an accepted
creation entry in the actual session store before returning. Exact recovery requires both the immutable
trace and that accepted operation entry. A row persisted before the accepted entry is incomplete proof
and remains uncertain. The optional creation operation is never dropped for protocol compatibility.
No schema migration is needed: this uses existing session entries; old runtimes reject the new field.
Rollback retains existing tasks and entries and leaves unacknowledged operations held.
The operation also carries the exact expected model/mode/reasoning/profile configuration. The create
schema compares it to the actual incoming creation arguments before any effects, and recovery matches
the complete stored operation, so a dropped permission or agent profile cannot qualify as acceptance.

## Cold owner recovery and reconnect correction

Exact accepted creation lookup resumes that same stored session through the existing runtime resume owner before reading its snapshot. A cold CLI has no active session record; readSession alone cannot restore it. Recovery forwards the frozen workspace, remote session and creation tool allowlist, preserves stored profiles and never creates a replacement session. Failure to resume remains uncertain.

The dialog resets its frozen request and result only when its draft snapshot changes. Connection readiness and branch discovery refresh separately. Reconnect cannot change an attempted base, erase partial results, release an in-flight guard or submit different bytes under the same batch ID. Discovery may update available branches but cannot overwrite an admitted request.

Creation-specific cold activation checks the accepted operation's expected permission profile and
non-default agent profile against the restored owner snapshots before creating the app. A missing
or different required snapshot leaves recovery uncertain; it cannot silently activate without the
chosen restrictions. Ordinary legacy sessions without a creation receipt keep their prior resume
semantics. Custom profiles keep their frozen snapshot policy and instructions rather than resolving
current registry defaults during recovery.

A scheduled reservation and a fan-out creation operation are distinct creation owners. A single
session-create request carrying both is invalid and must be rejected by runtime validation before effects.
