// The queue's runtime snapshot (specs/machine-scheduler.md): what the Local Host's runner knows at
// one moment, as the queue view and `orvlet machine status` show it. Pure: built from the jobs, the
// plan and one memory sample, with no I/O, so its shape is testable without a Mac under load.
import {
  MACHINE_DEFAULT_LIMITS,
  machineMemoryVerdict,
  machineQueuePositions,
  planMachineJobs,
  type MachineDeadlock,
  type MachineJob,
  type MachineJobKind,
  type MachineMemorySample,
  type MachineSchedulerLimits,
} from "./machine-scheduler.js";

export interface MachineSchedulerSnapshot {
  readonly version: 1;
  readonly updatedAt: number;
  /** `running`: this host owns the runner lock; `observer`: another Orvlet host runs the queue. */
  readonly runner: "running" | "observer" | "stopped";
  readonly jobs: readonly MachineJob[];
  /** 1-based position of each queued job. */
  readonly positions: Readonly<Record<string, number>>;
  /** Why each queued job has not started (the plan's words, shown as they are). */
  readonly waits: Readonly<Record<string, string>>;
  readonly slots: Readonly<Record<MachineJobKind, { readonly inUse: number; readonly limit: number }>>;
  readonly memory?: MachineMemorySample;
  readonly guard: { readonly ok: boolean; readonly reason?: string };
  readonly deadlocks: readonly MachineDeadlock[];
}

export interface BuildMachineSnapshotInput {
  readonly jobs: readonly MachineJob[];
  readonly memory: MachineMemorySample | undefined;
  readonly limits?: MachineSchedulerLimits;
  readonly runner: MachineSchedulerSnapshot["runner"];
  readonly now: number;
  readonly updatedAt?: number;
}

export function buildMachineSchedulerSnapshot(input: BuildMachineSnapshotInput): MachineSchedulerSnapshot {
  const limits = input.limits ?? MACHINE_DEFAULT_LIMITS;
  const plan = planMachineJobs({ jobs: input.jobs, memory: input.memory, limits, now: input.now });
  const positions = machineQueuePositions(plan);
  const running = input.jobs.filter((job) => job.state === "running");
  const slots = Object.fromEntries(
    (["build", "app", "gpu", "bench"] as const).map((kind) => [
      kind,
      { inUse: running.filter((job) => job.kind === kind).length, limit: limits.slots[kind] },
    ]),
  ) as Record<MachineJobKind, { inUse: number; limit: number }>;
  const guard = machineMemoryVerdict(input.memory, limits);
  // The live plan sees cycles among queued jobs; a job already marked deadlocked stays reported.
  const deadlocks = [
    ...plan.deadlocked,
    ...input.jobs
      .filter((job) => job.state === "deadlocked")
      .map((job) => ({ id: job.id, reason: job.reason ?? "A dependency can never finish." })),
  ].filter((entry, index, all) => all.findIndex((other) => other.id === entry.id) === index);
  return {
    version: 1,
    updatedAt: input.updatedAt ?? input.now,
    runner: input.runner,
    jobs: input.jobs,
    positions: Object.fromEntries(positions),
    waits: Object.fromEntries(plan.wait.map((entry) => [entry.id, entry.reason])),
    slots,
    ...(input.memory ? { memory: input.memory } : {}),
    guard: guard.ok ? { ok: true } : { ok: false, reason: guard.reason },
    deadlocks,
  };
}
