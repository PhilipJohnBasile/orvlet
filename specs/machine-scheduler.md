# Machine-aware scheduler for parallel agents

> **Status:** implemented (ledger row 2900). The queue view is on the Agents page, the runner in
> the Local Host, and the agent interface is `orvlet machine`. What is not run is recorded at the
> end of this file.

## Goal

Builds, app runs, GPU jobs and timed benchmarks from every agent go through one scheduler on this
Mac. The scheduler admits work by per-kind slots, the whole-machine cap and a live memory and swap
guard, admits the oldest waiting job first (aging makes the queue starvation-free), reports
dependency deadlocks instead of leaving them queued, runs a timed benchmark alone, and shows the
queue — running jobs, waiting jobs and the exact reason each waits — in the app.

The problem it removes is the one the Orvlet coordinator hit running 27 agents: several agents
started `tsc`, Electron and model runs at once, load reached 64, swap filled, and every run timed
out. A single queue that knows the machine's limits is the fix; "try harder" is not.

## Ownership

- **Local Host**: `packages/services/src/machine-scheduler/machineSchedulerRunner.ts` owns the
  jobs, the spawned process groups and the admission decisions. `machineSchedulerService.ts`
  exposes it to every window over the `machine-scheduler` channel.
- **Data folder**: `<data root>/machine-scheduler/`. `inbox/<job>.json` takes one validated request
  from any agent process; `cancel/<job>.json` asks the runner to stop a job; `state.json` is the
  runner's snapshot, replaced atomically after every change; `runner.lock` names the one host that
  runs this data folder's queue. A second Orvlet host that finds a live lock observes the same
  queue and never spawns a second runner.
- **Agents**: `orvlet machine run … -- <command>` writes one request and waits for the answer. The
  command starts nothing itself; the Local Host does. `orvlet machine status|wait|cancel` read the
  same state. The CLI is a light command: no agent runtime, provider or storage is loaded.
- **Pure policy**: `packages/shared/src/machine-scheduler.ts` is the plan. It reads no clock and
  starts no process; tests pin its decisions.

## Jobs

```ts
{ id, kind: "build" | "app" | "gpu" | "bench", label, agent, priority, argv, cwd?, memoryBytes,
  needs: string[], timeoutMs, createdAt, state }
```

- `argv` is executed directly, never through a shell; the runner uses its own process group so a
  timeout or cancel stops the whole tree.
- `agent` attributes every job in the queue; `priority` is `foreground`, `normal` or `background`.
- `memoryBytes` is the submitter's estimate, reserved before the job starts. Defaults per kind:
  build 6 GB, app 6 GB, GPU 16 GB, benchmark 24 GB; the guard also keeps 2 GB of headroom and never
  starts work below 8 GB available.
- `timeoutMs` defaults per kind (30 min build/GPU, 20 min app, 60 min benchmark); a job past it is
  killed and reported failed with the reason.
- Requests are bounded: at most 64 arguments of 4,096 characters, 96 GB of estimated memory, four
  hours, eight dependencies, 200 jobs in the queue.

## Slots and the memory and swap guard

- Slots by kind: **build 4, app 3, GPU 2, benchmark 1**, and at most **8 jobs** in total, so a Mac
  that can take more work takes it, but never more than it can hold.
- The memory reading is the coordinator's own lane rule: free + inactive + speculative pages of
  `vm_stat`, plus `vm.swapusage` (`machineMemoryProbe.ts`). Work starts only when at least 8 GB is
  available. Swap above 12 GB blocks new work while less than 48 GB is available — the machine is
  thrashing — and is tolerated above that, because high swap with plenty free is not pressure.
- Each admitted job reserves its estimate; a job that needs more than the remaining budget waits
  with the real numbers in its reason ("Needs 24 GB plus 2 GB headroom; 11 GB is free after the
  jobs already admitted."). The whole-machine cap and the per-kind slots are checked in the same
  pass, highest effective rank first, oldest first on a tie.
- **A timed benchmark runs alone**: it starts only when nothing else runs, and while it runs
  nothing else starts, so its numbers are comparable. Other work continues while the benchmark
  waits.

## Starvation-free ordering and deadlock detection

- Effective rank = the job's priority (foreground 3, normal 2, background 1) plus one rank per
  minute waited. A continuous stream of fresh foreground work therefore cannot keep an old job out:
  after three minutes the background job outranks every fresh one, and among equal ranks the oldest
  job goes first.
- A dependency graph that can never finish is reported as a deadlock instead of waiting silently: a
  dependency that is not in the queue, one that ended failed or cancelled, or a cycle. A cycle is
  written as "Waiting on each other: job_a → job_b → job_a." Every job marked that way is shown as
  deadlocked; it holds no slot and the user can remove it.
- A job that was running when Orvlet quit is reported failed ("Orvlet quit while this job was
  running."), never silently retried.

## What the user sees

Agents → **Machine queue**:
`packages/ui/src/agent-manager/AgentManagerMachineQueue.tsx`.

- A summary line: running, waiting and deadlocked counts (and when another window runs this queue).
- The memory line (available of total, swapped), the per-kind slots in use, and the guard's reason
  when work is paused.
- One row per running/waiting/deadlocked job: kind, label, agent, elapsed or waiting time, the
  plan's exact reason, and Cancel (Remove for a deadlocked job). Finished jobs are counted and can
  be cleared.
- The section re-reads the queue every two seconds while it is visible, and does not poll while the
  window is hidden.

## Limits and non-goals

- The queue schedules commands the agents submit; it does not intercept a `Bash` tool call or a
  terminal the user opens. An agent that does not use `orvlet machine` does not go through the
  queue.
- Estimates are estimates: the guard reserves the submitter's number, it does not measure the job's
  footprint while it runs. The memory sample is what the machine reports.
- There is no remote scheduling: jobs run on the Mac that runs the Local Host. A remote workspace's
  agents can submit to the Local Host's queue only from this Mac's data folder.
- The runner is one per data folder. Two Orvlet installs with different data folders would run two
  queues; the desktop's single data folder is the supported shape.
- Nothing is sent anywhere; the queue is local files and local processes.

## Files

- `packages/shared/src/machine-scheduler.ts` — kinds, limits, guard, plan, deadlocks, aging.
- `packages/shared/src/machine-scheduler-snapshot.ts` — the snapshot the UI and CLI read.
- `packages/shared/src/machine-scheduler-protocol.ts` — request/state schemas.
- `packages/shared/src/machine-scheduler-node.ts` — queue folder, inbox, cancel, state, runner lock.
- `packages/services/src/machine-scheduler/` — memory probe, runner, service.
- `packages/ui/src/agent-manager/AgentManagerMachineQueue.tsx`, `machineQueueModel.ts`.
- `apps/orvlet-cli/packages/cli/src/machine-command.ts` — `orvlet machine`.

## Executed

- `pnpm exec tsx --test packages/shared/test/machineScheduler.row2900.test.ts` — 11 pass.
- `pnpm exec tsx --test packages/services/test/machineSchedulerRunner.row2900.test.ts` — 10 pass
  (real temporary data folder, controllable spawn: slots, exit codes, timeout kill, cancel marker,
  deadlock, restart honesty, observer host, invalid request, clear finished).
- `pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/machineScheduler.row2900.test.ts` — 8 pass.
- `pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/machineQueue.row2900.test.ts`
  — 3 pass.
- Real Electron run: `tests/fixtures/machine-scheduler-real-app.row2900.mjs`, receipt under
  `docs/parity-workstreams/receipts/w85-20261030/2900/`. See the receipt for the exact run.

## Not run

- No timed benchmark was run through the queue on a real model; the benchmark's exclusivity is
  proven by the pure plan tests and by the runner's slot tests, not by a measured benchmark.
- No GPU job that loads model weights was submitted through the queue in the real app run; GPU
  admission shares the same plan and guard as the kinds that were run.
- Two Orvlet installs with two data folders (two queues) were not exercised; only the second-window
  observer path in the runner test.
