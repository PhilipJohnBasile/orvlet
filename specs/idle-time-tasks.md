# Idle-time tasks (local deferred queue, row 1625)

An **idle-time task** is a one-shot task the user submits now and Orvlet starts later, unattended,
when this Mac has spare capacity: nobody is using it, no other task is running, it is on power (if
the user asked), it is not running hot, and the local time is inside the hours the user allowed.
The run uses the user's own capacity: a local model or a provider the user configured, at that
provider's normal price. Nothing is hosted, no quota or entitlement is read or claimed, and Orvlet
never describes an idle-time run as free. This replaces the upstream hosted "spare-capacity" queue
that the standalone program removed (`docs/archive/vendor-service-removal-status.md`); it is a local
design, not upstream parity.

## Reused machinery (no parallel runner)

An idle-time task **is an automation** (`OrvletAutomation`, `automations` / `automation_runs` in
`tasks-index.sqlite`) with `idleConditions` set. Everything else is the existing automation path
(`specs/scheduled-tasks.md`):

- The **cron scheduler** utility process claims it (`AutomationRepo.claimDue`) and settles it.
- **Main** attaches its local activity signals to the dispatch (`readUserActivity`, already used by
  the bot's research, `specs/dots.md` "Only while you are away") and forwards `CronRun` to a Local
  Host.
- The **Local Host** decides admission from the **stored** automation's conditions (never from the
  request), then creates the task and sends the prompt through `deliverCronRunPrompt`, which goes
  through the task service, the agent's stdio protocol and the runtime CommandInbox like any other
  automation run. Owner/lease routing, stale-run checks and tool permissions are unchanged.
- A waiting task is answered with `failureKind: "deferred"` and `retryAt`; the scheduler removes the
  claimed run row and moves `next_run_at` (`AutomationRepo.deferClaimedRun`). Nothing is recorded
  as run, missed or failed and the dispatch attempts are unchanged.

## The conditions

`OrvletAutomation.idleConditions` (`@orvlet/shared`, `idleTaskConditionsSchema`, strict), stored as
JSON in `automations.idle_conditions` (tasks migration `0019_automation_idle_conditions`):

```ts
{
  idleMinutes: number;          // 0–240: minutes without keyboard or mouse input; 0 = do not wait for input
  requireAcPower: boolean;      // wait while this Mac runs on battery
  allowedHours?: { startMinute: number; endMinute: number }; // local minutes of the day 0–1439, may wrap midnight, start ≠ end
  stopAtWindowEnd?: boolean;    // stop a run still going when the allowed hours end (only with allowedHours)
}
```

Always applied, not configurable: an idle-time task waits while **any** task in any window has a
running turn (Main's per-Host running count plus each Host's local turn count, as for research), and
while macOS reports the thermal state `serious` or `critical`.

Signals (Main, `powerMonitor`, local only, no permission, nothing sent anywhere):
`idleSeconds` (`getSystemIdleTime`), `runningTaskCount`, `onBatteryPower` (`isOnBatteryPower`) and
`thermalState` (`getCurrentThermalState`, macOS; `unknown` elsewhere). They travel in the existing
`userActivity` field of `CronRun` (runtime-validated, `hostCronRunMessageSchema`; the two new fields
are optional so an older Main still validates). A dispatch with no `userActivity` (for example the
always-on `orvlet serve` schedule, which has no local user) never starts an idle-time task: it waits
with "Waiting: Orvlet could not read this Mac's activity." (fail closed).

The decision is a pure function, `idleTaskWaitReason(conditions, signals, now)` in
`packages/shared/src/idle-time-tasks.ts`. It returns the first reason in this order, or null:

| Check | Reason shown |
| --- | --- |
| signals missing | Waiting: Orvlet could not read this Mac's activity. |
| outside allowed hours | Waiting for the allowed hours (HH:MM–HH:MM). |
| a task is running | Waiting while another task is running. |
| on battery and `requireAcPower` | Waiting for power: this Mac is on battery. |
| thermal state serious/critical | Waiting: this Mac is running hot. |
| input in the last `idleMinutes` | Waiting until this Mac has been idle for N minutes. |

A waiting task is checked again after one minute (`IDLE_TASK_RECHECK_MS`), or at the start of the
allowed hours when that is later. The reason is stored on the automation
(`automations.idle_wait_reason`, same migration) and cleared when a run is dispatched, so the queue
shows why a task waits. Orvlet never promises a start time.

The panel offers no **Run now** for an idle-time task: a manual run does not consume the one-shot
automation, so the task would still start again later. A manual run that reaches the Host anyway
(an older client) is not checked against the conditions, like research's Run now.

## One at a time, submission order

- The queue position is the submission order (`createdAt`) of tasks that have not started.
- When several idle-time tasks are due in the same scheduler tick, only the oldest is dispatched;
  the others wait one minute with "Waiting for an earlier idle-time task to start." Once one starts,
  its running turn makes the others wait ("Waiting while another task is running.").
- A task whose own conditions are not met (for example allowed hours that have not begun) does not
  hold back a later task whose conditions are met (no head-of-line blocking).
- An idle-time task is never "missed": the catch-up policy does not apply to it (the scheduler skips
  `decideMissedAutomationRun` for it), because it has no promised time. Time asleep or with Orvlet
  closed simply delays it.

## Tool approvals and modes (unattended runs)

- An idle-time task runs in **Plan** or **Ask before changes** (`plan` / `build`). Creation refuses
  any other mode, and the scheduler sends `build` for any other stored mode (defence in depth for a
  damaged row). Full access and the auto-approving modes are never offered.
- Nothing is approved on the user's behalf. A tool call that needs approval waits inside the run's
  task like any approval: the task shows the permission panel, the sidebar lists it among tasks
  waiting for approval, and the approval notification names it (`specs/tool-approvals.md`). The user
  answers it when they come back; until then the run makes no further progress.
- An idle-time task cannot be bound to an existing task, use an agent profile, run on a runner, use
  an event trigger, or target a remote workspace (creation refuses each). It runs in a new task in
  the chosen local project.

## Stopping

- **Cancel** (queue, before the task starts) turns the automation off; it is shown as Cancelled and
  never starts. **Remove** deletes it from the queue (its run history goes with it; a task it
  already created stays in the task list).
- A started run is an ordinary task: the user stops it with Stop or Esc in that task, and the run is
  recorded as Stopped. Orvlet does not pause or preempt a run that has started when the user comes
  back (the admission check runs only before the start).
- **Stop at the end of the allowed hours** (`stopAtWindowEnd`): the Local Host that started the run
  stops its turn (`stopGeneration` with the run's trace ID) when the allowed hours end; the run is
  recorded as Stopped. Nothing else is stopped.
- A run in flight when Orvlet quits is interrupted like any running turn
  (`specs/interrupted-turns.md`); it is not restarted automatically. Its task stays in the task list
  and the queue shows the run's last recorded state, so the user can continue it by hand.

## States shown

`idleTaskQueueStatus(automation, latestRun)` (pure, shared):

| State | When |
| --- | --- |
| Queued | active, enabled, no run, no wait reason |
| Waiting | active, enabled, a stored wait reason (shown) |
| Running | the latest run's outcome is `running`, or it was dispatched without an outcome yet |
| Completed | the latest run succeeded |
| Failed | the latest run failed, failed to dispatch, or the automation failed |
| Stopped | the latest run was stopped (by the user or the stop time) |
| Cancelled | turned off before it started |

## Interface

Automations page, **Idle-time tasks** panel (`packages/ui/src/settings/IdleTaskQueuePanel.tsx`),
above the scheduled automations (which no longer list idle-time tasks):

- **Add an idle-time task**: prompt, optional title, project (the current project), mode (Plan / Ask
  before changes), "Wait until this Mac has been idle for" (0 = don't wait for input, 5, 10, 15, 30,
  60 minutes; default 10), "Only on power" (default on), optional allowed hours (from / to, local
  time) with "Stop at the end of these hours". The run uses the default model at the time it starts
  (`resolveAutomationSubmissionModelSelection`); the panel says so and that runs are billed by the
  user's provider as ordinary turns.
- **This Mac now**: the current signals through `IPlatformService.getIdleTaskSignals()` (desktop:
  the `orvlet:get-idle-task-signals` IPC, read by Main from `powerMonitor`; web: absent, the line is
  hidden): idle minutes, power source, thermal state.
- **Event-driven background throttling**: `idleTaskSignals.ts` also provides a reactive `powerMonitor`
  throttle controller subscribing to `thermal-state-change`, `on-battery`, `on-ac`, and
  `speed-limit-change` events to emit immediate background pause/backoff states for Chronicle,
  Spotlight, and local indexing consumers without changing the idle-task IPC polling schema.
- **Queue**: one row per idle-time task with position (not started), state, wait reason, submitted
  time and, once started, **Open task** (the run's session) and the run's error if any. Actions:
  **Cancel** (Queued / Waiting) and **Remove** (any state). The list
  refreshes with the Automations page (every 20 seconds and on focus, `specs/scheduled-tasks.md`
  "Freshness").
- The idle-time tasks count toward the automation limit (`AUTOMATION_CREATE_LIMIT`, 20); removing
  finished ones frees space.

## Restart and persistence

Everything lives in `tasks-index.sqlite`: the automation row (prompt, conditions, wait reason,
state) and its run rows (session ID, outcome, error). After a restart the scheduler claims due
tasks again and the panel shows each task's state and result from the stored rows. Rolling back to
a build without migration `0019` ignores the two columns; that build would treat an idle-time task
as an ordinary one-shot automation due now (known downgrade limit, like `0014`).

## Not included (honest limits)

- No pausing/resuming of a started run across segments or restarts, no Esc "takeover" semantics
  beyond the ordinary Stop, and no background-subagent policy specific to idle runs (the ordinary
  task rules apply).
- No hosted capacity, no quota accounting, no "free" claim, no telemetry.
- A per-task model picker is not offered; the run uses the default model when it starts.

## Verification

- `packages/shared/test/idleTimeTasks.test.ts`: the wait reasons and their order, allowed hours
  that wrap midnight, the recheck time (one minute, or the window start), the window end used by
  "stop at the end", the queue states and positions, and the strict schema.
- `packages/services/test/automationIdleTasks.row1625.test.ts`: migration `0019` round-trip
  (conditions stored and read back, wait reason stored by a deferral and cleared by a dispatch),
  creation refusals (bound task, profile, runner, event trigger, remote workspace, recurring,
  Full access / auto modes, invalid conditions), the one-shot schedule due now, and completion after
  the dispatch.
- `tests/cron-run-idle-task.row1625.test.ts`: the Host admission (`checkIdleTaskRunnable`) reads the
  stored conditions, defers with the reason and retry time, does not check a manual run, and fails
  closed without signals or with unreadable conditions; the "stop at the end" time; Main's
  `readIdleTaskSignals` (power, thermal state on macOS only).
- `tests/desktop-scheduler-idle-tasks.row1625.test.ts`: the real scheduler source (sandboxed, as in
  `tests/desktop-scheduler-runtime.test.ts`) never treats an idle-time task as missed, dispatches only
  the oldest of two due in one tick and defers the other with its reason, sends a damaged Full access
  mode as Ask before changes, and passes the Host's wait reason to `deferClaimedRun`.
  `tests/desktop-scheduler-runtime.test.ts` checks that research deferrals pass their reason too
  (the repository stores it only for idle-time tasks).
- `packages/ui/test/idleTaskQueuePanel.row1625.test.tsx`: submit (conditions sent), list states,
  wait reason, position, Cancel, Remove and Open task.
- Electron acceptance (`tests/fixtures/idle-time-tasks-real-app.row1625.mjs`, receipt under
  `docs/parity-workstreams/receipts/1625-idle-time-tasks-20261020/`): a task submitted in the real
  panel waits while another task runs (the simulated "busy" condition; real keyboard idle time is
  not controllable, so the fixture uses `idleMinutes: 0`), starts once that task is stopped, asks for
  approval before a write instead of running it, completes after the approval, and its Completed
  state and result are shown after a restart.
