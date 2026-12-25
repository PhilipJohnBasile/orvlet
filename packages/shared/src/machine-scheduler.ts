// Machine-aware scheduler for parallel agents (specs/machine-scheduler.md, ledger row 2900).
// Pure domain: every agent's build, app run, GPU job and timed benchmark is one job in one queue;
// the plan decides what may start now from the slots, the Mac's available memory and swap, each
// job's dependencies and how long it has waited. Nothing here touches a process or the clock: the
// runner samples memory, spawns the admitted commands and writes the states back.
//
// Three properties are the point of the module and are proven in its tests:
// - Starvation-free: a job's effective priority rises one rank per aging window it waits, so a
//   continuous stream of fresh high-priority work cannot keep the oldest job out forever.
// - Deadlock detection: a job that waits on a missing job, on a job that ended badly, or on a
//   dependency cycle is reported as deadlocked with the exact chain instead of waiting silently.
// - Timing benchmarks run alone: a timed benchmark starts only on an idle machine and nothing else
//   starts while it runs, so its numbers are comparable.

export const MACHINE_SCHEDULER_VERSION = 1 as const;

export const MACHINE_JOB_KINDS = ["build", "app", "gpu", "bench"] as const;
export type MachineJobKind = (typeof MACHINE_JOB_KINDS)[number];

export const MACHINE_JOB_PRIORITIES = ["foreground", "normal", "background"] as const;
export type MachineJobPriority = (typeof MACHINE_JOB_PRIORITIES)[number];

export const MACHINE_JOB_STATES = ["queued", "running", "done", "failed", "cancelled", "deadlocked"] as const;
export type MachineJobState = (typeof MACHINE_JOB_STATES)[number];

export const MACHINE_TERMINAL_STATES: readonly MachineJobState[] = ["done", "failed", "cancelled", "deadlocked"];

/** One job as the queue knows it. `argv` is the command the runner executes; it is never a shell line. */
export interface MachineJob {
  readonly id: string;
  readonly kind: MachineJobKind;
  readonly label: string;
  /** The agent (or `user`) that submitted the job; shown so the queue is attributable. */
  readonly agent: string;
  readonly priority: MachineJobPriority;
  readonly argv: readonly string[];
  readonly cwd?: string;
  /** The submitter's estimate; the memory guard reserves it before the job starts. */
  readonly memoryBytes: number;
  /** Jobs that must finish successfully before this one may start. */
  readonly needs: readonly string[];
  readonly timeoutMs: number;
  readonly createdAt: number;
  readonly state: MachineJobState;
  readonly startedAt?: number;
  readonly finishedAt?: number;
  readonly exitCode?: number;
  readonly reason?: string;
  /** The last lines of the command, bounded; shown in the queue and by `orvlet machine`. */
  readonly outputTail?: readonly string[];
}

export interface MachineMemorySample {
  readonly availableBytes: number;
  readonly totalBytes: number;
  readonly swapUsedBytes: number;
  readonly swapTotalBytes: number;
  readonly sampledAt: number;
}

export interface MachineSlotLimits {
  readonly build: number;
  readonly app: number;
  readonly gpu: number;
  readonly bench: number;
}

/** Defaults from the coordinator's lane rules: builds 4, app runs 3, small GPU jobs 2, benchmarks 1. */
export const MACHINE_DEFAULT_SLOTS: MachineSlotLimits = { build: 4, app: 3, gpu: 2, bench: 1 };

export interface MachineSchedulerLimits {
  readonly slots: MachineSlotLimits;
  /** The whole machine's concurrent job cap, whatever the per-kind slots allow. */
  readonly maxRunning: number;
  /** Kept free on top of every admitted job's estimate. */
  readonly headroomBytes: number;
  /** Never start work below this much available memory. */
  readonly minAvailableBytes: number;
  /** Swap in use above this means the Mac is thrashing. */
  readonly swapLimitBytes: number;
  /** With less available than this, the swap limit is enforced strictly (lane.sh's rule). */
  readonly swapToleratedAvailableBytes: number;
  /** Waiting time that adds one priority rank (starvation-free ordering). */
  readonly agingMs: number;
}

const GIB = 1024 ** 3;

export const MACHINE_DEFAULT_LIMITS: MachineSchedulerLimits = {
  slots: MACHINE_DEFAULT_SLOTS,
  maxRunning: 8,
  headroomBytes: 2 * GIB,
  minAvailableBytes: 8 * GIB,
  swapLimitBytes: 12 * GIB,
  swapToleratedAvailableBytes: 48 * GIB,
  agingMs: 60_000,
};

/** A submitter's estimate by kind; a request may lower or raise it. */
export const MACHINE_KIND_MEMORY_BYTES: Record<MachineJobKind, number> = {
  build: 6 * GIB,
  app: 6 * GIB,
  gpu: 16 * GIB,
  bench: 24 * GIB,
};

export const MACHINE_KIND_TIMEOUT_MS: Record<MachineJobKind, number> = {
  build: 30 * 60_000,
  app: 20 * 60_000,
  gpu: 30 * 60_000,
  bench: 60 * 60_000,
};

/** The largest accepted estimate, so one typo cannot reserve the whole machine. */
export const MACHINE_MAX_JOB_MEMORY_BYTES = 96 * GIB;
export const MACHINE_MAX_JOB_TIMEOUT_MS = 4 * 60 * 60_000;
export const MACHINE_MAX_JOBS = 200;
export const MACHINE_MAX_DEPS = 8;
export const MACHINE_MAX_ARGV = 64;
export const MACHINE_MAX_ARG_LENGTH = 4096;
export const MACHINE_MAX_LABEL = 200;
export const MACHINE_MAX_AGENT = 64;
export const MACHINE_OUTPUT_TAIL_LINES = 20;
export const MACHINE_OUTPUT_LINE_LENGTH = 500;

const PRIORITY_RANK: Record<MachineJobPriority, number> = { foreground: 3, normal: 2, background: 1 };

export function isMachineJobKind(value: unknown): value is MachineJobKind {
  return typeof value === "string" && (MACHINE_JOB_KINDS as readonly string[]).includes(value);
}

export function isMachineJobState(value: unknown): value is MachineJobState {
  return typeof value === "string" && (MACHINE_JOB_STATES as readonly string[]).includes(value);
}

export function isMachineJobPriority(value: unknown): value is MachineJobPriority {
  return typeof value === "string" && (MACHINE_JOB_PRIORITIES as readonly string[]).includes(value);
}

/** A queued job's rank: its own priority plus one rank per full aging window waited. */
export function machineEffectiveRank(job: Pick<MachineJob, "priority" | "createdAt">, now: number, agingMs: number): number {
  const waited = Math.max(0, now - job.createdAt);
  const aged = agingMs > 0 ? Math.floor(waited / agingMs) : 0;
  return PRIORITY_RANK[job.priority] + aged;
}

/** The memory guard: whether the Mac can take work at all right now, and if not, why. */
export function machineMemoryVerdict(
  memory: MachineMemorySample | undefined,
  limits: MachineSchedulerLimits,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  if (!memory) return { ok: false, reason: "Memory has not been sampled yet." };
  if (memory.availableBytes < limits.minAvailableBytes) {
    return {
      ok: false,
      reason: `Waiting for memory: ${formatBytes(memory.availableBytes)} is available and ${formatBytes(limits.minAvailableBytes)} is kept free.`,
    };
  }
  if (memory.swapUsedBytes > limits.swapLimitBytes && memory.availableBytes < limits.swapToleratedAvailableBytes) {
    return {
      ok: false,
      reason: `The Mac is swapping (${formatBytes(memory.swapUsedBytes)} in use); waiting for it to settle.`,
    };
  }
  return { ok: true };
}

/** The reason a job cannot start even when a slot is free, or undefined when the guard allows it. */
export function machineJobMemoryVerdict(
  job: Pick<MachineJob, "memoryBytes">,
  memory: MachineMemorySample | undefined,
  limits: MachineSchedulerLimits,
  reservedBytes: number,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  const guard = machineMemoryVerdict(memory, limits);
  if (!guard.ok) return guard;
  const usable = (memory as MachineMemorySample).availableBytes - limits.minAvailableBytes - reservedBytes;
  const need = job.memoryBytes + limits.headroomBytes;
  if (usable >= need) return { ok: true };
  return {
    ok: false,
    reason: `Needs ${formatBytes(job.memoryBytes)} plus ${formatBytes(limits.headroomBytes)} headroom; ${formatBytes(Math.max(0, usable))} is free after the jobs already admitted.`,
  };
}

export interface MachineDeadlock {
  readonly id: string;
  readonly reason: string;
}

/**
 * Jobs that can never become ready: a dependency that is not in the queue, one that ended without
 * succeeding, or a dependency cycle. The cycle is reported as "a → b → a" so the user can act.
 */
export function findMachineDeadlocks(jobs: readonly MachineJob[]): MachineDeadlock[] {
  const byId = new Map(jobs.map((job) => [job.id, job]));
  const terminal = new Set(jobs.filter((job) => MACHINE_TERMINAL_STATES.includes(job.state)).map((job) => job.id));
  const reported = new Map<string, string>();
  const edges = new Map<string, string[]>();

  for (const job of jobs) {
    if (MACHINE_TERMINAL_STATES.includes(job.state)) continue;
    for (const need of job.needs) {
      const dep = byId.get(need);
      if (!dep) {
        reported.set(job.id, `Depends on ${need}, which is not in the queue.`);
      } else if (terminal.has(need) && dep.state !== "done") {
        reported.set(job.id, `Depends on ${need}, which ended ${dep.state}.`);
      }
    }
    edges.set(
      job.id,
      job.needs.filter((need) => byId.has(need) && !MACHINE_TERMINAL_STATES.includes(byId.get(need)!.state)),
    );
  }

  // Depth-first search over the non-terminal dependency graph; every node of a cycle is deadlocked.
  const colour = new Map<string, "visiting" | "done">();
  const stack: string[] = [];
  const visit = (id: string): void => {
    const state = colour.get(id);
    if (state === "done") return;
    if (state === "visiting") {
      const start = stack.indexOf(id);
      const cycle = [...stack.slice(start), id];
      const text = `Waiting on each other: ${cycle.join(" → ")}.`;
      for (const member of cycle.slice(0, -1)) reported.set(member, text);
      return;
    }
    colour.set(id, "visiting");
    stack.push(id);
    for (const next of edges.get(id) ?? []) visit(next);
    stack.pop();
    colour.set(id, "done");
  };
  for (const id of edges.keys()) visit(id);

  return [...reported.entries()]
    .map(([id, reason]) => ({ id, reason }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export interface MachinePlanInput {
  readonly jobs: readonly MachineJob[];
  readonly memory: MachineMemorySample | undefined;
  readonly limits: MachineSchedulerLimits;
  readonly now: number;
}

export interface MachineStart {
  readonly id: string;
  readonly kind: MachineJobKind;
  readonly memoryBytes: number;
}

export interface MachineWait {
  readonly id: string;
  readonly reason: string;
}

export interface MachinePlan {
  /** Jobs to start now, in the order they were admitted. */
  readonly start: readonly MachineStart[];
  /** Queued jobs and why each did not start. */
  readonly wait: readonly MachineWait[];
  /** Jobs that can never become ready (dependency cycles, missing or failed dependencies). */
  readonly deadlocked: readonly MachineDeadlock[];
}

const sortQueued = (left: MachineJob, right: MachineJob, now: number, agingMs: number): number =>
  machineEffectiveRank(right, now, agingMs) - machineEffectiveRank(left, now, agingMs) ||
  left.createdAt - right.createdAt ||
  (left.id < right.id ? -1 : left.id > right.id ? 1 : 0);

/**
 * What may start now. A time benchmark runs alone: it starts only when nothing else runs, and
 * while it runs no other job starts. Everything else is admitted by slots, the whole-machine cap
 * and the memory guard, highest effective rank first, oldest first on a tie.
 */
export function planMachineJobs(input: MachinePlanInput): MachinePlan {
  const { jobs, memory, limits, now } = input;
  const deadlocked = findMachineDeadlocks(jobs);
  const deadlockedIds = new Set(deadlocked.map((entry) => entry.id));
  const running = jobs.filter((job) => job.state === "running");
  const queued = jobs.filter((job) => job.state === "queued" && !deadlockedIds.has(job.id));
  const start: MachineStart[] = [];
  const wait = new Map<string, string>();

  const runningByKind = new Map<MachineJobKind, number>();
  for (const job of running) runningByKind.set(job.kind, (runningByKind.get(job.kind) ?? 0) + 1);
  let runningCount = running.length;
  let reserved = running.reduce((sum, job) => sum + job.memoryBytes, 0);

  const benchRunning = running.some((job) => job.kind === "bench");
  if (benchRunning) {
    for (const job of queued) wait.set(job.id, "Waiting for the timed benchmark to finish; benchmarks run alone.");
    return { start, wait: orderedWaits(wait), deadlocked };
  }

  const ready = queued.filter((job) => job.needs.every((need) => jobs.find((candidate) => candidate.id === need)?.state === "done"));
  ready.sort((left, right) => sortQueued(left, right, now, limits.agingMs));

  const globalGuard = machineMemoryVerdict(memory, limits);
  if (!globalGuard.ok) {
    for (const job of queued) wait.set(job.id, globalGuard.reason);
    return { start, wait: orderedWaits(wait), deadlocked };
  }

  for (const job of ready) {
    if (job.kind === "bench") {
      if (runningCount > 0) {
        wait.set(job.id, "Waiting for the machine to be idle; a timed benchmark runs alone.");
        continue;
      }
      const verdict = machineJobMemoryVerdict(job, memory, limits, 0);
      if (!verdict.ok) {
        wait.set(job.id, verdict.reason);
        continue;
      }
      // Nothing else starts beside a benchmark: admit it alone and stop planning.
      for (const other of ready) {
        if (other.id !== job.id) wait.set(other.id, "Waiting for the timed benchmark; benchmarks run alone.");
      }
      for (const other of queued) {
        if (other.id !== job.id && !wait.has(other.id)) wait.set(other.id, "Waiting for the timed benchmark; benchmarks run alone.");
      }
      start.push({ id: job.id, kind: job.kind, memoryBytes: job.memoryBytes });
      return { start, wait: orderedWaits(wait), deadlocked };
    }
    if (runningCount >= limits.maxRunning) {
      wait.set(job.id, `Waiting for a machine slot: ${runningCount} of ${limits.maxRunning} jobs are running.`);
      continue;
    }
    const inUse = runningByKind.get(job.kind) ?? 0;
    const limit = limits.slots[job.kind];
    if (inUse >= limit) {
      wait.set(job.id, `Waiting for a ${kindLabel(job.kind)} slot: ${inUse} of ${limit} are in use.`);
      continue;
    }
    const verdict = machineJobMemoryVerdict(job, memory, limits, reserved);
    if (!verdict.ok) {
      wait.set(job.id, verdict.reason);
      continue;
    }
    start.push({ id: job.id, kind: job.kind, memoryBytes: job.memoryBytes });
    runningByKind.set(job.kind, inUse + 1);
    runningCount += 1;
    reserved += job.memoryBytes;
  }

  const started = new Set(start.map((entry) => entry.id));
  for (const job of queued) {
    if (!wait.has(job.id) && !started.has(job.id)) {
      const waitingFor = job.needs.filter((need) => jobs.find((candidate) => candidate.id === need)?.state !== "done");
      wait.set(
        job.id,
        waitingFor.length > 0 ? `Waiting for ${waitingFor.join(", ")} to finish.` : "Queued behind jobs ahead of it.",
      );
    }
  }
  return { start, wait: orderedWaits(wait), deadlocked };
}

/** Waits in the order the plan considered them: the same order jobs would start in. */
function orderedWaits(waits: Map<string, string>): MachineWait[] {
  return [...waits.entries()].map(([id, reason]) => ({ id, reason }));
}

function kindLabel(kind: MachineJobKind): string {
  return kind === "build" ? "build" : kind === "app" ? "app-run" : kind === "gpu" ? "GPU" : "benchmark";
}

export function formatBytes(bytes: number): string {
  const sign = bytes < 0 ? "-" : "";
  const value = Math.abs(bytes);
  if (value >= GIB) return `${sign}${(value / GIB).toFixed(value >= 10 * GIB ? 0 : 1)} GB`;
  if (value >= 1024 ** 2) return `${sign}${Math.round(value / 1024 ** 2)} MB`;
  return `${sign}${Math.round(value / 1024)} KB`;
}

/** The queue position of each queued job: 1 is the next to start, in admission order. */
export function machineQueuePositions(plan: MachinePlan): ReadonlyMap<string, number> {
  const order = [...plan.start.map((entry) => entry.id), ...plan.wait.map((entry) => entry.id)];
  return new Map(order.map((id, index) => [id, index + 1]));
}
