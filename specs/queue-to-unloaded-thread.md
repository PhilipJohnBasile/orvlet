# Queue a message to an unloaded thread (row 2418)

A saved task can be unloaded: the resident pool releases an idle task's runtime to save memory, and
a restarted agent starts with no task loaded. A message sent to such a task is no longer refused.

## Behaviour

- A `sendText` command whose `sessionId` names a saved task that is not loaded first resumes that
  task, on the same single-flight path a subscription uses (`ensureColdReadyPublisher`), and then goes
  through the unchanged CommandInbox admission. Admission order, owner fencing and run admission are
  not touched; a second message sent while the resume runs waits for the same resume and is admitted
  after the first.
- The message is admitted as it would be for a loaded task: it starts a turn when the task is idle
  and is queued when a turn runs. The task keeps what it had: the mode of its last turn, its model
  and its saved history.
- A task that is not saved, or whose resume fails, is answered `proto.sessionNotFound` as before; the
  failure is logged as `v4.command.resumeSavedThread`.
- Only `sendText` resumes a task. Other commands (stop, edit, retry, ...) still need a loaded task.

## Permissions and network approvals

Approvals the user gave for this task only (Always allow in this session for a tool, an MCP tool, a
network host, a browser site) are kept in this process's memory when the task is closed
(`rememberSessionGrants`) and given back when the same task is resumed in the same process
(`takeSessionGrants`, `PermissionService.importSessionGrants`). They are never written to disk, as
`specs/approval-controls.md` requires: a restart, a new task or another process asks again. Approvals
that end by themselves (timed grants) and approvals bound to one turn are not carried. The store holds
at most 64 tasks and drops the oldest.

## Verification

- `apps/orvlet-cli/packages/core/test/session-grant-carry-row2418.test.ts`: export/import of session
  rules and browser sites, the take-once store, and the 64-task bound.
- `apps/orvlet-cli/packages/bootstrap/test/v4-session-grant-unload-row2418.test.ts`: the real agent over stdio with a real stdio MCP server: "Always allow in this session" for an MCP tool, then the task is unloaded on demand through the terminal-handoff grant (the same resident-pool deactivation idle recycling uses) and handed back; a message to the unloaded task resumes it and the tool runs again with no second approval. A control with Allow once asks again after the unload.
- `apps/orvlet-cli/packages/bootstrap/test/v4-queue-unloaded-thread-row2418.test.ts`: the real agent
  over stdio: a message sent to a saved task a fresh agent has not loaded resumes it, runs a turn on the
  fake model with the earlier history, and an unknown task is still refused.
