# Subagent status row and per-automation model (ledger rows 2505, 2506)

## Row 2505: subagent status row
Each Agent/Task launch renders one row (`ToolCallBlocks/renderers/agent.tsx`) showing the agent name,
the model it runs on and its state: working, waiting (queued for a subagent slot or memory), done or
failed (`getAgentLaunchState`, `getAgentModelLabel` in `agentHelpers.ts`). The model is read from
`_meta.orvlet.model`, then the launch output, then the launch input, and is omitted when none names one
(never guessed). The row's summary action opens the subagent's own transcript in the side pane
(`agentSummaryAction`, wired in `v4/ConversationAgentToolCallRow.tsx`). Test:
`packages/ui/test/agentLaunchStatusRow2505.test.ts`.

## Row 2506: automation model, effort, Run Now, guided setup
`OrvletAutomation.modelSelection` (with `options.reasoningLevel` as effort) is chosen per automation in
`settings/AutomationEditView.tsx`; Run Now is the `TID_AUTOMATION_RUN_NOW` button there; "Create in chat"
(`AutomationsSection.tsx` `onCreateViaChat`) starts an agent session that creates the task with CronCreate.
No behavior change in this wave.

## Background subagent stall detector (row 3324)

`apps/orvlet-cli/packages/core/src/subagent/background-stall.ts` detects prolonged inactivity in background
`local_agent` tasks and reports status notices to the parent session without imposing an arbitrary hard kill
timeout.

- **Single state owner:** Subagent activity (`lastProgressAt`, `runningTools`, `pendingPermissionToolCallIds`,
  `pendingQuestionIds`, `waitingForPermission`, `waitingForUser`) lives on the task snapshot inside
  `RuntimeTaskRegistry`. `BackgroundSubagentStallClock` holds only per-agent reminder backoff counts derived
  from those snapshots.
- **Real progress vs. heartbeats:** `ModelRequest`, `ModelComplete`, `ToolCallStarted`, `ToolCallResult`, and
  `ToolCallError` advance `lastProgressAt`. `ToolCallScheduled` records queued tool summaries without counting
  queue wait as execution. Noisy `ToolCallProgress` heartbeats (such as Bash 1-second progress ticks) and
  streaming text/reasoning deltas do not reset the stall clock. Late events from an older `executionId` after
  a resumed subagent run are ignored.
- **Human-wait pause:** While a user approval (`PermissionRequested`) or a user question (`AskUserQuestion`
  or `user_input_requested`) is pending, the stall clock pauses for that subagent. Resolving or denying the
  approval/question resets `lastProgressAt` to the resolution time so waiting for a human never counts as
  stalled execution. Out-of-order late permission requests for already-ended tool calls or requests are ignored.
- **Exponential backoff and timer safety:** The first `<background-agent-stall>` report fires after 15 minutes
  (`DEFAULT_BACKGROUND_SUBAGENT_STALL_FIRST_MS`), then doubles on each quiet interval: 15m -> 30m -> 1h -> 2h
  -> 4h cap (`DEFAULT_BACKGROUND_SUBAGENT_STALL_MAX_INTERVAL_MS`). Any new progress resets the reminder count
  to 0. Timer scheduling segments delays at `MAX_TIMER_DELAY_MS` (`2_147_483_647` ms) to avoid 32-bit timeout
  overflow spin loops.
- **Dequeue-time staleness validation:** Before delivering a queued stall notice to the parent turn,
  `isBackgroundSubagentStallReminderCurrent(task, { executionId, lastProgressAt })` verifies the task is still
  a running `local_agent`, is not waiting on the user, and still has the exact same `executionId` and
  `lastProgressAt`. Stale notices are dropped silently.
- **Notification format:** `formatBackgroundSubagentStallNotification` wraps the report in
  `<background-agent-stall>` (never `<task-notification>`, which indicates terminal subagent completion),
  XML-escapes all untrusted tool/description fields, and truncates via `truncateTaskNotification`.
- **Live runtime wiring (row 3460):**
  - `createExploreSubagentPort` (`apps/orvlet-cli/packages/core/src/subagent/runner.ts`) owns one
    `BackgroundSubagentStallClock` tracking running background `local_agent` snapshots in
    `RuntimeTaskRegistry` (`isBackgrounded === true && status === "running"`), assigning a fresh
    `executionId` on every launch and resumed background execution so late events from an earlier run
    cannot corrupt activity tracking.
  - Child `SessionEvent`s observed by `createDefaultSubagentPort`
    (`apps/orvlet-cli/packages/core/src/runtime/methods/subagent.ts`) are forwarded through
    `request.reportEvent` into `noteSubagentActivity` + `stallClock.reconcile()`. Launching in the
    background, transitioning from foreground to background, resuming a terminal agent in the
    background, and reaching any terminal state (`completed`, `failed`, `killed`, or aborted start)
    all reconcile the clock; when no running background `local_agent` remains, the shared timer is
    cancelled cleanly (`clearTimeout`, with `.unref()` defense-in-depth).
  - When a stall fires, the clock formats `<background-agent-stall>` and enqueues it onto the parent
    runtime command queue via `enqueueParentTaskNotification` with a `stallCheck` guard
    (`{ executionId, lastProgressAt }`) without marking the task terminally `notified` and without
    persisting the transient status report into the cross-restart session-input ledger.
  - At dequeue time, `shouldSuppressTaskNotificationRuntimeCommand`
    (`apps/orvlet-cli/packages/core/src/runtime/methods/background-notifications.ts`) validates
    `command.stallCheck` with `isBackgroundSubagentStallReminderCurrent(task, command.stallCheck)` and
    drops stale notices silently whenever the subagent has made progress, paused for human input,
    restarted with a new `executionId`, or finished.

### Verification

- `apps/orvlet-cli/packages/core/test/lifecycleStallAndContextComposition.row3324.test.ts`: covers progress
  tracking, ignoring Bash `ToolCallProgress` heartbeats, pausing on pending approval and pending user question,
  exponential backoff (15m -> 30m -> 1h -> 2h -> 4h cap), reset on progress, `executionId`/`lastProgressAt`
  dequeue staleness rejection, and XML escaping in `<background-agent-stall>` output.
- `apps/orvlet-cli/packages/core/test/backgroundSubagentStallWiring.row3460.test.ts`: covers live
  `createExploreSubagentPort` wiring of `BackgroundSubagentStallClock` across background start,
  foreground-to-background transition, child event progress/recovery, human-wait pause/resume,
  terminal completion cleanup, and dequeue-time `shouldSuppressTaskNotificationRuntimeCommand`
  staleness suppression.
