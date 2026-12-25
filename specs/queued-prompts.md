# Queued prompts: recall and editing

Prompts the user sends while a turn runs wait in the conversation's queue. The queue is owned by
the CLI runtime (`record.app` queue, projected as `snapshot.queue`); the desktop only renders it
and sends commands. This spec covers what the user can do with queued and earlier prompts in the
desktop composer.

## Prompt history (up/down recall)

- In an empty composer, Up recalls the previous prompt of this task and Down steps forward, back
  to an empty input past the newest entry. Text the user typed is never replaced; the arrows move
  the cursor instead (`PromptHistoryPlugin` in `LexicalChatInput.tsx`, history list
  `lib/promptHistory.ts`, persisted per task by `lib/promptHistoryStorage.ts`).

## Editing a queued prompt

- The queue panel (`v4/ConversationQueuePanel.tsx`) offers **Edit** on every queued prompt except a
  queued `/compact`, which is maintenance, not text.
- Edit reserves the original queued item in the runtime and opens an isolated, in-memory text
  draft. The normal unsent composer and its attachments stay mounted. A queued goal retains its
  command kind. The original item stays in place until the owner saves an edit. Cancel, navigation,
  reload and expiry do not copy the edit over the normal draft or delete the original item.
- The existing cancel action still returns a removed item to an empty, idle composer only after
  an accepted delete or a duplicate acknowledgement of that delete. A missing item restores nothing.
- An earlier turn uses its own isolated edit scope. It keeps the existing attachment, rewind,
  conflict and copy controls. No edit scope is persisted as a normal draft.
- `lockQueueItemEdit` competes with promotion through the existing runtime reservation for the
  exact queued item. Project its editor and lease identifiers plus the server deadline. No
  reservation applies to maintenance or an already-promoting item. A locked head waits and
  keeps its FIFO position. Other commands cannot delete, edit, move or promote it.
- `releaseQueueItemEdit` and an edit commit require the matching client, editor, lease and
  private nonce. Tabs may share a profile client ID. Never project the nonce or put it in the
  reservation event. Only the owning tab stores it in session storage for reload recovery. Use a fresh
  lease for each acquisition, including reacquisition by the same tab. A late release or save
  must never affect another lease. Projected queue updates preserve the active reservation
  through an in-place text edit. Preserve source command, position, attachments, model, mode,
  approval policy and delivery. A missed edit is a no-op, never an accepted save.
- A two-minute runtime lease bounds a lost editor. Expiry wakes normal queue handling and
  leaves a held queue held. An expired or replaced editor cannot save. Keep its text available
  to copy until dismissed. A lock release does not modify the text. No persisted edit lock
  can freeze the queue after a runtime restart.

## Held queue and Resume (row 3134)

- Stop while follow-ups are queued holds the queue: it keeps its order, nothing starts, and the panel says
  "The queue was paused because you stopped the current response" with **Resume queue**, which sends the held
  messages in order. A failed response holds it the same way. Held messages can be edited in place or removed without starting anything.
  Before reserving a prompt for automatic delivery, Core checks the in-memory queue hold as part
  of acquiring the foreground lease. If Stop has set the hold while its change is still being
  persisted or published, a stale projected head cannot reserve or start that prompt. Resume
  enables automatic delivery again. Explicit Send now and idle repair use their own admission rules.
- A full desktop application restart preserves the durable queued input IDs and order but holds delivery
  before any restored item can start. The CLI runtime remains the queue owner; the Local Host carries the
  application recovery boundary through the existing agent spawn environment and a durable per-input run
  stamp. An internal runtime reconnect
  within a still-running application retains the reconnect contract in `session-auto-reconnect.md`.
- A queued `/compact` that leaves the queue for execution writes its `context_compaction` timeline
  message with the input's exact command ID and settles that durable queue input as `promoted`. It
  is maintenance that already ran, not a discarded prompt: a restart does not restore it or run it
  again, and a completed compact is not reported as a cancelled or failed input. A `/compact` that
  never started remains an ordinary held queue input and follows the restart rule in
  `session-auto-reconnect.md`.
- A normal new message resumes a held queue without a clear/keep confirmation. The new message is admitted
  once through CommandInbox before drain is enabled; existing held messages retain their relative order.
  An explicitly steered message does not enable drain or consume the held messages. Legacy explicit
  `heldQueueDisposition` commands retain their stale-item-set checks and clear/keep semantics.
- Resume waits for the cancelled foreground execution to release before enabling drain. The existing
  protocol bridge serializes automatic promotion per session; overlapping lifecycle notifications schedule
  one reevaluation through its existing retry timer, rather than competing to reserve the same queue head.
  A stale revision retries only the refused CAS command, with the existing bounded retry policy.
- **Stopped or failed run with nothing queued**: when the task is idle, its last response was stopped or
  failed, nothing is queued, there is no interrupted-turn banner and the composer is
  empty, a banner offers **Continue** (`StoppedRunContinueBanner`; the same word as the failure notice). It sends one ordinary follow-up,
  "Please continue from where you stopped.", through the usual `sendText` command and CommandInbox admission;
  nothing is replayed. It is hidden while the composer has a draft or the task is read-only. It is also hidden
  while the latest turn shows its failure notice, which carries the same Continue action beside Try again
  (`specs/failed-turn-notice.md`, "One recovery block"). For a usage limit, the dedicated recovery
  action in `resume-at-reset.md` takes precedence. Without a reset time it offers one manual **Resume**
  that sends the same follow-up. Never offer it alongside queued input, a draft or an interruption.
  Admit only one follow-up until its acknowledgement. Neither generic Continue action is duplicated.
- Acceptance is pending a current-source Electron run covering Stop, cold application restart, empty-queue
  stopped and limit-hit Resume, normal-message resume, steer isolation, and held editing/removal. Earlier
  partial fixtures do not establish those missing clauses. No schema migration, queue copy in the renderer,
  permission change or automatic retry is introduced.

## Reorder, cancel and mixed queued input (rows 1876, 1848)

- Queued follow-ups reorder by drag and drop: the grip on a row drags within the panel and the drop sends
  `reorderQueueItem` with the item it must sit before (`resolveV4QueueReorderAnchor`; null means the end).
  The queue then drains in that order. **Edit** reserves the prompt in place. Save updates its text without changing its position.
- Reorder also works from the keyboard: focus a row's grip, press Space or Enter to pick it up, the arrow
  keys to move it, Space or Enter to drop (the same `reorderQueueItem` command) and Escape to cancel.
- Each row shows trailing chips for what it carries beyond its text: the attachment count, the model it will
  run with when that differs from the session's current model, and **Plan** when it runs in Plan mode
  (`resolveQueueRowChips`). A row with attachments and no text reads "(attachments only)". `/compact` rows
  carry no chips. The list has a fixed maximum height and scrolls past it.
- Canceling a queued follow-up (the row's remove button) returns its text, attachments and settings to the
  composer when the composer is free (no draft, nothing in flight). With a draft in progress it
  is only removed, so the draft is never replaced
  (`shouldReturnCanceledQueueItemToComposer`).
- Queued input may be an ordinary prompt, a slash command or a `!shell` line. They are queued in the order
  typed and each runs when the turn before it completes: the shell line runs as the start of its own turn
  and its output reaches the model there, a slash command runs as its own queue entry. In the terminal
  UI a one-line `!command` runs alongside the running turn (row 1852) only when nothing is queued; behind
  queued input it queues too, so shell lines never run ahead of earlier queued input. `!!` stays private
  and always queues.

## Send now: Interrupt or Join

Ledger row 1661 (design idea from the Claude Agent SDK's priority message that joins a running
turn, no code copied). Settings → General → Tasks → **Send now** chooses what Send now does while a
turn runs (`orvletSendNowMode`, default `interrupt`):

- **Interrupt the running turn** (default, unchanged): the turn is stopped and the message starts a
  new one (`Interrupt` hooks run with `trigger: "send_now"`).
- **Join: keep running work going**: the message joins the running turn as a guide, exactly like a
  guide sent with Follow-up behavior Guide (same admission, `UserPromptSubmit` hooks, "The user sent
  a new message while you were working" reminder). Its in-flight work moves to the background first:
  - every running Bash command that may run in the background (the ones that would move there at
    their deadline: not a `diff_paths` command, not one using a turn-only sandbox grant) moves now,
    through the same background lifecycle; the model's tool result reads "Command was manually
    backgrounded by user with ID …";
  - every foreground subagent of the task is backgrounded like the Agent panel's Background action
    (result "Async agent launched successfully …");
  - every in-flight MCP tool call of the task (one already approved and running on its server)
    keeps running on the same server connection as background task `mcp_…` (type `local_mcp`):
    it stops following the turn's abort, the model's tool result reads "The MCP call
    <server>/<tool> was moved to the background by the user's Send now (Join); it keeps running as
    background task mcp_…", it appears in Background tasks as "MCP <server>/<tool>" with a Stop
    button (Stop aborts the call), and when the server answers its result (limited like any MCP
    result) arrives as a task notification. A restart loses a running call, as it loses a running
    background command;
  - other tools are not moved; the guide is delivered once they return.
  The moved work keeps its owner, lease and task id, appears in Background tasks
  (`specs/background-tasks.md`), and its result arrives later as the usual background-task
  notification. Approvals are unchanged (a command waiting for approval is not running and is not
  moved), stale-run defenses and CommandInbox admission order are unchanged, and Stop stays one
  click: it stops the turn; moved work is stopped from Background tasks.
- The queue row's action names what it will do under the effective mode: **Send now** (tooltip "Stops
  the current turn and sends this message") in Interrupt mode, **Steer** (tooltip: the message joins the
  running turn and running work moves to Background tasks) in Join mode for an ordinary message, and
  **Run now** for a queued `/compact`. A queued `/goal` keeps **Send now** in both modes because it still
  interrupts. The user-facing word for adding a message to the running turn is **Steer**: the Follow-up
  behavior option that the protocol calls `guide` is labeled Steer. Protocol names are unchanged.
- Protocol: `sendText` with `requestedDelivery: "startNow"` and `sendNowMode: "join"`, and
  `sendQueuedNow` with `sendNowMode: "join"` (a queued `/compact` or `/goal` still interrupts). The
  guide is admitted before the work moves, so the turn's next model request carries it; a queued
  message leaves the queue and becomes that guide. When no turn is running, both behave as before.
  Runtime: `moveRunningWorkToBackground()` aborts the turn's Join signal (`getSendNowJoinSignal()`,
  given to tool calls as `backgroundSignal`) and backgrounds running subagents.
- Fixed along the way: a subagent's activity watchdog could re-arm after the agent moved to the
  background, keeping the process alive for its ten-minute timeout.

## Verification

- `apps/orvlet-cli/packages/bootstrap/test/v4-send-now-join-row1661.test.ts` (row 1661): the real
  protocol agent, a fake desktop Host and a scripted model on 127.0.0.1. Join from the composer and
  from the queue: a running 3-second Bash command keeps running, the reply to the new message
  arrives before it finishes, then its completion arrives as a notification; a foreground subagent
  whose model request is held is backgrounded, the reply arrives while it runs, its result arrives
  later; Interrupt still stops the turn and the command never finishes.
  The same suite runs a real stdio MCP server (`test/fixtures/mcp-slow-tool-row1661.mjs`) whose
  tool takes 4 s: Join moves the in-flight call to background task `mcp_…`, the reply arrives
  before it finishes, and its result then arrives as a notification.
- `tests/fixtures/send-now-join-real-app.row1661.mjs --mcp` (real Electron, isolated home, mock
  keychain): the same slow MCP tool as a user MCP server; Join from the composer while it runs,
  the call in Background tasks with the task's id, the reply first, then the notification.

- `packages/ui/test/composerPromptHistory.test.ts`: the real composer's Up/Down recall.
- `packages/ui/test/queuedPromptEditing.test.tsx`: the real queue panel's Edit (offered, not for
  `/compact`, row locked while pending) and the composer restore rules.
- `apps/orvlet-cli/packages/bootstrap/test/v4-queue-editing.test.ts`: through the real protocol
  agent with a scripted model, two prompts queued behind a running turn; one taken back with
  `deleteQueueItem`, the other rewritten with `editQueueItem`; the model receives only the first
  prompt and the edited one, and a repeated delete is a `noop`.
- `apps/orvlet-cli/packages/bootstrap/test/v4-queue-reorder.row1876.test.ts`: reorder and in-place edit
  through the protocol agent; the model receives FIRST, CHARLIE, ALPHA, BRAVOEDITED.
- `apps/orvlet-cli/packages/bootstrap/test/v4-queue-ordering.row1848.test.ts`: a prompt, a `!echo` line, a
  slash command and a prompt queued behind a running turn run in that order.
- `packages/ui/test/queueCancelReorder.row1876.test.ts`: the drop target and the cancel-restore rule.
- `apps/orvlet-cli/packages/tui/test/tui-shell-during-turn.row1852.test.tsx`: a `!command` behind queued
  input queues in order.

## Isolated bottom-composer `editScope`, queue `editLock`, and non-escalating queue config apply (row 3324)

Implemented in `packages/ui/src/composer-edit-mode/` and wired into `packages/ui/src/v4/ConversationQueuePanel.tsx`:

- **Isolated in-memory `editScope`:** Editing a previous user query or a queued item allocates a fresh
  in-memory scope (`<sessionId>::composer-edit:<nonce>`). Edit-scope drafts live solely in renderer memory
  (the inline turn editor or the queue editor’s `useComposerEditStore`), never write to `localStorage`, and never overwrite the user's unsent draft in the
  normal composer scope. Cancelling, finishing, invalidating, or refreshing switches back to the original
  composer scope with the unsent draft completely intact.
- **Authoritative queue `editLock` state machine:** Editing a queued item acquires an exclusive `editLock`
  tagged with a tab-unique `editorId` (validated via `navigator.locks` so duplicated browser tabs regenerate
  distinct identities). The state machine tracks `unlocked | acquiring | locked_local | locked_remote |
  releasing`, waits for projection lock confirmation before detecting `editLockLost`, self-heals orphaned
  locks belonging to the same `editorId` after refresh (retrying on transient release failure), and guarantees
  lock release on unmount, cancel, target switch, or session switch.
- **Queue panel integration:** `ConversationQueuePanel` renders locked/editing states cleanly (`data-editing`,
  `data-edit-locked`, `data-edit-lock-owner`), disables conflicting row controls while locked, focuses the
  active edit bar on click when owned by this editor, and shows the lock owner. The runtime only accepts a release for the matching lease.
- **Non-escalating `applyQueueItemsConfig` (`queueConfigApply.ts`):** After editing a turn or queued prompt,
  `planQueueConfigApply` and `applyQueueItemsConfig` propagate changed model or non-escalating mode settings to
  other eligible queued items (`dispatch.state === "queued"`, unlocked, non-`compact`). In accordance with
  `specs/standalone-desktop.md`, Full access (`yolo`) is **never** propagated or auto-escalated onto queued
  items: if the submitted mode is `"yolo"`, mode propagation is blocked while any non-escalating model change
  may still apply.

### Verification

- `packages/ui/test/imageEditorAndComposerEditScope.row3324.test.tsx`: covers isolated `editScope` draft
  preservation, queue `editLock` acquire/confirm/invalidation/orphan-heal/unmount-release transitions,
  `planQueueConfigApply` / `applyQueueItemsConfig` refusal to auto-escalate into `yolo`, `ComposerEditBar`,
  and `ConversationQueuePanel` locked/editing/unlock rendering.
- `apps/orvlet-cli/packages/bootstrap/test/queue-edit-lock.row3465.test.ts` exercises two owners,
  reservation conflicts, expiry, stale ownership, retries and in-place queue edits.
- `tests/fixtures/queue-edit-ownership.row3465.test.tsx` drives the renderer editor and panel against
  the command inbox and core queue methods with a synthetic DOM and disposable queue.
- Existing regression check: `packages/ui/test/queuedPromptEditing.test.tsx`.

- `tests/fixtures/queue-edit-owner.row3465.mjs` uses a signed desktop and a disposable profile.
  A separate task viewer has no composer. A second editor in the same client competes using the
  mounted command dispatcher. Cancel, save and renderer reload leave the normal draft intact.
- `tests/fixtures/held-queue-current-app.row3134.mjs` terminates a disposable Electron process
  with an edit open. The next launch must recover the original held entries in order with no
  abandoned reservation. Only explicit Resume may send those entries. Both launches must
  use the same build. When a Mac bundle is selected, check its executable, archive and
  in-process build identity before exercising the queue on each launch.
