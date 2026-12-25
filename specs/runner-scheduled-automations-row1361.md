# Scheduled automations on a user-owned runner (row 1361)

Builds on scheduled tasks (`specs/scheduled-tasks.md`), runner environments and runner tasks
(`specs/cloud-runner-sessions.md`, "Starting a runner task") and remote routines
(`specs/remote-scheduled-routines.md`). A desktop automation can name a **runner environment** the
user configured (`orvlet env add`, Settings → Environments): an SSH host or container the user owns.
At its time the Local Host starts one bounded runner task there over SSH, and the runner's own
`orvlet exec` runs the agent over stdio with the runner's own provider configuration. Nothing is
provisioned, bought or hosted: an environment that is missing, changed or unreachable is a failed
run with the reason, never a replacement.

## The setting

`OrvletAutomation.executionTarget` (`@orvlet/shared`, `automationExecutionTargetSchema`, strict):

```ts
{ kind: "runner"; environment: string; expectedIdentity: string; mode: "plan" | "build" | "edit"; maxMinutes: number }
```

- Chosen explicitly when the automation is created (Automations editor, **Runs on**: This Mac or one
  of the runner environments listed with their identity `user@host:port/dir`), stored in the column
  `automations.execution_target` (tasks migration `0018_automation_runner_target`), kept by every
  update, like `agentProfile`. `expectedIdentity` is the environment's identity shown to the user.
- `mode` is the runner exec mode; Full access is never offered (nobody is present, so anything that
  would ask is denied, exactly as for runner tasks and routines). `maxMinutes` 1–240, default 30.
- A runner target cannot be combined with a bound task (`targetTaskId`) or an agent profile, and the
  automation's workspace must be a local Git repository with a commit (the runner task snapshot).

## Ownership and durable job identity

- The scheduler still claims and settles runs. The **Local Host** owns the runner side of a run: it
  starts the runner task, records it, follows it and records the outcome.
- Run columns (same migration): `runner_identity` is written before anything is sent, then
  `runner_task_id` once the runner task exists. A run with a `runner_task_id` is owned by that runner
  task for good: a second dispatch of the same run id (a retry, a duplicate message) starts nothing
  and follows the recorded task.
- **Wrong host identity.** The task is started with `expectedIdentity`; when the stored environment
  now names another host, port, user or folder, `startRunnerTask` refuses before any SSH command
  (the run fails with "Runner environment … changed …"). SSH itself pins the host key
  (`StrictHostKeyChecking yes`); a changed key refuses before authentication. Reading a recorded task
  checks the recorded identity again (`readRunnerTask`), so a run is never followed on another host.
- **Stale claim.** The Host starts a runner task only for a run row that exists, has no outcome
  other than `running`, has no `runner_task_id` and no cancel request; anything else receives no
  command.

## Following, bounds, cancel and restart

- The Host polls the recorded task (`readRunnerTask`, every 5 seconds) until the runner reports it
  `finished` (exit code 0 → `succeeded`, otherwise `failed` with the stderr tail), `stopped`
  (`stopped`) or `missing` (`failed`). The run's last message is not copied into Orvlet.
- After `maxMinutes` the Host cancels the task and records `failed` "The run exceeded its time limit
  of N minutes."
- **Cancel** (run history, **Cancel** on a running runner run) records `cancel_requested_at` on the
  run. The Host, which owns the follow, sees it on its next poll, runs the cancel script on the runner
  (TERM to the task's process and its children, a `cancelled` marker) and records `stopped` with
  "Cancelled on this Mac." A cancel of a run that already ended changes nothing.
- **Restart.** When the Local Host starts, it reads every run still `running` that has runner
  columns. One with a `runner_task_id` is followed again from the runner's current state (it may
  have finished while the Mac was off); nothing is started again. One with only `runner_identity`
  (the Host stopped while submitting) is recorded `failed` "The Host stopped while starting this run
  on the runner; it was not started again." Its runner may have an orphaned task; it is not adopted.
- History shows the runner and task id ("On runner build: r-…"). Runs never replay an earlier turn:
  each run is one new runner task.

## Verification

- `packages/services/test/automationRunnerTarget.row1361.test.ts`: the setting's schema and
  refusals, migration `0018`, the stored target kept by updates, the run columns and the
  claim/ownership checks.
- `tests/runner-scheduled-automations-container.row1361.test.ts` (opt-in,
  `ORVLET_TEST_RUNNER_CONTAINER_IMAGE`, Colima): a Linux container with its own sshd and `runner`
  user, the built CLI, a scripted model on this Mac's loopback. Through the Host's runner dispatch
  code and a real tasks database: a scheduled run starts one runner task in build mode whose Write
  is denied (approvals apply), succeeds and records its task and identity; a duplicate dispatch
  starts nothing; a changed environment identity sends no command; a cancel stops a hanging run as
  `stopped`; a Host restart while a run is in flight follows the same runner task to its real
  outcome without starting another; a run interrupted while submitting is failed, not resubmitted.
