# Lead and worker chat orchestration

## Status and scope

Implemented through the app-control tools. A lead task can create and coordinate ordinary, persistent
Orvlet tasks as workers. Each worker is a separate conversation with its own transcript, selected
model, Ask before changes mode and approvals. Workers are regular nested tasks, not subagents, Agent
team workers, workflow actors or a simulated orchestration plan.

This capability covers worker creation, model choice, assignment, status/result reads, follow-up
messages, stop requests and the user-confirmed review workflow for each worker. It does not execute merges or
pushes, switch branches, answer a worker's approvals, change a worker's permission mode, or grant the
lead new workspace or tool permissions.

## Authority and ownership

- The worker task's Local Host owns its task record, runtime, CommandInbox, permissions and transcript.
  The lead can address only direct child tasks in the same canonical workspace, where the key is
  `workspaceIdentity?.trim() || workspacePath`. A filesystem path alone never matches a remote
  workspace identity.
- `IOrvletTaskService.createTask({ parentTaskId })` persists the parent relationship in the task
  index. The worker's first user message is its durable assignment. Existing nested-task projections
  show normal worker chats beneath the lead in the project's task list and sidebar.
- The lead reads only a worker's task summary and most recent assistant text. The read is bounded;
  it excludes reasoning, tool arguments, tool results and file contents. Returned worker text is
  explicitly untrusted content. It cannot authorize another worker, change permissions or request
  privileged actions on the lead's behalf.
- A follow-up is admitted through the existing task service/runtime input path for that worker. A
  stop is sent through that worker's task owner. An acknowledgement means the runtime accepted the
  command, not that the worker has reached a terminal state.
- There is one source of relationship truth: `parentTaskId` in the Host-owned task index. There is
  no second accepted worker queue or simulated status ledger. On restart, the Host reads the saved
  task relationship and transcript; it does not revive an expired in-memory orchestration run.
- Review-gate state is persisted in the same worker task-index metadata as `parentTaskId` for every
  `app_start_worker` task. `TaskIndexRepo` owns serialized reads and writes; tool and UI results are
  projections. Ordinary tasks created through other task tools do not get this worker workflow.
- The start request id, assignment fingerprint and first-message CommandInbox id are persisted with
  the worker before dispatch. Retrying the same request recovers the same worker and command id;
  reusing that id for a changed assignment is refused.

## Model and reasoning choices

`app_list_worker_models` reads the model options currently available to the lead task from its Host.
It reports configured provider/model pairs and the reasoning levels that the current model options
advertise. Missing `reasoningLevels` means the Host cannot determine that model's reasoning choices;
an empty list means the model is known to expose none. The lead selects one of these pairs for each
worker. An omitted reasoning level leaves the selected model's configured default in effect.

The Host validates the provider/model pair and any explicit reasoning level against those options
immediately before creation. An unavailable pair, a level not advertised for that model, or an
explicit level when the Host does not know that model's level list is refused before a worker task is
created. The runtime remains authoritative and may reject a selection that became unavailable during
creation. If first-message admission is interrupted, the worker record and receipt remain available
for a safe retry with the same request id.

## Worker controls

| Tool | Behavior | Approval |
| --- | --- | --- |
| `app_list_worker_models` | Read the configured model and reasoning choices available to the lead task. | Read-only; never asks. |
| `app_list_workers` | List direct child tasks and their current indexed status. | Read-only; never asks. |
| `app_start_worker` | Create a regular child task with an explicitly selected model, initialize its review gates, then send the assignment as its first message. | Always asks, including Full access and Plan mode; no remembered allow. |
| `app_read_worker` | Read the child's bounded latest assistant text and task status. | Read-only; never asks. |
| `app_message_worker` | Send a bounded follow-up to one direct child task. | Uses the existing `AppControl` tasks permission group. |
| `app_stop_worker` | Request stop of one direct child task's current run. | Uses the existing `AppControl` tasks permission group. |
| `app_record_worker_gate` | Record the user-reviewed result for the next review/fix/tests/ledger/merge-to-main gate, with a short evidence reference. | Always asks; no remembered allow or approval-reviewer shortcut. |
| `app_complete_worker` | Mark a terminal worker task complete after its gates are resolved. | Always asks; refused until the gate sequence is resolved. |
| `app_archive_worker` | Archive a direct worker as a separate manual task action. | Always asks; never runs automatically when a gate or completion is recorded. |

Every worker starts in Ask before changes regardless of the lead's mode, approvals, saved rules or
model. The worker uses its own configured tool policy and obtains its own approvals. The lead cannot
approve those prompts. The app-control task group only governs the lead's ability to issue task
commands; it never changes the child task's policy.

The number of unarchived direct children is limited to eight per lead task. Start-worker prompts are
limited to 20,000 characters, follow-up messages to 8,000 characters, each worker result to 8,000
characters, and worker-list results to 100 entries. Archived workers remain readable in normal task
history but cannot receive messages or stop commands.

## User-confirmed review gates

Every `app_start_worker` task begins with ordered gates in its normal task-index metadata:
`review`, `fix`, `tests`, `ledger`, and `merge_to_main`.
`app_list_workers` and `app_read_worker` expose each gate's state and whether completion is allowed.
Archive remains a separate manual task action and is not locked by gate progress or triggered
automatically when the workflow or task completes.

The parent records exactly the next unresolved gate through `app_record_worker_gate`, with a result
and bounded evidence reference. Review may be `passed` or `changes_requested`; fix may be `passed`
or `not_required`, and `not_required` is valid only after review passed. Tests, ledger and
merge-to-main must be recorded as `passed`; none can be skipped. A later gate cannot be recorded while an
earlier gate is unresolved. Every transition always asks the user and displays the worker, gate,
result and evidence. The user is the verifier: worker text alone never advances a gate, and an
approved record means the user confirmed the presented evidence rather than Orvlet independently
proving the claim. The merge-to-main gate records an already completed, explicitly user-approved
merge/push; this app-control feature does not execute Git merges or network pushes. The Host passes
the protocol request id to the task-index writer; replaying the same request with the same payload
returns the existing record, while a reused id with different data is refused.

Completion requires a terminal worker task and every gate resolved as `passed` or `not_required`.
The task service uses a worker-specific completion operation. `TaskIndexRepo` serializes it with
other writes for that canonical workspace and task, then begins an immediate SQLite transaction.
Inside that transaction it re-reads the current record and requires the same direct parent and
workspace identity, a present unarchived task, the current terminal status, and every workflow gate.
Only then may it persist the completed flag and clear unread state. Retrying an already completed
worker repeats all guards before returning success. A resumed, reparented, archived, deleted, or
otherwise changed worker is refused without a completion write or success event. Publication follows
successful persistence; no Host snapshot or optimistic overlay can authorize completion.

The ordinary user-owned `setTaskCompleted` action keeps its existing manual semantics, including
marking a running ordinary task complete. This worker operation adds no database migration, alternate
state owner, or inferred workflow gates.
Archiving is always an explicit task action, independent of the recorded gate state and completed
flag. `app_update_task` remains an existing manual archive route; it does not record or bypass a
workflow gate. Gate mutations, completion and `app_archive_worker` each use fresh always-ask
approval with no remembered allow. Direct user task-list actions remain user-owned.

The internal worker Host routes model and assignment operations separately from workflow handlers.
Both call the same task service; workflow handlers keep no mutable state and the task-index writer
remains the sole owner of gate and completion persistence.

## Project overview (ledger row 1837)

A lead task that runs worker threads (direct children started with `app_start_worker`, recorded by
`parentTaskId` plus the worker's start receipt or review workflow) shows an **Overview** above its
composer (`packages/ui/src/project-overview/`). It lists, oldest first within each group, the threads
that need the user:

- **Waiting on approval**: a worker with a pending permission request ("Wants to use Bash").
- **Blocked**: a worker waiting for the user's answer, stopped with an error (its last error line), or
  whose review gate asked for changes that no fix gate has answered.
- **PR to review**: a worker whose watched pull request (`specs/pull-request-watch.md`) is open and
  waiting for a person: review pending, approved or ready to merge ("PR #12 · Review pending"). A PR that
  is failing CI, in conflict or has changes requested is the agent's turn, and a merged or closed PR is
  not listed.

Each row has **Open**, which opens that thread. The header says how many threads need the user, or
"N threads, none need you"; with no worker threads nothing is shown. Archived workers, tasks of other
parents and tasks of another project (identity first, never the path alone) are not counted. A worker
needing approval is listed once, under approval only.

**The project's notifications replace the per-thread ones.** A notification about a worker thread
(finished, failed, approval needed, question, or an exhausted pull request watch) is not shown as such:
`coalesceWorkerNotification` turns it into one notification about the lead, "<lead title>: N threads need
you", whose body counts the reasons ("2 waiting on approval, 1 blocked"). It keeps the thread's status (an
approval stays an approval request) and has the project's own request id, so the same set of needs is
recorded once in the notification center, and clicking it opens the lead where the Overview is. A task
that is not a worker keeps its own notification.

Tests: `packages/ui/test/projectOverview.test.tsx` (grouping and ordering, workspace identity, finished
PRs, the replaced notification, the panel in jsdom).

## Failure and stale-state behavior

- A target is re-read from the Host's task index before every read, follow-up or stop. The Host
  refuses a missing, archived, non-child or cross-workspace target.
- A first-message failure keeps the deferred worker and its stable assignment receipt for retry;
  success is returned only after the worker runtime accepts the first message.
- A follow-up reports admission only. It does not claim the worker completed the message.
- A stop reports the owner's acknowledgement only. The caller reads status again to learn whether
  the task stopped.
- A stopped turn is persisted in the task index as status `stopped` (a terminal status like
  `completed` and `error`; written when the session's phase ends `completedInterrupted` or the
  turn's result is `cancelled`). Worker lists report `stopped`, also after a relaunch, instead of
  `completed` (found by the 2026-10-06 desktop run). Completion of a stopped worker follows the same
  gate rules as a completed one.
- The child relationship is preserved when runtime snapshots refresh task metadata. A stale or
  mismatched workspace identity cannot broaden the lead's target set.

## Acceptance evidence

Focused tests cover configured model and reasoning validation; the direct-child and workspace
identity boundary; task creation in Ask before changes with a durable parent; restart-safe assignment
replay; bounded, untrusted assistant text; follow-up admission through the task service; and stop
routing to the child's owner. Service persistence tests cover the parent, model, reasoning, start
receipt and gate records surviving task-index reopen. Workflow tests cover ordered user-confirmed gate
persistence, completion requirements, and manual archive independent of gate state.

Electron acceptance (`tests/fixtures/lead-worker-orchestration-real-app.row1433.mjs`, opt-in,
disposable home, mock keychain, scripted lead on 127.0.0.1, Full prompt profile; runs 2026-10-06):
two `app_start_worker` calls each showed a fresh approval (provider/model, reasoning, stages, full
first message; Allow once and Deny only). Both workers appeared nested under the lead. Worker A's
requests went to `worker-fast` with `reasoning_effort: low`, worker B's to `worker-deep` with `high`.
Worker A asked for its own Write approval in its own task. The lead read A's result, followed up with
A on A's model and reasoning, and stopped B (acknowledged). After quit and relaunch the workers were
still nested, the lead listed and read them, and a follow-up reached A on `worker-fast`/`low`. With
`ROW1433_ENGINE_MODEL=mlx-community/Qwen3-8B-4bit` a third worker ran that real model on the Orvlet
Engine provider (reasoning disabled) and the lead read its answer as untrusted content. Not covered:
cloud providers, and replay of an interrupted first assignment (unit-tested only).

Rerun 2026-10-10 on current source (`receipts/missing-easiest-first-20261009/row1433/`): 12/12
checks with scripted models and 13/13 with a real `mlx-community/Qwen3-0.6B-4bit` worker on the
Orvlet Engine. The fixture adds a no-escalation leg: with the lead switched to Full access through
the composer mode menu, `app_start_worker` still asked (Allow once / Deny only), worker D started in
Ask before changes and asked for its own Write approval in its own task, and none of the lead's
worker tools answers a worker approval or changes a worker's mode. The fixture now waits for the
approval panel's brief key pause before answering, and ignores an answered panel that is still
visible.
