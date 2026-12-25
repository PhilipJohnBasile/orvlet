# Agent-owned schedules on a self-hosted runner

This focused design note extends the runner routine behavior documented in
[`remote-scheduled-routines.md`](remote-scheduled-routines.md).

## Goal

An agent running through standalone `orvlet serve` can create, inspect, update and remove recurring
work on the machine that owns the runner. The runner remains the scheduler and data owner. The
desktop app is not required to remain open, and Orvlet does not host the work.

## Ownership and boundaries

- `~/.orvlet/routines/routines.json`, read and written through the existing routine store and its
  state lock, is the single source of truth for both CLI-managed and agent-managed routines.
- An ACP session gets an `AutomationPort` backed by the runner routine store and scoped to that
  session's working directory. Listing, updating or deleting a routine cannot reach another
  workspace merely because it runs on the same runner.
- The existing `CronCreate`, `CronList`, `CronUpdate` and `CronDelete` contracts remain the tool
  surface. Their existing runtime permission rules still apply: creation, updates and deletion
  require user approval; listing is read-only. A scheduled automation turn cannot create or mutate
  another schedule.
- At each due time the runner scheduler launches the existing `orvlet exec` child in the stored
  workspace, with the stored mode and optional model selection. Auto mode is saved as build; full
  access is refused. Provider configuration stays on the runner and is never copied from the desktop.
- Routine writes use the store's lock and atomic file replacement. The next `routines tick` sees a
  committed schedule; concurrent ticks and mutations retain the existing lock/admission order.
- A scheduled occurrence is identified by its existing `lastScheduledFor` value. Catch-up and
  overlap behavior remain those of `orvlet routines tick`; a process restart does not replay every
  missed occurrence or start overlapping runs. A `CronUpdate` that changes the cron expression sets
  `lastScheduledFor` to the change time, so an occurrence of the new expression that is already past
  is not run as a catch-up (`remote-scheduled-routines.md`, "Pause and resume").

## Supported schedule input

This integration accepts recurring five-field cron schedules already supported by
`orvlet routines`. It rejects relative one-shot delays, finite run limits and custom interval
carriers with a clear tool error until the runner scheduler supports those schedule types. It must
never turn an unsupported interval into the cron expression's approximate display cadence.

## Failure behavior and migration

- Invalid cron syntax, unsupported schedule shapes, a corrupt routine file, a lock timeout or a
  mutation aimed at a routine outside the current workspace returns an error and leaves existing
  routine data intact.
- The optional selected-model field is backward-compatible in routine file version 1. Existing
  routines without it continue using the runner's configured default model.
- Scheduled runs continue to use the existing permission mode choices (`plan`, `build`, `edit`),
  timeout cap, process cleanup, run history and private file permissions.

## Verification

- The focused adapter test covers workspace scoping, approval metadata, create/list/update/delete,
  unsupported schedule rejection, concurrent retries, process-restart retry, and old records
  without a model selection.
- The self-hosted `orvlet serve` acceptance test proves that an unsigned approval answer cannot
  create a routine, a signed approved `CronCreate` reaches the runner-owned store, and a scheduler
  tick starts the real CLI run. It also checks that configured serve routine turns do not receive
  the Cron tool surface.
- Existing `tests/runner-routines.test.ts` and `tests/headless-server-socket.test.ts` continue to
  cover the runner scheduler and server routine caller paths.
