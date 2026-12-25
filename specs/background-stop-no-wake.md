# Stopping a background task does not wake the agent

Ledger row 2192 (ThinkRail gap audit, clean-room from the behaviour in `packages/pi-delegation/SPEC.md`).

When the user stops a background subagent or command, the completion message is recorded and shown in the
chat, but it does not start a new agent turn for the parent. A completion that is not a user stop (the task
finished, failed, or the model stopped it with `TaskStop`) behaves as before: it wakes the parent.

## Behaviour

- `stopBackgroundTask(taskId, { initiator: "user" })` (the Background tasks pane, Session info and the
  `cancelBackgroundTask` call) records `stopInitiator: "user"` on the task in the runtime task registry before the
  stop is carried out. The model's `TaskStop` records no initiator, so it keeps waking the parent.
- `enqueueBackgroundTaskNotification` marks the notification command `wake: false` when its task has
  `stopInitiator === "user"`.
- The task-notification batch runner persists the notice (so it is shown and the next turn knows the task was
  stopped) but starts no turn when every command of the batch has `wake: false`. A batch that also holds a
  command that wakes still runs one turn.
- Tool permissions, owner/lease routing, stale-branch drops and the runtime command queue admission order are
  unchanged.

## Verification

Executed: see `docs/parity-workstreams/receipts/thinkrail-20261026/row2192/README.md`.
Not run: a real model that reacts differently to a stopped task.
