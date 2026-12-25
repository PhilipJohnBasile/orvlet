# Scheduled tasks: sleep, missed runs and remote workspaces

Scheduled tasks are automations (`OrvletAutomation`, `automations` and `automation_runs` in
`tasks-index.sqlite`). The list, editor, run history, **Run now**, enable/disable and event
triggers already exist (Automations view; `specs/automation-triggers.md`,
`specs/model-cost-and-budgets.md` "Automation budget"). This document covers what happens around
sleep and closed windows, the catch-up policy, keeping the Mac awake during a run, and remote
workspaces.

Idle-time tasks (`specs/idle-time-tasks.md`) are one-shot automations with `idleConditions`: the
same scheduler and Host start them only when this Mac is free, never treat them as missed (the
catch-up policy does not apply), start one per tick and run them only in Plan or Ask before changes.
They are listed in their own panel, not in the schedule list.

## Ownership (unchanged)

- The **cron scheduler** utility process (`packages/desktop/src/scheduler`) is the single owner of
  claiming and settling runs. It polls every 20 seconds and on `scheduler-wake`. Each claimed
  automation and each claimed manual run is dispatched on its own: when preparing one throws, the
  error is logged, the run's row is recorded as `failed_to_dispatch` and only that run's in-flight
  entry is dropped; a scheduled automation is then settled as a transient dispatch failure (retried
  like one) and a manual run's claim is released; the rest of the tick continues. A stored schedule that no
  longer parses (a damaged or legacy row) fails its automation for good instead of stopping the tick.
- **Main** forwards dispatch requests to a Local Host (`CronRun`) and results back. It owns the
  power-save blocker and the power monitor.
- The **Local Host** creates or resumes the task and sends the prompt (`dispatchCronRun`, whose
  task choice and prompt delivery are `deliverCronRunPrompt` in `packages/desktop/src/host/cronRunTask.ts`). An automation
  bound to an existing task (`targetTaskId`, a heartbeat on that thread) never creates a task: the
  Host resumes the bound task, applies the run's model, thinking level and mode to it, and sends the
  prompt into it under the run's trace ID. Comment, pull request, watcher and webhook triggers drop
  the binding and always start a new task (`specs/automation-triggers.md`).
- An automation may carry a main-agent profile (`agentProfile`, column `agent_profile`, tasks
  migration `0014_automation_agent_profile`; `specs/dots.md`). It is set only at creation by a Host
  service, kept by every update, and cannot be combined with a bound task. At dispatch the Host reads
  it again from the stored automation (`readCronRunAgentProfile`) and creates the run's task with
  it; a stored automation that is gone fails the run.
- Schedules belong to a workspace, keyed by `workspaceKey = workspaceIdentity?.trim() ||
  workspacePath`.

### When the scheduler process starts

The scheduler is a separate utility process; it is not started when there is nothing for it to do.

- Main forks it once both hold: the local tasks database is ready (the first Local Host reported
  storage `ready`), and a Local Host reported `automations-present` (`HostResponseTypes.AutomationsPresent`,
  runtime-validated, no payload beyond its type).
- A Local Host sends `automations-present` once after its storage is ready when the tasks index holds at
  least one automation of any kind or state (`AutomationRepo.hasAny`: scheduled, one-shot, idle-time,
  event and watcher triggers, enabled or not), and after every automation it creates
  (`AutomationService.create`, the single creation path used by the editor, the agent's Cron tools,
  protocol requests, idle-time tasks and event triggers). The message is idempotent; Main ignores it
  once the scheduler exists.
- With no automation there is no scheduler process and nothing to claim: `scheduler-wake` requests
  (power `resume`/`unlock-screen`, a stopped manual run) and forwarded Slack channel posts are dropped.
- Once started, the scheduler runs until the app quits, even if every automation is later deleted.
- Missed runs and wakes are unchanged: the scheduler ticks as soon as it is ready, so a launch with
  automations still catches up missed occurrences at launch (one Host query after storage is ready).
  An automation created later has no occurrence before its creation, so none can have been missed.
- The scheduler entry imports `@orvlet/shared` and `@orvlet/services` only through subpaths, so its
  bundle carries only what it uses (`specs/code-quality-gates.md`, "Package side effects").

## Waking the Mac (on the user's click, with the administrator password)

Scheduling a wake is root-only on macOS: `pmset schedule wake` needs root and
`IOPMSchedulePowerEvent` is documented as "Must be called as root". Other desktop agents install a
privileged helper with `SMAppService`; Orvlet installs no helper, no launchd job, and never shows the
administrator dialog on its own (not at startup, not when a schedule changes, not in the background).

- **Where:** Settings → General → **Wake for scheduled tasks** (macOS desktop). The line lists the
  scheduled runs in the next 48 hours and the wakes Orvlet set.
- **Upcoming runs:** the scheduler process reports, after every tick and only when they changed, the
  run times of enabled automations in the next 48 hours, following recurring schedules
  (`scheduler-upcoming-runs`, `upcomingRuns`, at most 24).
- **Schedule wakes** (the user's click) runs, through `osascript`, one
  `do shell script "…/usr/bin/pmset schedule wake 'MM/dd/yy HH:mm:ss'…" with administrator privileges`
  that first cancels the wakes Orvlet set before and then sets one wake a minute before each upcoming
  run at least 5 minutes away (longer than the 2-minute dialog timeout plus a margin), at most 12, on
  whole minutes. macOS shows its administrator dialog once for the whole window. Cancel changes nothing;
  if there is no answer within 2 minutes, Orvlet stops waiting, but `pmset` may already have changed the
  schedule, so the next click reconciles the saved candidates against the actual power schedule.
- Each pmset command reports its own result (`ok:`/`fail:` per command), so a partial success is
  known: only the cancels and wakes pmset accepted are recorded, and the line says how many failed.
- pmset takes local wall-clock times. A wake that would fall in the interval repeated when the UTC
  offset goes back (an hour in most zones, 30 minutes on Lord Howe Island; the size is read from the
  zone) is skipped, since its time is ambiguous; a run in that interval gets no wake. The interval
  skipped when the offset goes forward cannot occur as a computed wake.
- pmset exits non-zero when a command fails (checked without administrator rights: 1 for "must be
  run as root", 70 for a badly formatted date; the man page documents no exit status), so the
  `&& echo ok || echo fail` tags are reliable.
- The dialog waits at most two minutes. If osascript is stopped then, pmset may already have run, so
  the line says some changes may have been made, and the wakes it tried to set are saved alongside
  the known ones. The same happens when osascript fails for another reason. Before every Schedule
  wakes or Remove wakes click, Orvlet reads `pmset -g sched` (read-only, no administrator rights) and
  keeps only the wakes it set or tried to set that the schedule really lists; other entries are
  ignored. If the read fails, the saved list is used as is.
- **Remove wakes** (the user's click) cancels the wakes Orvlet set, the same way.
- The wakes Orvlet set are saved in settings (`scheduledWakes`), so Remove wakes and the next
  Schedule wakes can cancel them after a restart. Only wakes Orvlet set are ever cancelled; nothing
  else in the power schedule is read or changed, and `pmset repeat` is never used.
- Runs added after the click, or beyond 48 hours, get no wake until the user clicks again. The Mac
  must have power for a wake; a lid-closed laptop may sleep again, and the run then starts as a
  catch-up after the next wake.

The editor line under the schedule says: "Runs while this Mac is awake and Orvlet is open. Orvlet
wakes a sleeping Mac only for runs you chose Schedule wakes for in Settings → General; a run that was
missed follows this setting."

## Missed runs and the catch-up policy

A scheduled occurrence is **missed** when the scheduler first sees it more than 5 minutes
(`MISFIRE_GRACE_MS`) after its time: the Mac slept, Orvlet was closed, or the process was busy.
A late occurrence within 5 minutes simply runs.

Each automation has a **When a run is missed** setting (`catchUpPolicy`, column
`automations.catch_up_policy`, tasks migration `0009_automation_catch_up`):

| Policy | Label | Behaviour |
| --- | --- | --- |
| `run-once` (default) | Run once when Orvlet is back | Dispatch **one** run now for the most recent missed occurrence, however many were missed, when that occurrence is within the last seven days (`CATCH_UP_WINDOW_MS`). Older missed occurrences are discarded. The run id is `<automationId>:<that occurrence>`, the history row shows "Caught up" with the missed time, and a notification says the catch-up run started (below). The next run is computed from now. When even the most recent missed occurrence is older than seven days, nothing runs: a `skipped` run is recorded with "Missed more than seven days ago: not caught up" (`AUTOMATION_MISSED_EXPIRED_REASON`) and the next run is computed from now. |
| `skip` | Skip missed runs | Record a `skipped` run ("Missed: this Mac was asleep or Orvlet was closed") and compute the next run from now. This was the only behaviour before. |
| `ask` | Ask me | Record a `skipped` run with the same reason (the history row keeps the first missed occurrence), compute the next run from now, and set `missedRunAt` (column `automations.missed_run_at`) to the **most recent** missed occurrence, the same one `run-once` would run (`latestMissedOccurrence`). A later miss while the notice is shown moves it to that newer time. The Automations list and the editor show "Missed at <time>" with **Run now** and **Dismiss**. Run now is the existing manual run and clears the marker once that run is dispatched (a dispatch that fails keeps the notice, so Run now can be tried again); Dismiss clears it; the next scheduled dispatch also clears it. |

- A one-shot automation (runs at most once) whose time was missed: `run-once` runs it now when its
  time is within the last seven days and it is then completed as usual (older than seven days, it is
  completed without running, with the expired reason); `skip` and `ask` finalize it as before (completed, not run) — `ask`
  additionally sets `missedRunAt` so Run now remains possible.
- Existing rows have `NULL` and mean `run-once`. Rolling back to an older build ignores the
  columns; that build then skips missed runs as before.
- The decision is a pure function (`decideMissedAutomationRun` in
  `packages/services/src/session/automationCatchUp.ts`) of the automation, the missed occurrence
  and now. Only the first attempt of an occurrence can be missed; a retry after a dispatch failure
  is never treated as missed.

### Catch-up on wake and launch

- On launch the scheduler ticks immediately after it starts (once the tasks database is ready and a
  Host reported an automation; "When the scheduler process starts"), so missed runs are handled at
  launch.
- Main listens to `powerMonitor` `resume` and `unlock-screen` and sends `scheduler-wake`, so missed
  runs are handled right after the Mac wakes instead of at the next 20-second poll. The 20-second
  poll timer also fires after wake.

### Catch-up notification

- When the scheduler dispatches a `run-once` catch-up run it sends main
  `scheduler-catch-up-started` `{ automationId, title, scheduledAt }` right after the dispatch
  request. Main shows one system notification, "Catch-up run started", with the body
  `"<title>" missed its run at <time>. Orvlet started one catch-up run.`
  (`catchUpRunNotificationContent`, `packages/shared/src/automation-catch-up-notification.ts`; the
  time in the user's locale format, the title cut to 120 characters). It follows the "Task finished"
  notification level (Settings → Notifications: always, only in the background, never) and is not
  shown while the app is locked. Nothing else is in it: no prompt and no output.
- A skipped (`skip`, `ask`, or expired) occurrence shows no notification; `ask` keeps its in-app
  "Missed at" notice.

### Daylight saving time

Schedules are wall-clock local time (croner for cron expressions, local `Date` arithmetic for
schedule rules). Across a spring-forward gap a daily 02:30 run happens once on that day at the
first valid local time after the gap (03:30 in America/New_York for croner; schedule rules
construct 02:30 which the platform normalizes to 03:30). Across fall-back the repeated hour runs
once. A "every N minutes" rule is measured in elapsed time from its anchor, so it is not shifted by
the change. Tests pin `TZ` to prove this.

## Keeping the Mac awake during a scheduled run

- While at least one scheduled, manual or event run is in flight (from the Host accepting the
  dispatch until the run's turn settles), Main holds a `powerSaveBlocker`
  (`prevent-app-suspension`). The display may still sleep; closing the lid still sleeps the Mac.
- The Host reports `cron-run-activity` (`{ runId, active }`, runtime-validated) to Main when a
  tracked run starts and when its terminal outcome (or a dispatch failure) arrives. Main keeps a set
  of active run ids per Host; a Host that exits clears its runs. Each run id is released after at
  most 6 hours even without an end message.
- This is independent of **Keep awake while tasks run** (`keepAwakeWhileRunning`), which keeps
  its meaning; the blocker is held when either needs it.

## Remote workspaces

- A schedule whose workspace identity is remote runs only while that remote Host is connected in a
  window (`windowRemoteConnectionRegistry.findSessionForWorkspace`). Dispatch goes to that Host.
- When it is not connected at the scheduled time, the Local Host answers the dispatch with
  `failureKind: "missed"`. The scheduler records a `skipped` run with "Missed: the remote host was
  not connected" and computes the next run (no dispatch retries). With `catchUpPolicy: "ask"` it
  sets `missedRunAt`. A manual Run now of such a schedule fails with "The remote host is not
  connected."
- The Automations project picker still offers only local projects; remote schedules come from the
  agent's schedule tool in a remote task. Remote identities are never rewritten to local paths.

## Recurrence rules (RFC 5545) (ledger row 1905)

A scheduled task's schedule can be an RFC 5545 recurrence rule instead of cron or a custom repeat. In
the editor the **Trigger** menu has **On a recurrence rule (RRULE)**: a text field takes an optional
`DTSTART:` line (local time, `YYYYMMDDTHHMMSS`) and an `RRULE:` line (or the bare `FREQ=...` parts). The
field is checked as you type and shows **Next runs**, the next five run times in this Mac's local time.
Those are the times the scheduler uses: the editor, the Local Host and the scheduler process all call
the same evaluator (`packages/shared/src/automation-rrule.ts`), and the stored `nextRunAt` is the first
of them.

- **Supported:** `FREQ` MINUTELY, HOURLY, DAILY, WEEKLY, MONTHLY, YEARLY; `INTERVAL`; `COUNT`; `UNTIL`
  (a date ends at the end of that day); `BYDAY` (with a signed ordinal such as `1FR` or `-1MO` for
  MONTHLY and YEARLY); `BYMONTHDAY` (negative counts from the month's end); `BYMONTH`; `BYHOUR`;
  `BYMINUTE`; `BYSECOND`; `BYSETPOS`; `WKST`; `DTSTART`. Without a `DTSTART` line the rule starts at the
  next whole minute after saving, so the first occurrence is a run still to come and `COUNT` counts only
  runs that happen. The RFC 5545 examples for these parts give the
  documented results (`packages/shared/test/automation-rrule.row1905.test.ts`). A day a month does not
  have (the 31st) is skipped, as the RFC says.
- **Refused by name, never ignored:** `SECONDLY`, `BYWEEKNO`, `BYYEARDAY`, `BYEASTER`, `RDATE`, `EXDATE`,
  `EXRULE`, `TZID`, a UTC (`Z`) `DTSTART`, `COUNT` together with `UNTIL`, an ordinal `BYDAY` with
  WEEKLY, and a rule with no upcoming run (for example `BYMONTH=2;BYMONTHDAY=30`). The editor shows the
  reason and does not save.
- **Stored** in `automations.rrule` (tasks migration `0020_automation_rrule_projects_run_state`) as the
  normalized text including its `DTSTART` (the time of saving when none was given), with `cron_expr`
  empty. `computeAutomationNextRunAt` follows the rule; catch-up, retry and the upcoming-runs report (and
  therefore Wake for scheduled tasks) use it like any schedule. A rule whose `COUNT` or `UNTIL` is used
  up completes the task when its last run is dispatched.
- Editing the rule recomputes the next run from now; choosing **On a schedule** again requires a cron
  or repeat setting (`Choose a repeat setting or cron schedule to leave the recurrence rule.`).
- The agent's `CronCreate` tools keep their existing schedule fields; the rule is a user choice made in
  the editor (`rrule` is accepted by the Host's automation create and update requests).

## Several projects (ledger row 1908)

A standalone scheduled task (not bound to one chat, a runner, an agent profile or an idle-time
condition) can run in more than one project. **Also run in these projects** (Settings tab, below the
prompt) lists the other projects open in the window; the task's own project is always first. At most
`AUTOMATION_MAX_PROJECTS` (8) projects including the first. Identities stay apart: a project is
`workspaceIdentity?.trim() || workspacePath`, so a remote project with the same path is another project.

- **Stored** in `automations.extra_projects` (JSON list of `{workspacePath, workspaceIdentity?}`).
  The repository refuses relative local paths, a bound task, a runner target, an agent profile and an
  idle-time task with a precise error.
- **Running:** the ordinary dispatch starts the task in the first project (unchanged: model, mode, outcome
  tracking, Mac kept awake). Right after, `fanOutProjectRuns` (`packages/desktop/src/host/cronProjectRuns.ts`)
  starts one more task per extra project, in that project's workspace through that workspace's task
  service, with the same prompt, mode and model, under the trace id `<runId>:project:<key>`. Each task is
  unread when it ends, like the first. A project whose Host is not connected, or whose task cannot start,
  fails alone (`failed_to_dispatch` with the reason); the others still run.
- **Run history:** each project is a row of `automation_run_projects` (run, project key, session, outcome,
  error). `listAutomationRuns` attaches them as `projects`, and the History tab lists one line per
  project under the run's status: project name, result (In progress, Succeeded, Failure, Stopped, Not
  started) and **Open** for that project's session (in that project's workspace). Deleting a run, or
  pruning old runs, removes its project rows.
- The run's own status is still the first project's outcome; the per-project lines are where the other
  projects' results appear.

## Base branch (ledger row 3219)

A standalone scheduled task can name an optional **base branch** (a local branch, tag or `origin/...` ref of
its project's repository). Absent means today's behaviour: every run starts in the project folder itself.

- **Stored** in `automations.base_branch` (migration `0025_automation_base_branch`, nullable). Existing rows
  keep `NULL`. A branch is 1 to 200 characters with no whitespace, control characters, `..`, `~`, `^`, `:`, `?`,
  `*`, `[`, `\` or leading `-`; the repository refuses anything else with a precise error. It cannot be set on a
  task bound to a chat (a bound task keeps its own folder), a runner target or an idle-time task.
- **Running:** before the new task is created, the Host makes a separate worktree of the project's repository
  from that base ref (the same `gitWorktreeService.create` that app-control isolated tasks use, titled
  `Scheduled: <task title>`) and starts the task inside that worktree. The project folder, its branch and its
  uncommitted changes are never touched. If the ref does not exist or the project is not a Git repository, the
  run fails to dispatch with that reason and starts nothing in the project folder.
- **Phone:** the scheduled-task form on a paired phone (row 3219) has a **Base branch** text field next to the
  project and model pickers; it travels as `baseBranch` on create and update (`""` clears it) and is shown in
  the list. Main validates the text with the same rule before relaying it.

## Run history: Mark all as read and Archive all (ledger row 1911)

The History tab has **Mark all as read** and **Archive all**. A run is *finished* when nothing is left to
wait for (a skipped run, a run that failed to dispatch, or a dispatched run whose task ended); only
finished runs are touched, and a run still going is left as it is.

- **Mark all as read** sets `read_at` on every finished, unarchived run of the task in one statement
  (`AutomationRepo.markRunsRead`); unread finished runs show a dot, and the bar above the table says "N
  unread runs" or "All finished runs are read". It returns how many changed and says so.
- **Archive all** sets `archived_at` (and `read_at` when unset) on every finished run in one statement
  (`archiveEligibleRuns`). Archived runs leave the list; **Show archived** lists them again with an
  Archived tag, and **Restore archived** brings them all back. Runs still going stay in the list and
  can be archived after they end.
- Both are scoped to the task and to the workspace scope of the request (a request for another
  workspace changes nothing). Service methods: `markAutomationRunsRead`, `archiveAutomationRuns`,
  `unarchiveAutomationRuns`.

## Scheduled task details (ledger row 1781)

The task's page (Automations → the task) has **Run now**, **Pause/Resume** (Active/Paused), **Edit**, a
**History** tab and a **Settings** tab.

- **Skipped runs and their reasons.** The history lists skipped runs with their reason, stored as
  `automation_runs.skip_kind` plus the sentence in `error`: *asleep* ("Missed: this Mac was asleep or
  Orvlet was closed"), *remote*, *expired*, **previous run still going** ("Skipped: the previous run is
  still going") and **concurrency limit** ("Skipped: too many scheduled runs were already going (limit 3
  at a time)"). When a recurring task's time comes and one of its runs is still marked running, or
  `AUTOMATION_MAX_CONCURRENT_RUNS` (3) scheduled runs are going, the scheduler records a skipped run
  with that reason and computes the next time from now (`decideOverlapSkip`, applied in the scheduler
  before it claims the run). A one-time task is not skipped (it has no later occurrence), and Run now is
  never skipped. A run that is not skipped links to its session (**Go to session**).
- **Saved approvals.** The Settings tab lists the project's "Always allow in this project" approvals (the
  `allow` rules, `specs/tool-approvals.md`) with **Revoke**, which stores the rules again without that
  one under the same digest check as Settings → Permission rules. The rules belong to the project, not
  to the task, so the page says they apply to the project's other tasks too.
- **Manual trigger.** The **Trigger** menu has **Manual (Run now only)**: no schedule at all
  (`automations.manual_only`, empty cron, no next run); the scheduler never claims it and **Run now**
  starts it. Switching a scheduled task to manual keeps its history; switching back needs a schedule.
- **Prompt as SKILL.md.** The prompt is kept in `~/.orvlet/scheduled-tasks/<automationId>/SKILL.md`
  (skill-style frontmatter `name`/`description`, then the prompt as the body; folder mode 0700, file
  mode 0600, written atomically). The Settings tab shows the path. **The file wins at run time**: the
  scheduler and Run now send the file's text (`resolveAutomationRunPrompt`), so editing it in any
  editor takes effect at the next run, and the page shows the edited text. The editor sends the prompt
  only when you changed it, so saving other fields never writes an older text over a file edited elsewhere. A saved prompt (the editor,
  or the agent's `CronUpdate`) writes the file and the database mirror; without the file the stored
  prompt runs. A short note appended to each run tells the running task where its instructions live so
  it can update that file (changing a file outside the project still asks for approval like any edit).
  Deleting the task removes its folder; an id that is not a generated automation id is refused.

Tests: `packages/services/test/automationScheduling.row1781.test.ts` (migration 0020, rules and next runs,
manual-only, projects and per-project results, bulk read/archive, skip kinds and overlap rules, SKILL.md),
`packages/shared/test/automation-rrule.row1905.test.ts`, `packages/ui/test/automationScheduleDetails.test.tsx`
(model and components in jsdom), `tests/cron-project-runs.row1908.test.ts` (fan-out).

## Interface

- Editor, below the schedule: **When a run is missed** (select with the three labels above) and
  the sentence about the Mac being awake.
- Run history: a `skipped` row shows "Missed" with the reason as its tooltip; a run that started
  more than 5 minutes after its scheduled time shows "Caught up" next to its time.
- List and editor: the "Missed at <time>" notice with **Run now** and **Dismiss** for `ask`. In a
  list row it replaces the prompt summary (the row height is fixed), outside the truncated
  schedule chip; its buttons act without opening the editor. The editor reads the marker from the
  Automations store, so a refreshed marker never resets the form.
- Freshness: the scheduler changes automations without telling the renderer, so while the
  Automations page is shown the list is re-read when the window becomes visible or focused and every
  20 seconds (local IPC only), besides after every action (create, update, Dismiss, Run now, …).
- Status filter bar: **Clear finished** (ledger row 2442) appears while at least one task is
  completed or failed. One confirmation states the count, then every completed or failed task is
  deleted; active and paused tasks are untouched (`selectFinishedAutomations`).

## Verification

- `packages/ui/test/wave7Accessibility.test.ts`: the list card's compact missed notice (name,
  buttons, axe).
- `packages/services/test/automationCatchUp.test.ts`: the three policies, one-shot handling, the
  grace window, retries never missed, next run from now, DST (spring forward, fall back) for cron
  and daily rules with `TZ=America/New_York`, minute rules keeping elapsed spacing, `ask` marking
  the latest missed occurrence, and migration `0009` (create/update round-trip, `missedRunAt` set
  by `ask` and moved by a later miss, cleared by Dismiss and by a dispatched run, invalid policies
  refused). `tests/released-migration-checksums.test.ts` pins `0009_automation_catch_up`.
- `packages/services/test/automationCatchUpLongGap.test.ts`: an every-minute schedule missed for
  two weeks and an hourly one missed for a year still resolve to the most recent missed
  occurrence, quickly (the search starts near now instead of walking every occurrence).
- `tests/desktop-scheduler-runtime.test.ts`: the real scheduler with `skip`, `ask`, the default
  catch-up (one run for the latest missed occurrence, and exactly one `scheduler-catch-up-started`
  notice for it), a monthly occurrence missed 23 days ago skipped with the expired reason, and a
  remote Host that is not connected.
- `tests/scheduled-catch-up-row1745.test.ts`: the seven-day window (a daily task asleep ten days runs
  once for today's time; a monthly or one-shot time older than seven days is discarded; `skip` and the
  grace period unchanged), the notification text, Main's relay of the scheduler message, and the
  notification itself (Electron stand-in) following the Task finished level and the app lock.
- `tests/wake-scheduler.test.ts`: repeated local times (New York's hour, Lord Howe's 30 minutes),
  `pmset -g sched` parsing, a timed-out request reported as possibly partial and reconciled on the
  next click; upcoming runs (recurring schedules followed, horizon, disabled
  and past runs skipped, a non-advancing schedule stopped), the pmset date and script (cancels first,
  prompt quoting), the controller with a fake privileged runner (restoring saved wakes and new
  upcoming runs never ask; only Schedule wakes and Remove wakes run it, once; saved wakes cancelled;
  per-command results with a partial success kept exactly, cancelled, timed-out and failed dialogs
  change nothing, the lead time above the dialog timeout, the repeated DST hour skipped), and the
  settings schema.
- `tests/wake-scheduler-real-pmset.test.ts` (macOS, never as root): the same functions against this
  Mac's real `/usr/bin/pmset` and `/usr/bin/osascript` without administrator rights. Real pmset
  parses every date Orvlet writes (it checks the date before root: a good date exits 1 "must be run
  as root", a bad one 70), the AppleScript Orvlet builds (with only `with administrator privileges`
  removed) compiles and returns one `fail:` tag per command, the same quoting yields `ok:` tags when
  the command succeeds, a real `-128` is "cancelled", `pmset -g sched` is read and parsed, and the
  controller records every refusal and leaves the power schedule unchanged.
- `scripts/verify-wake-scheduler-real-app.row29.mjs` (real source desktop, isolated profile): a daily
  automation made in the Automations UI reaches the Settings row as upcoming runs; Schedule wakes runs
  one osascript whose script asks for administrator rights once and sets a pmset wake a minute before
  each run. The fixture removes only the elevation clause inside Main (no dialog, no password; it
  first proves the wrapper is in effect with a read-only probe), so real pmset refuses and the row
  says so. After a restart a saved wake the real schedule does not list is dropped by Remove wakes
  with no osascript run.
- Owner check (administrator password and a real sleep; `scripts/owner-wake-check.row29.sh` prints
  the steps and writes a receipt): schedule a task a few minutes ahead, click Schedule wakes, enter
  the password, put the Mac to sleep, and see it wake and run on time. The pass decision
  (`scripts/owner-wake-check.row29.py`, tested by `tests/owner-wake-check-row29.test.ts` with
  synthetic pmset logs and this Mac's real log and kernel times) fails closed. It passes only when
  all of these hold: a Sleep line after the owner pressed Enter and at least a minute before the
  armed wake; the **first** wake after that sleep is within 30 seconds before to 2 minutes after the
  armed time; that wake's reason is on an allowlist: after the `Using AC/BATT …` suffix is removed it
  consists only of real-time-clock alarm tokens (`rtc`, `EC.RTC`, `Alarm`, as in `rtc/Alarm` or
  `RTC (Alarm)/`) and names `rtc` at least once; exactly the scheduled occurrence has a `schedule`
  run that was dispatched to a session, created after that wake, no more than 5 minutes after its
  time (so it is not a catch-up, which the history shows as "Caught up"), with no Sleep line between
  the wake and the run; no skipped (missed) run exists for that occurrence; and the kernel's own
  record of the last sleep and wake (`sysctl kern.sleeptime kern.waketime`, read after the wait,
  independent of the pmset log's text format) agrees with the log: the last sleep is after the Enter
  press and matches a parsed Sleep line within 60 seconds, and the last wake is not before the
  credited wake and matches a parsed Wake or DarkWake line within 30 seconds. A wake reason that
  names a user or hardware source (lid, `EC.LidOpen`, clamshell, `UserActivity`, power button,
  `PWRB`, HID, `HIDActivity`, keyboard, `EC.Key`, trackpad, mouse, USB) fails, as does a maintenance
  or sleep-service wake and a kernel record of no sleep after the Enter press. These are reported as
  inconclusive, never as a pass, for the controller to review the raw lines: a reason with any token
  outside the allowlist that names no user source (for example `rtc/Alarm smc.70070000`), a reason
  without `rtc`, kernel times that were not recorded or disagree with the log, and a log with no
  Sleep or Wake line in a recognized format while the kernel shows a sleep after the Enter press and
  a wake at the armed time. The script keeps the whole `pmset -g log` since its start, `pmset -g
  stats` and the IOPMrootDomain wake type before and after for that review. A dry run never passes.
- `tests/desktop-scheduled-run-keep-awake.test.ts`: the keep-awake state per run, per Host and the
  six-hour cap.
- Real app: a schedule set one minute ahead fires and its run links to the new task.
- `tests/automation-target-task-delivery.test.ts`: a run for an automation bound to an existing
  task resumes that task, applies the run's configuration and delivers the prompt into it under the
  run's trace ID without creating a task, while an unbound run creates a new one.
  `tests/desktop-scheduler-runtime.test.ts` checks that the real scheduler's dispatch request carries
  the binding.
- `tests/agent-cron-tools.test.ts`: schedules the model creates. CronCreate, CronList, CronUpdate
  and CronDelete run through the real tool executor, the agent's protocol automation port, the Host
  handler for the `automation/*` requests (`packages/services/src/orvlet-agent/
  automationProtocolRequests.ts`, the same function `orvletAgentService` wires to each agent
  process) and `AutomationService` over a temporary `tasks-index.sqlite`. It checks the stored row
  (workspace, prompt, bound session), update and delete, that create, update and delete ask the
  user while list does not, a relative delay becoming a one-shot schedule, and the refusal of a
  second schedule inside a session that already belongs to one.
- `tests/agent-data-self-scheduled-run.test.ts`: a schedule a custom agent creates for its own next
  run, from the approved CronCreate through the real scheduler code's claim and dispatch to the
  run delivered into the bound task in a new agent process, which reads the agent's private data
  (specs/agent-data.md, "A self-scheduled run reads the agent's data").

## Agent tools (CronCreate, CronList, CronUpdate, CronDelete)

The agent's tools send `automation/create`, `automation/list`, `automation/update`,
`automation/delete` and `automation/checkTaskBinding` to the Host of its workspace. The Host
answers them with `handleAutomationProtocolRequest` (`automationProtocolRequests.ts`), which applies
them to the agent process's workspace through `AutomationService`, the single owner of stored
automations. Invalid params answer `-32602`; service failures answer `-32603` with the service's
message, which the model sees as the tool error.

## A scheduled run reads current state

A scheduled run delivers its prompt into a task whose history already holds earlier messages and
tool results, often hours old. A model can answer the prompt from that history instead of looking
again, and report a value that has since changed (an AgentData entry another task updated, a file,
an external system). So a turn admitted with an automation identity (`automationId`, from the
Host's delivery or the automation input id) gets one system reminder (source `scheduled_run`,
current turn, provider visible, added before the prompt like the date-change reminder):

> This message is a scheduled run, delivered later than the earlier messages in this conversation.
> Stored state may have changed since then (your AgentData values, files, other systems). Read the
> current values with your tools before reporting them; do not repeat values from earlier messages
> or tool results.

A user's own turn never gets it. Nothing else about the run changes: the prompt text, tool
offers, approvals, Cron-tool refusal and run history stay as they are. Owner:
`apps/orvlet-cli/packages/core/src/runtime/methods/turn-command-reminders.ts`.
Verification: `tests/agent-data-self-scheduled-run.test.ts` (the scheduled run's request carries the
reminder, the user's turn does not) and the opt-in real-model gate
`tests/agent-data-self-scheduled-run-real-model.test.ts`, which changes the stored value between the
two runs and requires the scheduled run to read and report the changed value through AgentData get.

## Provider-facing scheduling guidance

CronCreate sends its parameter descriptions and its usage guidance together in the same provider
request. Describe a rule once when the unchanged parameter schema already carries it: local-time
cron fields and examples, exact host-clock relative delays, the interval unit/range/pair, and the
complete final-work prompt. Usage guidance must retain the unique absolute-date and interval
examples, explicit one-shot recurrence/maxRuns choices, user scheduling intent, persistent history,
exact times without jitter, session workspace binding, and the verbatim schedule phrase in the title.
The scheduled prompt still cannot create or configure another automation or call CronCreate.

This is a prose deduplication within the existing Core tool registration. AutomationService and the
scheduler keep their existing ownership, admission, approvals, validators, persistence and clocks.
CronUpdate and every parameter schema stay unchanged. The full prompt profile still includes all
registered tools, bundled plugin profiles and skill metadata; no content is dropped to fit a budget.
The original fork safety check must pass unchanged at 55% of the 64k, 96k and 128k windows, including
its strict 140,800-character calibration bound. Existing agent-cron and schedule controls retain all
of their assertions. A source-only serialized-length calculation does not qualify that check.


## Scheduled run context (row 3242)

The editor persists `contextMode`: `new-task-every-run`, `one-continuing-task`, or
`fresh-provider-session-every-run-in-one-task`. Omitted fields on old-client edits preserve
stored policy and binding. Legacy rows infer only the old delivery policy (a bound task
continues, an unbound task is new per run); no goal policy is inferred.

AutomationRepo is the single owner of policy and first-task binding. Local Host dispatch
rereads these fields under `workspaceIdentity?.trim() || workspacePath`; Main owns neither.
A revision token fences a pending first-task bind against edits, moves, deletion and recreation.
A durable operation reserves the task identity before effects. The owner
receipt determines acceptance/rejection; it does not establish a successful run. AutomationRepo
binds the first successful run only in its terminal-outcome transaction, under its revision fence. Recovery uses the same task and prompt IDs, as specified below. A deleted bound task fails instead of creating a replacement.
Mode changes are refused after binding; creating a separate schedule is the explicit way to
start another task. Agent profiles/research follow-ups, runners, idle-time tasks and multiple
projects retain their existing restrictions and cannot opt into stable modes.

Fresh mode is a validated sendText option. Its prompt is literal input (no slash-command dispatch
or composer expansion), so every accepted run reaches the regular-turn context boundary. CommandInbox remains the admission owner. It
refuses external agents, goals of any status, pending input and in-flight work; it never
interrupts, joins, clears a queue or changes a goal. The Core reservation is acquired before
the durable context transition. The existing persisted compaction boundary stores a constant
fresh-session marker without a summary or preserved tail. Visible conversation/run history
remains; hydration and provider switching cannot replay pre-boundary messages. The runtime
keeps the canonical system prefix and resets file-read/cache observations, not permissions,
agent profile or task budgets. Current project/system instructions remain authoritative.
No provider request is made to summarize old content. Unsupported peers reject the option;
it is never stripped by compatibility retries. Goal handling is explicitly refusal: the user
must remove the goal before a fresh scheduled run can be admitted.

Validation uses disposable SQLite stores and synthetic task/runtime peers only. Required
proofs include two runs per mode, competing binding, restart, stale edits/project scope,
delete/recreate, deleted task, sentinel exclusion across provider switch/restart and
queued/in-flight refusal. Real provider, Electron and offline acceptance remain separate gates.

### Durable stable-mode delivery and recovery (row 3242 correction)

This supersedes the earlier post-ACK binding-only candidate. The historical 27-file bundle is
retained unchanged in the first receipt directory. No shared transaction across the tasks index
and session store is claimed. Instead, the owners use durable idempotent phases:

1. AutomationRepo reserves an operation under BEGIN IMMEDIATE: schedule incarnation and revision,
   exact run ID, workspace key/path/remote identity and remote session ID, provisional task ID,
   stable task-reservation token, prompt command ID, and frozen prompt/model/mode/context choice.
   One unresolved operation per schedule is allowed. A different contender refuses before task
   creation or provider effects. The same operation can reconcile using its original identifiers.
2. The session owner atomically creates the reserved session and its ownership/model entries via
   createSessionWithEntries. Existing sessions must match the reservation and workspace; a missing
   already-bound task is never recreated. Both cold and live tasks go through resumeSession, not
   readSession on an inactive runtime. A crash before/after creation therefore cannot change IDs.
3. AutomationRepo authorizes admission by checking incarnation/revision/workspace/tombstones and
   persists the admitting phase before sending. The existing session CommandInbox retains FIFO,
   lease and permission admission. Core refuses queue/in-flight conflicts and goals in fresh mode,
   reserves the turn, then awaits an owner-held durable admission receipt before enqueueing any
   execution. Literal scheduled input, prompt ID and frozen operation identity are retained.
4. The accepted owner receipt is a durable CommandInbox fact, including the original input ID.
   Duplicate delivery and commands/query consult it before transient settled facts. A crash after
   that write may interrupt execution; it can never authorize a second prompt/provider admission.
   Resumption returns the original admitted input and task, even when the send ACK was lost.
5. AutomationRepo records accepted delivery while retaining the provisional task. Only a successful
   terminal outcome binds that task in the existing run-outcome transaction. The fence
   prevents stale saves, moves, delete/recreate or tombstones from binding/resurrecting records.
   Failure after admission remains accepted/uncertain, never released for blind retry. A proven
   rejection before Core admission is terminal for that operation and permits a later run in the
   same provisional task. Transport/storage/query failures retain the unresolved operation.

Recovery first resumes the session through its owner and queries the original command. Accepted
facts finalize admission without resending; they never establish successful execution. An unknown command after synchronized owner lookup can
only be sent with the original command ID and a still-valid schedule authorization; the durable
Core receipt precedes all provider effects. Revision changes before authorization refuse effects;
edits after authorization cannot undo admitted work and still cannot pass a stale binding fence.
Scheduler recovery prioritizes an unresolved operation over new occurrences/catch-up/overlap and
uses its frozen run/prompt identity. There is no timeout that frees uncertain operations. Manual
failure handling must preserve the same unresolved operation for reconciliation.

Deterministic crash proofs must close/reopen actual SQLite owners and reconstruct actual
CommandInbox/Core/session-owner paths at reservation, task creation, durable prompt admission
and final binding boundaries. They must assert at most one task identity and admitted prompt,
including contention, lost ACK, cold resume, stale revision/move/recreation/tombstone refusal.

The owner admission receipt uses the existing `appendSessionEntryOnce` SQLite transaction,
including workspace/branch predicates. An insert conflict or ambiguous write cannot enqueue
execution. Core's reservation remains held through that write; an activation gate only prevents
duplicate live runtime construction and is not the durable schedule/admission authority.

Recovery retains the original trigger (manual/event versus scheduled). Uncertain work remains
claimed with a visible awaiting-receipt reason; it is not settled as a failed dispatch. Scheduled
success writes its original run receipt, once-only settlement marker and schedule counters in
AutomationRepo's transaction. A repeated result cannot increment the run count twice. The existing
manual settlement transaction remains idempotent and cannot consume the scheduled run allowance.

Acceptance and definitive rejection share one immutable owner receipt key. A rejection fence
(`fenceScheduledInput`) competes with admission in the same existing SQLite append-once
transaction; it never cancels accepted work. A stale/failed authorization cannot release an
admitting operation based on an earlier unknown query. Only reserved→rejected under the
repository transaction (no authorization issued), or the owner's winning terminal receipt,
permits release. The fence command has its own stable control ID and queries the original
prompt ID afterward; it creates no alternate input queue or provider call.

Scheduled input never adopts the foreground promotion lease used by queue promotion. Even an
otherwise empty foreign lease is busy for scheduled admission. Refused fresh runs may write a
terminal rejection receipt, but never an acceptance receipt, context cut, queue removal or goal
change. A refusal receipt is required before an admitting operation can be released.

An omitted automation mode means preserve the task/workspace's authoritative permission state;
it never means force Build. Reserved session creation leaves permission unspecified in that case,
and the scheduled send omits mode/plan overrides. Explicit submission overrides must exactly
match the frozen operation. Existing event triggers that require a new Ask-before-changes task
cannot opt into stable context modes.

Full access does not run unattended (`specs/dec-2026-audit-council-upgrades.md`, "No Full access in
an unattended turn"): the editor's Mode menu offers Ask before changes, Accept edits and Plan for a
new schedule; a schedule already saved in Full access keeps its stored mode, shows a warning under
the menu, and each of its runs is evaluated in Ask before changes with a notice in the run's task.
The same applies when a schedule leaves the mode unset and its task is in Full access.

### Accepted operation recovery and connection identity

An accepted stable-context operation remains discoverable until scheduler settlement commits in the
same repository transaction as its once-only run accounting. A lost Host reply after binding cannot
turn accepted work into a missed/skip/ask decision. Scheduled settlement increments the scheduled
allowance once; manual settlement increments only total runs. Replaying the original receipt never
readmits its prompt. A rejected operation can release the pending pointer immediately.

A task reservation binds the durable schedule incarnation, task/token and workspace identity, not a
transient remote logical-session ID. Each operation still freezes and validates its exact remote
route; unresolved operations cannot retarget on reconnect. Later operations on the same verified
owner may use a new logical session. Historical task markers containing the old route are compared
using the same durable fields without rewriting history or adopting another workspace identity.

Task creation, reuse, prompt admission and rejection share the same durable reservation comparison.
Admission receipts still store the complete original operation including its exact logical route;
a later connection cannot overwrite an earlier operation receipt.

### Host-owned scheduled receipt queries

Scheduled delivery receipt lookup uses the existing trusted Host connection facade for one
query and disposes that scope in finally. Each lookup retains its frozen workspace identity,
remote session, task and command IDs. A fresh scope per lookup prevents unrelated workspaces
from sharing a connection's query binding. The raw agent query trust guard remains intact.

The four scheduled delivery methods (prepare, query, admit and reject) are internal Host
operations, not renderer or server-client RPC. ServiceCollection refuses those exact task
channel calls after resolving per-connection overrides, for every transport. Direct internal
Host access and ordinary task calls/events remain unchanged. Query failures retain the
unresolved operation; they never create a replacement task or retry a prompt implicitly.

Run now from an unchanged existing editor validates required fields, model readiness and
workspace ownership, but does not save a new definition revision merely to run it. The
existing dirty-field/context-mode comparison decides whether a save is required; a newer
permission-mode ref must still be saved. Explicit Save and genuine edits retain their
revision fence. A proven rejected operation stays rejected; only a later explicit intent
may reuse its retained provisional task without duplicating it.

Applying an event-trigger prompt template is an explicit prompt edit. It marks the prompt
through the same dirty-field owner as typing, so Run now saves that new definition before
running. Baseline initialization and model-option hydration remain outside user edits.

### First successful run binding

Accepted admission and once-only dispatch accounting remain separate from successful execution.
The existing AutomationRepo terminal transaction first preserves the immutable effective run
outcome, then binds an accepted operation only when that outcome is succeeded. Binding validates
the saved revision, schedule incarnation, workspace, task reservation and tombstone fences.
An explicit or legacy target is never cleared or replaced. Failed or stopped first runs retain
their visible tasks and receipts but release their provisional reservation for a later task, only
when no other unresolved accepted/reserved operation still refers to it. Thus uncertainty cannot
authorize duplicate creation. A later successful operation in a shared provisional task may bind
it, but a failed task is never adopted as a permanent target solely because admission succeeded.
Old terminal events cannot rotate a newer reservation or release a newer manual claim.

While an unbound task has an accepted run without a known terminal result, a different operation
is refused even after dispatch accounting. Same-operation reconciliation remains available. This
prevents a later run from adopting a task before the first run's success or definitive failure.
Historical parallel operations remain conservatively reserved until their owner facts resolve;
no migration deletes their tasks, receipts or accepted work.
