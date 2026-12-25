// Row 2900: the machine scheduler's pure decisions — slots, the memory and swap guard, aging
// (starvation-free ordering) and deadlock detection. Run:
// pnpm exec tsx --test packages/shared/test/machineScheduler.row2900.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  MACHINE_DEFAULT_LIMITS,
  findMachineDeadlocks,
  machineEffectiveRank,
  machineMemoryVerdict,
  planMachineJobs,
  type MachineJob,
  type MachineJobKind,
  type MachineMemorySample,
  type MachineSchedulerLimits,
} from "../src/machine-scheduler.ts";
import { buildMachineSchedulerSnapshot } from "../src/machine-scheduler-snapshot.ts";

const GIB = 1024 ** 3;

const limits = (overrides: Partial<MachineSchedulerLimits> = {}): MachineSchedulerLimits => ({
  ...MACHINE_DEFAULT_LIMITS,
  slots: { build: 2, app: 2, gpu: 2, bench: 1 },
  maxRunning: 8,
  headroomBytes: 1 * GIB,
  minAvailableBytes: 4 * GIB,
  swapLimitBytes: 8 * GIB,
  swapToleratedAvailableBytes: 32 * GIB,
  agingMs: 60_000,
  ...overrides,
});

const memory = (overrides: Partial<MachineMemorySample> = {}): MachineMemorySample => ({
  availableBytes: 100 * GIB,
  totalBytes: 128 * GIB,
  swapUsedBytes: 0,
  swapTotalBytes: 8 * GIB,
  sampledAt: 0,
  ...overrides,
});

let counter = 0;
const job = (overrides: Partial<MachineJob> = {}): MachineJob => {
  counter += 1;
  const kind: MachineJobKind = overrides.kind ?? "build";
  return {
    id: `job_test${String(counter).padStart(8, "0")}`,
    kind,
    label: `job ${counter}`,
    agent: "agent-a",
    priority: "normal",
    argv: ["true"],
    memoryBytes: 1 * GIB,
    needs: [],
    timeoutMs: 60_000,
    createdAt: 0,
    state: "queued",
    ...overrides,
  };
};

test("the memory guard keeps work off a Mac below the floor or thrashing, and admits it with room", () => {
  const configuration = limits();
  assert.equal(machineMemoryVerdict(undefined, configuration).ok, false);
  const low = machineMemoryVerdict(memory({ availableBytes: 3 * GIB }), configuration);
  assert.equal(low.ok, false);
  assert.match(low.ok ? "" : low.reason, /Waiting for memory/u);

  const thrashing = machineMemoryVerdict(memory({ availableBytes: 12 * GIB, swapUsedBytes: 9 * GIB }), configuration);
  assert.equal(thrashing.ok, false);
  assert.match(thrashing.ok ? "" : thrashing.reason, /swapping/u);

  // Plenty free with swap in use is allowed: the Mac is not under pressure.
  assert.equal(machineMemoryVerdict(memory({ availableBytes: 60 * GIB, swapUsedBytes: 9 * GIB }), configuration).ok, true);
});

test("per-kind slots cap admission and the waiting job says which slot it needs", () => {
  const plan = planMachineJobs({
    jobs: [job({ kind: "build" }), job({ kind: "build" }), job({ kind: "build" })],
    memory: memory(),
    limits: limits({ slots: { build: 2, app: 2, gpu: 2, bench: 1 } }),
    now: 0,
  });
  assert.equal(plan.start.length, 2);
  assert.equal(plan.wait.length, 1);
  assert.match(plan.wait[0]!.reason, /Waiting for a build slot: 2 of 2 are in use/u);
});

test("the whole-machine cap stops admission even when a kind's slots are free", () => {
  const plan = planMachineJobs({
    jobs: [job({ kind: "build" }), job({ kind: "gpu" })],
    memory: memory(),
    limits: limits({ maxRunning: 1 }),
    now: 0,
  });
  assert.equal(plan.start.length, 1);
  assert.match(plan.wait[0]!.reason, /Waiting for a machine slot: 1 of 1 jobs are running/u);
});

test("a timed benchmark starts only on an idle machine, and nothing starts beside it", () => {
  const runningBuild = job({ kind: "build", state: "running", startedAt: 0 });
  const bench = job({ kind: "bench", priority: "foreground" });
  const nextBuild = job({ kind: "build" });
  const busy = planMachineJobs({ jobs: [runningBuild, bench, nextBuild], memory: memory(), limits: limits(), now: 0 });
  assert.deepEqual(busy.start.map((entry) => entry.id), [nextBuild.id], "other work continues while the benchmark waits");
  assert.match(busy.wait.find((entry) => entry.id === bench.id)?.reason ?? "", /timed benchmark runs alone/u);

  const idle = planMachineJobs({ jobs: [bench, nextBuild], memory: memory(), limits: limits(), now: 0 });
  assert.deepEqual(idle.start.map((entry) => entry.kind), ["bench"]);
  assert.match(idle.wait.find((entry) => entry.id === nextBuild.id)?.reason ?? "", /benchmarks run alone/u);
});

test("memory is reserved per admitted job, so two large jobs cannot both be admitted on one budget", () => {
  const plan = planMachineJobs({
    jobs: [job({ memoryBytes: 6 * GIB }), job({ memoryBytes: 6 * GIB })],
    memory: memory({ availableBytes: 10 * GIB, totalBytes: 16 * GIB }),
    limits: limits({ minAvailableBytes: 2 * GIB, headroomBytes: 1 * GIB }),
    now: 0,
  });
  // Usable 8 GB; each job needs 7 GB, so only the first fits.
  assert.equal(plan.start.length, 1);
  assert.match(plan.wait[0]!.reason, /Needs 6.0 GB plus 1.0 GB headroom/u);
});

test("a job whose memory can never fit waits with the real numbers, not a silent queue", () => {
  const plan = planMachineJobs({
    jobs: [job({ kind: "bench", memoryBytes: 64 * GIB })],
    memory: memory({ availableBytes: 20 * GIB, totalBytes: 32 * GIB }),
    limits: limits({ minAvailableBytes: 2 * GIB, headroomBytes: 1 * GIB }),
    now: 0,
  });
  assert.equal(plan.start.length, 0);
  assert.match(plan.wait[0]!.reason, /Needs 64 GB/u);
});

test("aging makes an old background job outrank a stream of fresh foreground work (starvation-free)", () => {
  const configuration = limits({ slots: { build: 1, app: 1, gpu: 1, bench: 1 }, agingMs: 60_000 });
  const old = job({ priority: "background", createdAt: 0 });
  const early = Array.from({ length: 20 }, (_, index) => job({ priority: "foreground", createdAt: 59_000 + index * 10 }));
  const atStart = planMachineJobs({ jobs: [old, ...early], memory: memory(), limits: configuration, now: 60_000 });
  assert.notEqual(atStart.start[0]?.id, old.id, "a fresh foreground job goes first");

  // Four minutes later the background job's rank is 1 + 4 = 5, above every fresh job's 3.
  const late = Array.from({ length: 20 }, (_, index) => job({ priority: "foreground", createdAt: 239_000 + index * 10 }));
  const later = planMachineJobs({ jobs: [old, ...late], memory: memory(), limits: configuration, now: 240_000 });
  assert.equal(later.start[0]?.id, old.id, "the oldest job cannot be overtaken forever");
  assert.ok(machineEffectiveRank(old, 240_000, 60_000) > machineEffectiveRank(late[0]!, 240_000, 60_000));
});

test("a dependency cycle is reported as a deadlock for every job in it, not queued forever", () => {
  const a = job({ createdAt: 0 });
  const b = job({ createdAt: 0 });
  const cyclic: MachineJob[] = [
    { ...a, needs: [b.id] },
    { ...b, needs: [a.id] },
  ];
  const plan = planMachineJobs({ jobs: cyclic, memory: memory(), limits: limits(), now: 0 });
  assert.equal(plan.start.length, 0);
  assert.equal(plan.deadlocked.length, 2);
  for (const entry of plan.deadlocked) assert.match(entry.reason, /Waiting on each other: job_/u);
  assert.deepEqual(findMachineDeadlocks(cyclic).map((entry) => entry.id).sort(), [a.id, b.id].sort());
});

test("a missing or failed dependency is a deadlock with the exact reason", () => {
  const missing = job({ needs: ["job_missing1"] });
  const failedDep = job({ state: "failed", reason: "broken" });
  const dependent = job({ needs: [failedDep.id] });
  const plan = planMachineJobs({ jobs: [missing, failedDep, dependent], memory: memory(), limits: limits(), now: 0 });
  const reasons = new Map(plan.deadlocked.map((entry) => [entry.id, entry.reason]));
  assert.match(reasons.get(missing.id) ?? "", /which is not in the queue/u);
  assert.match(reasons.get(dependent.id) ?? "", /which ended failed/u);
});

test("a job waits for its dependency, then starts once the dependency is done", () => {
  const first = job({ state: "running" });
  const second = job({ needs: [first.id] });
  const waiting = planMachineJobs({ jobs: [first, second], memory: memory(), limits: limits(), now: 0 });
  assert.equal(waiting.start.length, 0);
  assert.match(waiting.wait.find((entry) => entry.id === second.id)?.reason ?? "", /Waiting for .* to finish/u);

  const done = { ...first, state: "done" as const };
  const ready = planMachineJobs({ jobs: [done, second], memory: memory(), limits: limits(), now: 0 });
  assert.deepEqual(ready.start.map((entry) => entry.id), [second.id]);
});

test("the snapshot carries positions, wait reasons, slots and the guard", () => {
  const jobs = [job({ state: "running", kind: "gpu", startedAt: 0 }), job({ kind: "gpu" }), job({ kind: "gpu" })];
  const snapshot = buildMachineSchedulerSnapshot({ jobs, memory: memory(), runner: "running", now: 1_000 });
  assert.equal(snapshot.slots.gpu.inUse, 1);
  assert.equal(snapshot.slots.gpu.limit, MACHINE_DEFAULT_LIMITS.slots.gpu);
  assert.equal(snapshot.positions[jobs[1]!.id], 1);
  assert.equal(snapshot.positions[jobs[2]!.id], 2);
  assert.match(snapshot.waits[jobs[2]!.id] ?? "", /GPU slot/u);
  assert.equal(snapshot.waits[jobs[1]!.id], undefined, "a job that starts is not also reported as waiting");
  assert.equal(snapshot.guard.ok, true);
});
