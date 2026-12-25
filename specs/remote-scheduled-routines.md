# Routines on a runner (self-hosted counterpart of cloud scheduled agents)

## Goal

Hosted agents offer "routines": prompts that run on a schedule on the vendor's machines, also when
the user's computer is off. Orvlet's scheduled tasks (`specs/scheduled-tasks.md`) run while this Mac
is awake. A **routine** runs on a runner the user owns (`specs/cloud-environment-profiles.md`), from
that machine's own scheduler, so it runs while this Mac sleeps. The runner's Orvlet CLI owns its
routines and their runs; this Mac only asks it over SSH. Nothing is hosted by Orvlet, and no
credential is copied: runs use the runner's own provider configuration.

This replaces a removed simulation whose dispatch was a timer that reported invented results.

## On the runner: `orvlet routines`

State under `~/.orvlet/routines/` of the runner user (written atomically, owned by these commands):

- `routines.json`: `{ version: 1, routines: [{ id, name, cron, prompt, cwd, mode, timeoutMinutes,
  env, enabled, createdAt, lastScheduledFor?, selectedModel?, createRequestKey? }] }`. `id` is `rt-`
  and 12 hexadecimal characters. The optional model and admission key are used by agent-created
  routines; old version-1 records without them remain valid.
- `runs/<routine id>/<run id>/`: `record.json` (`{ runId, routineId, scheduledFor, trigger:
  "schedule" | "manual", caughtUp, startedAt, finishedAt?, status: "running" | "succeeded" |
  "failed" | "timed_out" | "cancelled" | "skipped", exitCode?, sessionId?, reason?, host?, user?,
  cwd?, pid? }`), `events.jsonl`, `last-message.txt`, `stderr.log`, and `cancel-request.json` once
  a cancel was asked for. The newest 50 runs per routine are kept.

```text
orvlet routines add --name <name> --cron "<m h dom mon dow>" [--cwd <dir>] [--mode plan|build|edit]
    [--timeout-minutes <n>] [--env NAME=value]... <prompt | ->
orvlet routines list [--json]
orvlet routines remove <id>
orvlet routines enable <id> | disable <id>
orvlet routines run <id> [--detach]
orvlet routines cancel <id> [<run id>]
orvlet routines runs [<id>] [--json]
orvlet routines tick [--now <ISO time>]
orvlet routines cron install | remove | status
```

- **Schedule.** Standard five-field cron in the runner's local time: numbers, `*`, lists, ranges and
  steps (`*/15`, `1-5`, `0,30`); day of month and day of week combine as in cron (either matches
  when both are restricted); `7` is Sunday. An invalid expression is refused when the routine is
  added. Parsing and "next run" are a pure function (`packages/shared/src/cron-schedule.ts`).
- **Clock changes (daylight saving time).** As in cron, a routine whose minute and hour fields both
  name fixed values (neither starts with `*`, for example `30 2 * * *`) is a fixed-time routine: a
  local time that occurs twice when the clocks go back runs once, at its first occurrence, and a
  local time that the clocks skip when they go forward runs at the first minute after the change
  (`30 2 * * *` runs at 03:00 on that day). A routine whose minute or hour field starts with `*`
  follows the clock: it runs in both copies of a repeated hour and has no runs in a skipped hour.
  Only changes of less than three hours are treated this way; every routine follows a larger change
  of the zone's offset like the clock (local times it skips are not run, times it repeats run
  again). "Next run" is always later than the time it is computed for, also inside a repeated hour.
  "Next run" and the catch-up occurrence are the runs that per-minute ticks would start, also where
  the repeated or skipped period crosses an hour boundary or is longer than an hour (Pacific/Chatham
  repeats and skips 02:45-03:44; Antarctica/Troll changes by two hours): the search for them skips
  months, days and hours on the wall clock of the current offset and reads the local time again at
  each clock change, so it never passes the second copy of an earlier hour or a named minute right
  after a change.
- **Mode.** `plan`, `build` (default) or `edit`, exactly as for `orvlet exec`: anything that would
  ask is denied. Full access is not available for routines, because nobody is present when they run.
- **tick** evaluates each enabled routine: the most recent occurrence after `lastScheduledFor` (or
  after `createdAt`) and not later than now is due. A due routine starts one run (detached
  `orvlet routines run <id> --scheduled-for <time>`), `lastScheduledFor` moves to that occurrence,
  and a run that starts more than 5 minutes late is marked `caughtUp` ("Caught up"); older missed
  occurrences are not run one by one. While a routine's previous run still holds its lock, a due
  occurrence is recorded as `skipped` with "The previous run was still running." `--now` evaluates
  the schedule as of another time (tests, replays). tick itself never calls a model and exits
  quickly. tick also marks a run whose record says `running` but whose lock no longer has a live
  holder as `failed` with "The run ended without recording a result (the machine restarted or
  the process was killed)." It reads the record again after finding the lock free and changes it
  only if it still says `running`, so a run that finishes while tick checks keeps its own result
  (a run writes its result before it releases its lock).
- **Locks** (`runs/<id>/run.lock`, `tick.lock` for the routines file, `cron.lock` for the crontab)
  hold `{ pid, startedAt, nonce }`, the process id, that process's start time and a random value
  that tells apart two locks of one process. A lock is written to a temporary file and published
  with `link()`, which fails when the lock exists, so a lock never appears empty or half written. A
  holder is live only when a process with that id exists and started within 3 seconds of
  `startedAt` (read with `ps -o etime=`), so a reused process id does not keep a dead lock. An
  empty lock file (from an older version, which wrote after creating) is dead once it is more than
  5 seconds old; unreadable content is dead. A dead lock is removed only by the holder of
  `<lock>.takeover` (itself such a lock; a dead one is removed the same way), which checks under it
  that the lock still holds what it read, moves it aside, checks the moved content again and puts it
  back with `link()` if it changed; `link()` never replaces a newer lock. The lock is then taken
  like a new one, so of any number of takers exactly one gets it. All file access is asynchronous.
- **run** starts `orvlet exec --cwd <cwd> --mode <mode> [--model <provider>/<model>] --json -o
  last-message.txt -` with the
  prompt on standard input and the routine's variables in its environment, and stops it after `timeoutMinutes` (default 60, at most 1,440): `timed_out`.
  `--detach` returns at once with the run id.
- **Execution destination.** A run record names exactly where the run executed: `host` (the runner's
  host name), `user` (the runner user), `cwd` (the routine's folder, where `orvlet exec` ran) and,
  while it runs, `pid` (the `orvlet routines run` process that holds the run lock; dropped from the
  finished record). `runs` prints them as `at <user>@<host>:<cwd>` under each run. Records written by
  older versions have none of these and stay valid.
- **cancel** stops the running run of a routine (`<run id>` picks one; without it, the run that
  is running). It writes `cancel-request.json` into the run folder, sends SIGTERM to the process
  named by the run lock, and only when that lock has a live holder whose process id matches the
  record (so a stale record is never "cancelled" and a reused process id is never signalled). The
  run process stops its `orvlet exec` child (SIGTERM, SIGKILL after 5 seconds) and writes its
  record: `cancelled` with "Cancelled with orvlet routines cancel." when the request file exists,
  otherwise `failed` with "Stopped by a termination signal before it finished (the machine shut
  down or the process was killed)." — a shutdown that reaches the run process gives a result
  instead of a record left at `running`. `cancel` waits up to 15 seconds for the result and prints
  "Cancelled <run id> of <id>."; if the run is still stopping it says so and exits 0. "No run of
  <id> is running.", "<run id> of <id> is not running." and "No run <run id> of <id>." exit 1; the
  run lock is released by the run process itself, so the next occurrence can start.
- **cron install** adds exactly one line to the runner user's crontab, marked
  `# orvlet-routines`: `* * * * * <this orvlet> routines tick >/dev/null 2>&1` (absolute paths of the
  running CLI, single-quoted, `%` written as `\%` because cron turns `%` into a newline; a path,
  argument or variable containing a line break, or a variable name that is not a shell name, is
  refused: "Cannot write the crontab line: … contains a line break."), keeping
  every other line; `remove` removes only that line; `status` says whether it is there. Only a line
  that ends with ` # orvlet-routines` counts as ours, so a user line that merely mentions the words
  is kept. Reading and writing the crontab happen under `cron.lock`, so two installs cannot lose each
  other's changes. The `crontab` program on `PATH` is used; nothing else on the runner is changed.
  `crontab -l` is started without an input pipe, and a `crontab` that exits before reading its
  input (Linux cron's `crontab -l` exits at once when there is no crontab yet) is judged by its exit
  status, never by an unhandled write error that would end the command and leave `cron.lock` behind. Users
  who prefer systemd or launchd run `orvlet routines tick` every minute from their own unit instead.

## Owner, pause, duplicates and runner loss (row 793)

- **Owner.** The user chooses where a routine runs when creating it: `orvlet routines add` on the
  machine that should own it (its own crontab), or `orvlet env routine add <environment>` from this
  Mac for a runner environment. The owner's scheduler is the only one that starts its runs; this Mac
  keeps no copy, and nothing runs on a vendor's machines. The desktop's own scheduled tasks
  (`specs/scheduled-tasks.md`) are the local-Host owner; they are separate records.
- **Once at its time.** A tick starts an occurrence only when it is due and moves `lastScheduledFor`
  to it under `tick.lock`, so any number of ticks for the same minute (a duplicated crontab line,
  cron plus a manual `tick`, two ticks at once) start exactly one run. A second tick prints nothing
  for that routine. On the night the clocks go back, a fixed-time routine in the repeated hour still
  runs once (see "Clock changes"); on the night they go forward it is not lost.
- **Pause and resume.** `disable` pauses a routine: ticks skip it, `list` shows `disabled` and no
  next run. `enable` on a paused routine resumes it and records the resume time as its baseline
  (`lastScheduledFor`), so occurrences that fell while it was paused are never run, not even as one
  catch-up run; the first occurrence after resuming runs. Enabling a routine that is already enabled
  changes nothing. Changing a routine's cron expression (`CronUpdate`) records the same baseline, so
  an occurrence of the new expression that is already past is never run as a catch-up.
- **Offline and restarts.** While the runner is off, nothing runs; its next tick runs only the latest
  missed occurrence, marked `caughtUp` ("(caught up)" in `runs`). A run whose process ended without
  writing its result (the runner restarted or the process was killed) is marked `failed` with "The
  run ended without recording a result (the machine restarted or the process was killed)." by the
  next tick.
- **Runner loss.** When the runner cannot be reached, `orvlet env routine …` exits with 255 and says
  "Could not connect to the runner: <ssh's reason>"; nothing is changed or retried. The runner keeps
  its routines and runs; they are listed again once it is reachable.

## Agent-created routines from `orvlet serve`

A standalone ACP session started by `orvlet serve` can use the existing approval-gated `CronCreate`,
`CronList`, `CronUpdate` and `CronDelete` tools. These tools use the same runner `routines.json`
store and lock as the CLI commands; a session sees only entries whose stored `cwd` matches that
session's working directory. A schedule runs under the runner user's CLI and provider configuration.
The creating session's current `plan`, `build` or `edit` mode and selected `provider/model` are
stored with the routine (`auto` is saved as `build`). Full-access (`yolo`) mode is refused because
no one is present at run time.

For this interface, only recurring five-field cron expressions are accepted. Relative delays,
finite run counts and custom interval schedules are refused until the runner scheduler supports
those forms. The context's session, turn and tool-call identity is persisted as an opaque admission
key; replaying the same admitted `CronCreate` after a restart returns its existing routine rather
than creating another one. A separate invocation can create a separate routine, even when its
prompt and cron expression are the same.

Configured `orvlet serve` routines run without the automation management tools, so a scheduled
routine cannot recursively create or mutate schedules. Cron create/update/delete still pass through
the ACP tool permission broker and the server's signed run-grant API before the store is changed.

## From this Mac: `orvlet env routine`

```text
orvlet env routine add <environment> --name <name> --cron "<expr>" [--mode plan|build|edit]
    [--timeout-minutes <n>] <prompt | ->
orvlet env routine list | runs [<id>] | run-now <id> | cancel <id> [<run id>] | remove <id> | enable <id> | disable <id> <environment>
orvlet env routine schedule <environment> --install | --remove | --status
```

Each is one SSH connection that runs the runner's `<orvletCommand> routines …` in the environment's
folder and prints its answer; `add` passes the environment's variables as the routine's `--env`
values and sends the prompt on standard input. Answers are read from the runner every time; this
Mac keeps no copy that could drift. The runner's messages (for example an invalid cron expression)
are shown as they are.

## Verification

- `tests/cron-schedule.test.ts` (pure): fields, steps, ranges,
  lists, day-of-month/day-of-week semantics, Sunday as 0 and 7, invalid expressions, next occurrence
  and latest occurrence at or before a time across month ends.
- `tests/runner-routines.test.ts` (opt-in: `ORVLET_TEST_SSHD=1`, needs the built CLI): `orvlet env
  routine add` over SSH to the runner (the same Mac, scratch HOME), `list`, `tick --now` starting a
  due run whose scripted model on 127.0.0.1 answers, `runs` reporting `succeeded` with the final
  message and session id, a second tick at the same time starting nothing, a late tick marked caught
  up, a run still holding the lock making the next occurrence `skipped`, `disable`, `run-now`, a
  timeout, `remove`, and `schedule --install/--status/--remove` against a stand-in `crontab` program
  placed first on the runner's `PATH` (the test first checks that `crontab` resolves to the stand-in
  and otherwise skips this step, so the real crontab is never touched).
- The row-scoped adapter and headless ACP acceptance tests exercise workspace ownership, persisted
  admission identity, approval, signed-grant denial, disabled recursive tools on configured serve
  routines, and a real scheduler tick of an agent-created routine.
- `apps/orvlet-cli/packages/cli/test/routines-pause-resume.row793.test.ts`: resuming records the
  baseline, a tick after resuming runs none of the occurrences missed while paused, and a changed
  cron expression starts from the change time while a title change keeps the last occurrence.
- `tests/cron-schedule-dst.row793.test.ts` (pure, zones pinned per test: America/New_York,
  Australia/Lord_Howe for a 30-minute change, Pacific/Chatham for changes at 02:45 whose repeated
  and skipped periods cross an hour boundary, Antarctica/Troll for a two-hour change back and a
  catch-up across it, Pacific/Apia for its 24-hour change in 2011, UTC): a
  fixed-time routine runs once in a repeated hour and at the first minute after a skipped one; a `*`
  routine runs in both copies of a repeated hour and not in a skipped one; a change of three hours
  or more is followed like the clock; "next run" is always later than its starting time; per-minute
  "latest occurrence" ticks and the chain of "next run" values give the same runs.
- `apps/orvlet-cli/packages/cli/test/routines-tick-dst.row793.test.ts`: `runTick` called every
  minute across both New York clock-change nights records exactly one occurrence per day of
  `30 1 * * *` and `30 2 * * *` (the latter at 03:00 on the spring night), with the routine's run
  lock held so occurrences are recorded as `skipped` instead of starting a model; and a run that
  finishes while tick checks its lock keeps `succeeded` instead of being marked failed.
- `tests/runner-routines-acceptance.row793.test.ts` (opt-in: `ORVLET_TEST_SSHD=1`, needs the built
  CLI): over the unprivileged sshd runner, a routine set for the next minute fires once from
  wall-clock `routines tick` calls (no `--now`; two ticks per round, every 8 seconds) with
  `scheduledFor` equal to that minute and not caught up, while a routine paused before the minute and
  resumed after it never runs and shows the next day as its next run; with the runner's sshd stopped,
  `env routine list` and `runs` exit 255 with "Could not connect to the runner: …" and the routines are
  intact after it is back; a run whose process group is killed is recorded as `failed` with the
  restart reason by the next tick; a run started with `run-now` is stopped by `env routine cancel`
  from this Mac, recorded `cancelled` with its reason, its lock released and its `orvlet exec` child
  gone, while `cancel` with nothing running exits 1; every run record names the runner's host name,
  user and the environment folder as its destination, and the scripted model's only request for that
  prompt arrived from the runner's run. The real crontab daemon is not used (the ticks stand in for it).
- `tests/runner-routines-container.row793.test.ts` (opt-in: `ORVLET_TEST_RUNNER_CONTAINER_IMAGE`,
  for example built from `tests/support/container-daemons/runner.Dockerfile`; needs Docker and the
  built CLI): the runner is a separate Linux machine (`tests/support/containerRunner.ts`: its own
  sshd, cron daemon, `runner` user and Node.js, reached from this Mac only over SSH on 127.0.0.1).
  `env routine schedule --install` writes the crontab line, and no test step calls `routines tick`:
  the runner's real cron starts a routine once at its configured minute even with the line
  duplicated, a paused routine never runs, a run is cancelled from this Mac and its processes on the
  runner end, a reboot during a run is recorded `failed` by the next cron tick, and a powered-off
  runner is reported with exit 255 and, once it boots more than 5 minutes after its last missed
  occurrence, runs only that occurrence, marked caught up.
- `tests/agent-owned-routines-container-live.row1368.test.ts` (opt-in: the container image above
  plus `ORVLET_TEST_LLAMA_SERVER` and `ORVLET_TEST_LLAMA_MODEL`): `orvlet serve` on that runner,
  reached through an SSH tunnel; a real local model calls `CronCreate`, the approval is answered with
  the run's grant, the runner's cron runs the routine unattended with that model, and after a power
  cut over the next occurrence the occurrence is caught up once.
- `apps/orvlet-cli/packages/cli/test/routines-cancel.row793.test.ts`: `cancel` with no running
  run, with an unknown run id and with a record left at `running` whose lock has no live holder
  signals nothing and exits 1; a run record carries the destination fields.
