# Automatic session reconnect (row 2555)

When the connection to the agent host drops in the middle of a conversation, the open session
reconnects by itself for up to a minute. Prompts that were queued before the drop stay in the
runtime's persisted queue and run in order once the session is back. If the minute passes without a
connection the pane says so plainly, keeps the task link and the queue, and offers **Reconnect**.

## Behaviour

- **What starts it.** The conversation subscription enters its error state. A confirmed missing task
  (`sessionNotFound`, `taskNotFound`, `not_found`) is not retried: the existing route-restore rule
  moves the window back to the workspace instead. Every other failure — disconnect, timeout, socket
  reset, an unspecified error — is retried.
- **Schedule.** The pane retries after 1 s, 1 s, 2 s, 3 s, 5 s, 8 s, 10 s and then every 15 s. No
  retry starts after 60 seconds from the first failure, and the last one waits at most the time left,
  so the window is never extended. The delays and the budget are constants in
  `packages/ui/src/v4/autoReconnect.ts`.
- **What the user sees.** While waiting, the error panel shows
  "Reconnecting automatically (N s left). Queued messages are kept and are sent when the connection
  returns." Once the budget is gone it shows
  "Could not reconnect within a minute. Queued messages are kept; Reconnect tries again." The
  existing **Reconnect** button remains available the whole time and starts a fresh window.
- **What reconnects.** The retry is the same `store.retry()` the Reconnect button calls, so the
  owner/lease routing, stale-run defenses and subscription identity are unchanged. A successful
  retry clears the window; a failed one leaves the next retry queued. One window spans the whole
  subscription-down episode: the `connecting` phases a retry passes through (the store keeps
  `lastError` until a subscribe succeeds) do not restart the minute, and once the window is
  exhausted the panel stays up with the stopped message even while the last retry is still in
  flight. Pressing **Reconnect** starts a fresh window; because it is an explicit user ask, it also
  clears a crash-loop stop for the workspace first (`retryAgentRuntimeStart`,
  `specs/process-lifecycle.md`), so one press recovers a runtime the supervisor had stopped
  restarting. The automatic retries never clear that stop.
- **Queue.** The queue itself belongs to the session runtime and is persisted (`session_input`), not
  to this pane. The pane does not re-send, duplicate or drop queued prompts; after the subscription
  returns, the runtime's normal drain sends them in order. If only the transport dropped, the live
  queue continues. If the runtime process restarted, its resume sweep restores every admitted,
  never-promoted queue input whose text, attachment references and intent are fully in the durable
  record (a prompt, with or without attachment references, a queued `/goal` or a queued `/compact`;
  `restorableQueuedInput` in `@orvlet/core`): the record stays admitted, the input is queued again
  under its original queue-item id and kind, in queue order, and any dispatch reservation left by
  the dead process is reset to `queued`. A prompt whose source command already reached the
  transcript is never restored, so nothing is sent twice. A queued `/compact` proves execution
  with its exact `sourceCommandId` in the `context_compaction` timeline part. A generic accepted command fact is admission evidence and does not prove
  compact execution. The exact execution timeline, not the transcript anchor alone, decides restoration: a compact that never started has no such part and is restored, while
  one that has started is never restored or repeated, even when the process died before it
  finished. The durable input becomes `promoted` against the compact's timeline message (the
  existing terminal status for a consumed input), so a completed compact is not reported as a
  discarded or cancelled failure. The runtime resume sweep and the protocol cold-load
  command-fact exclusion apply the same rule. Guide/steer inputs and queue entries the
  record cannot reproduce exactly keep the existing restart rule (discarded, with the visible
  "confirm before resending" fact). An accepted `startNow` message whose turn never started
  is not a queue input: it is retried once through `CommandInbox` admission
  (`specs/interrupted-turns.md`, "Accepted runs that never started"), before this drain check. After a cold resume hydrates the subscription, the bridge
  re-evaluates the normal auto-drain gate once, so a restored queue drains through the same
  `sendQueuedNow` admission path as a live one; a held queue (`autoDrain` off) stays held. Draining
  the head starts a new turn, which clears a pending interrupted-turn state exactly as sending a
  new message does (`specs/interrupted-turns.md`).
- **Reconnect versus application restart (row 3134).** Automatic drain after a runtime restart
  belongs only to a reconnect inside a running application. The boundary is one application run:
  Main creates a run id once per launch, gives it to every Local Host it forks, and the Host gives
  it to each agent it spawns (`ORVLET_APPLICATION_RUN_ID`, a UUID, validated by
  `parseApplicationRunId`; invalid means absent). The runtime stamps each admitted input's durable
  record with the run that admitted it. The check is therefore per input, not per activation call,
  so every activation path (subscribe, history query, attachment upload, `session/resume`) gives the
  same answer. The sweep holds the restored queue, before any item can start, when any restored
  input was admitted by another run, has no stamp, or the agent has no valid run id; when every
  restored input carries the current run id, the reconnect rule above applies. A Local Host that
  restarts, or a window opened again, inside the same application run is a reconnect. An absent run
  id fails closed: the queue is held and the user presses Resume. New SSH, Docker and devcontainer server
  launches forward only a validated application run id through the existing remote environment allowlist;
  their agents inherit it through the same spawn path as local agents. Rejoining a persistent remote keeper
  retains that live server's owner and environment, as specified in `ssh-remote-workspaces.md`; a rejoin does
  not restart its active runtime or synthesize queue recovery.
- **Durable hold (row 3134).** The hold itself survives a process restart. The runtime is its only
  owner: `setQueueAutoDrain` and the Stop and failure mirrors write the session entry
  `runtime/queue_hold` (`{ held, reason }`, reason `stopped`, `error` or `manual`). The sweep reads it
  before anything is queued again, turns the runtime gate off and publishes
  `QueueAutoDrainChanged` with the saved reason, so the projected `pauseReason` matches the one the
  user saw. A hold created by an application restart with no earlier Stop uses `manual`, the general
  paused text, and is written the same way, so a later reconnect keeps it. Resume clears it. A saved
  hold with nothing to restore is stale and is cleared. An unreadable hold entry counts as held.
- **Queue order (row 3134).** A reorder also writes the full order to the session entry
  `runtime/queue_order`. The sweep restores the listed inputs in that order, then the rest by
  `admittedSequence`, the same rule the live projection applies to `TurnSteerReordered`. A later
  admission cannot overtake it: `intent.queuePosition` is not used as the sort key, because after a
  partial drain a newer input can carry a lower position than an older one.
- **Attachments and typed entries.** The durable record holds attachment references, not file
  content. They resolve at promotion through the same `mapAttachmentRefsToTurnAttachments` path a
  live queue uses, so a reference that became unreadable behaves exactly as it would in a live
  queue. A record whose attachment list disagrees with its intent, or whose `kind` disagrees with
  its intent's kind, is not reproducible and stays discarded. A queued input's tool disallowlist is
  stored and restored with it, so a restart never widens what that input may use; a malformed list
  is not restored.
- **No hidden retry.** The status is visible text in the pane (not only a console log), and no retry
  runs after the minute. This is a user-facing reconnect, not background network retry.

## Verification

- `packages/ui/test/autoReconnect.row2555.test.ts`: schedule, the minute bound, the retryable /
  missing-task split and both messages.
- `tests/fixtures/session-auto-reconnect-real-app.row2555.mjs`: a real Electron window with a
  scripted local model queues a follow-up behind a running turn, the agent process is killed, the
  pane shows the automatic reconnect status, the session comes back without pressing Reconnect, and
  the queued prompt runs; a second drop held past the minute shows the exhausted message, and one
  Reconnect press runs both queued prompts in order.
- `apps/orvlet-cli/packages/bootstrap/test/v4-queue-restore-restart.row2555.test.ts`: two agent
  processes on one home; prompts queued behind a running turn are restored after the restart and
  drain in order with no further command, and no `session_input` row is discarded.
- `apps/orvlet-cli/packages/core/test/held-input-restore.row1443.test.ts`: which admitted inputs a
  resumed runtime restores (held and ordinary queue prompts) and which stay discarded.
- `apps/orvlet-cli/packages/core/test/held-queue-recovery.row3134.test.ts`: attachment and typed
  records, the hold decision and the restored order, including an admission after a partial drain.
- `apps/orvlet-cli/packages/bootstrap/test/v4-held-queue-restart.row3134.test.ts`: two agent
  processes on one home. A Stop-held queue stays held across a new application run and across a
  reconnect; with no Stop, a new run holds and the same run drains; reordered ids and order survive;
  attachment, `/goal` and a never-started `/compact` entry return held and run once after Resume.
  A queued compact that completed before the restart, and one that had written durable start
  evidence before the process died, are not restored and make no further compact or model request;
  the durable input is `promoted`, not discarded or cancelled. `packages/core/test/queuedCompactReplay.row3134.test.ts`
  covers the exact-id and status classification shared by both restore paths.

## Verification status (2026-11-04)

The real Electron fixture passes end to end (8/8 checks,
`docs/parity-workstreams/receipts/row2555-20261104-l2/report.json`): a running turn, a follow-up
queued through the Queue menu, the agent process killed mid-chat, the queued prompt running after
the automatic reconnect with no Reconnect click; then a second drop held past the minute shows the
countdown and the exhausted message, and after unblocking, one Reconnect press runs both queued
prompts in order. The earlier failure had two product causes, both fixed with this row: the resumed
runtime discarded admitted queue prompts (`discarded`/`session_resumed`) instead of restoring them,
and after the supervisor's crash-loop stop an explicit Reconnect resubscribed without ever starting
the runtime again. `apps/orvlet-cli/packages/bootstrap/test/v4-queue-restore-restart.row2555.test.ts`
covers restore-and-drain across two agent processes without Electron, and
`apps/orvlet-cli/packages/core/test/held-input-restore.row1443.test.ts` covers which admitted inputs
are restorable.
