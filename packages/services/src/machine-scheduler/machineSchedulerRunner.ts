// The Local Host's machine scheduler (specs/machine-scheduler.md, ledger row 2900): one runner per
// Orvlet data folder takes job requests from any agent, admits them with the pure plan in
// @orvlet/shared/machine-scheduler, spawns the command with its own process group, keeps the last
// lines of its output, kills it at its timeout, and publishes the queue to state.json and to every
// window. A second Orvlet host that finds the runner lock held only observes the same queue.
import { spawn } from "node:child_process";
import {
  MACHINE_DEFAULT_LIMITS,
  MACHINE_MAX_JOBS,
  MACHINE_OUTPUT_LINE_LENGTH,
  MACHINE_OUTPUT_TAIL_LINES,
  planMachineJobs,
  type MachineJob,
  type MachineMemorySample,
  type MachineSchedulerLimits,
} from "@orvlet/shared/machine-scheduler";
import { buildMachineSchedulerSnapshot, type MachineSchedulerSnapshot } from "@orvlet/shared/machine-scheduler-snapshot";
import { machineJobRequestSchema, machineSchedulerStateSchema, type MachineJobRequest } from "@orvlet/shared/machine-scheduler-protocol";
import {
  acquireMachineRunnerLock,
  readMachineSchedulerLock,
  readMachineSchedulerState,
  releaseMachineRunnerLock,
  takeMachineJobCancels,
  takeMachineJobRequests,
  writeMachineSchedulerState,
} from "@orvlet/shared/machine-scheduler-node";
import { createMachineMemoryProbe, type MachineMemoryProbe } from "./machineMemoryProbe.js";

const ACTIVE_TICK_MS = 1_000;
const IDLE_TICK_MS = 3_000;
const MEMORY_REUSE_MS = 1_500;
const KILL_GRACE_MS = 2_000;

export interface MachineChildProcess {
  readonly pid?: number;
  onStdout(listener: (chunk: string) => void): void;
  onStderr(listener: (chunk: string) => void): void;
  onExit(listener: (code: number | null, signal: string | null) => void): void;
  onError(listener: (error: Error) => void): void;
  kill(signal: "SIGTERM" | "SIGKILL"): void;
  killTree(signal: "SIGTERM" | "SIGKILL"): void;
}

export type MachineSpawn = (argv: readonly string[], options: { cwd?: string; env: NodeJS.ProcessEnv }) => MachineChildProcess;

const realSpawn: MachineSpawn = (argv, options) => {
  const child = spawn(argv[0]!, argv.slice(1), {
    ...(options.cwd ? { cwd: options.cwd } : {}),
    env: options.env,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const kill = (signal: "SIGTERM" | "SIGKILL"): void => {
    child.kill(signal);
  };
  const killTree = (signal: "SIGTERM" | "SIGKILL"): void => {
    if (child.pid === undefined) {
      child.kill(signal);
      return;
    }
    try {
      process.kill(-child.pid, signal);
    } catch {
      child.kill(signal);
    }
  };
  return {
    ...(child.pid !== undefined ? { pid: child.pid } : {}),
    onStdout: (listener) => child.stdout?.on("data", (chunk: Buffer) => listener(chunk.toString("utf8"))),
    onStderr: (listener) => child.stderr?.on("data", (chunk: Buffer) => listener(chunk.toString("utf8"))),
    onExit: (listener) => child.on("exit", (code, signal) => listener(code, signal)),
    onError: (listener) => child.on("error", listener),
    kill,
    killTree,
  };
};

export interface MachineSchedulerRunnerOptions {
  readonly dataRoot: string;
  readonly spawnProcess?: MachineSpawn;
  readonly readMemory?: MachineMemoryProbe;
  readonly now?: () => number;
  readonly limits?: MachineSchedulerLimits;
  /** Tests drive `tick()` directly. */
  readonly autoTick?: boolean;
  readonly tickMs?: number;
  readonly idleTickMs?: number;
  readonly onSnapshot?: (snapshot: MachineSchedulerSnapshot) => void;
  readonly logger?: { warn(message: string): void };
}

export type MachineSchedulerRunner = ReturnType<typeof createMachineSchedulerRunner>;

interface RunningChild {
  readonly child: MachineChildProcess;
  killed: boolean;
}

export function createMachineSchedulerRunner(options: MachineSchedulerRunnerOptions) {
  const dataRoot = options.dataRoot;
  const now = options.now ?? Date.now;
  const limits = options.limits ?? MACHINE_DEFAULT_LIMITS;
  const spawnProcess = options.spawnProcess ?? realSpawn;
  const readMemoryPort = options.readMemory ?? createMachineMemoryProbe();
  const tickMs = options.tickMs ?? ACTIVE_TICK_MS;
  const idleTickMs = options.idleTickMs ?? IDLE_TICK_MS;

  let jobs: MachineJob[] = [];
  let mode: "owner" | "observer" | "stopped" = "stopped";
  let lastMemory: MachineMemorySample | undefined;
  let chain: Promise<void> = Promise.resolve();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  let lastPersistAt = 0;
  const children = new Map<string, RunningChild>();

  const warn = (message: string): void => options.logger?.warn(message);

  const memory = async (fresh: boolean): Promise<MachineMemorySample | undefined> => {
    if (!fresh && lastMemory && now() - lastMemory.sampledAt < MEMORY_REUSE_MS) return lastMemory;
    try {
      lastMemory = await readMemoryPort();
    } catch (error) {
      warn(`[machine-scheduler] the memory reading failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    return lastMemory;
  };

  const snapshot = (): MachineSchedulerSnapshot =>
    buildMachineSchedulerSnapshot({ jobs, memory: lastMemory, limits, runner: mode === "owner" ? "running" : mode, now: now() });

  const persist = async (): Promise<void> => {
    lastPersistAt = now();
    const state = machineSchedulerStateSchema.parse({
      version: 1,
      runner: mode === "owner" ? "running" : mode,
      updatedAt: now(),
      jobs,
      ...(lastMemory ? { memory: lastMemory } : {}),
    });
    await writeMachineSchedulerState(dataRoot, state);
  };

  const publish = async (): Promise<void> => {
    if (mode !== "owner") return;
    await persist().catch((error: unknown) => warn(`[machine-scheduler] could not write the queue: ${String(error)}`));
    options.onSnapshot?.(snapshot());
  };

  const outputLine = (id: string, line: string): void => {
    const current = jobs.find((candidate) => candidate.id === id);
    const next = [...(current?.outputTail ?? []), line.slice(0, MACHINE_OUTPUT_LINE_LENGTH)];
    jobs = jobs.map((candidate) =>
      candidate.id === id ? { ...candidate, outputTail: next.slice(-MACHINE_OUTPUT_TAIL_LINES) } : candidate,
    );
  };

  const patch = (id: string, change: Partial<MachineJob>): void => {
    jobs = jobs.map((job) => (job.id === id ? { ...job, ...change } : job));
  };

  const finish = (id: string, state: MachineJob["state"], reason?: string, exitCode?: number): void => {
    const job = jobs.find((candidate) => candidate.id === id);
    if (!job || !["queued", "running"].includes(job.state)) return;
    children.delete(id);
    patch(id, {
      state,
      finishedAt: now(),
      ...(reason ? { reason } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
    });
    void publish();
  };

  const startJob = (job: MachineJob): void => {
    patch(job.id, { state: "running", startedAt: now() });
    try {
      const child = spawnProcess(job.argv, { ...(job.cwd ? { cwd: job.cwd } : {}), env: process.env });
      children.set(job.id, { child, killed: false });
      child.onStdout((chunk) => {
        for (const line of chunk.split("\n")) if (line.trim()) outputLine(job.id, line.trimEnd());
      });
      child.onStderr((chunk) => {
        for (const line of chunk.split("\n")) if (line.trim()) outputLine(job.id, line.trimEnd());
      });
      child.onExit((code, signal) => {
        const current = jobs.find((candidate) => candidate.id === job.id);
        if (current?.state !== "running") return;
        if (code === 0) finish(job.id, "done", undefined, 0);
        else finish(job.id, "failed", signal ? `Stopped by ${signal}.` : `Exited with code ${code ?? "unknown"}.`, code ?? undefined);
      });
      child.onError((error) => {
        finish(job.id, "failed", `Could not start: ${error.message}`);
      });
    } catch (error) {
      finish(job.id, "failed", `Could not start: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const stopRunning = (job: MachineJob, reason: string, state: "cancelled" | "failed" = "cancelled"): void => {
    const running = children.get(job.id);
    patch(job.id, { state, finishedAt: now(), reason });
    if (running && !running.killed) {
      running.killed = true;
      running.child.killTree("SIGTERM");
      const timer = setTimeout(() => running.child.killTree("SIGKILL"), KILL_GRACE_MS);
      timer.unref?.();
    }
    children.delete(job.id);
    void publish();
  };

  /** One pass: take requests, kill timed-out jobs, detect deadlocks, start what the plan admits. */
  const tickOnce = async (): Promise<void> => {
    if (disposed || mode !== "owner") return;
    let changed = false;
    for (const id of await takeMachineJobCancels(dataRoot)) {
      const job = jobs.find((candidate) => candidate.id === id);
      if (!job) continue;
      if (job.state === "running") stopRunning(job, "Cancelled by the user.");
      else if (job.state === "queued" || job.state === "deadlocked") {
        patch(id, { state: "cancelled", finishedAt: now(), reason: "Cancelled by the user." });
        changed = true;
      }
    }
    const inbox = await takeMachineJobRequests(dataRoot);
    for (const rejected of inbox.rejected) warn(`[machine-scheduler] refused ${rejected.file}: ${rejected.reason}`);
    for (const request of inbox.requests) {
      if (jobs.some((job) => job.id === request.id)) continue;
      if (jobs.length >= MACHINE_MAX_JOBS) {
        warn(`[machine-scheduler] refused ${request.id}: the queue holds ${MACHINE_MAX_JOBS} jobs.`);
        continue;
      }
      jobs = [...jobs, toJob(request)];
      changed = true;
    }
    const at = now();
    for (const job of jobs) {
      if (job.state !== "running" || job.startedAt === undefined) continue;
      if (at - job.startedAt > job.timeoutMs) {
        stopRunning(job, `Timed out after ${Math.round(job.timeoutMs / 60_000)} min.`, "failed");
        changed = true;
      }
    }
    // The reading costs two bounded child processes; while the queue is idle a fresh one every
    // 30 s is enough, and the queue view takes its own when it opens.
    const sample =
      jobs.some((job) => job.state === "queued") || !lastMemory || now() - lastMemory.sampledAt > 30_000
        ? await memory(true)
        : lastMemory;
    const plan = planMachineJobs({ jobs, memory: sample, limits, now: now() });
    for (const deadlock of plan.deadlocked) {
      const job = jobs.find((candidate) => candidate.id === deadlock.id);
      if (job?.state === "queued") {
        patch(job.id, { state: "deadlocked", finishedAt: now(), reason: deadlock.reason });
        changed = true;
      }
    }
    for (const entry of plan.start) {
      const job = jobs.find((candidate) => candidate.id === entry.id);
      if (job?.state === "queued") {
        startJob(job);
        changed = true;
      }
    }
    if (changed) await publish();
    else if (now() - lastPersistAt > 10_000) {
      // Nothing changed: keep the file's timestamp honest so readers can tell the runner is alive.
      await persist().catch(() => undefined);
    }
  };

  const tick = (): Promise<void> => {
    chain = chain.then(tickOnce).catch((error: unknown) => {
      warn(`[machine-scheduler] tick failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    return chain;
  };

  const schedule = (delay: number): void => {
    if (options.autoTick === false || disposed || mode !== "owner") return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      void tick().then(() => {
        if (disposed || mode !== "owner") return;
        const active = jobs.some((job) => job.state === "queued" || job.state === "running");
        schedule(active ? tickMs : idleTickMs);
      });
    }, delay);
    timer.unref?.();
  };

  const toJob = (request: MachineJobRequest): MachineJob => ({
    id: request.id,
    kind: request.kind,
    label: request.label,
    agent: request.agent,
    priority: request.priority,
    argv: request.argv,
    ...(request.cwd ? { cwd: request.cwd } : {}),
    memoryBytes: request.memoryBytes,
    needs: request.needs,
    timeoutMs: request.timeoutMs,
    createdAt: request.createdAt,
    state: "queued",
  });

  const start = async (): Promise<void> => {
    if (mode !== "stopped") return;
    const lock = await acquireMachineRunnerLock(dataRoot, process.pid, now());
    if (lock === "held") {
      mode = "observer";
      const state = await readMachineSchedulerState(dataRoot);
      jobs = state?.jobs ?? [];
      return;
    }
    mode = "owner";
    const state = await readMachineSchedulerState(dataRoot);
    if (state) {
      // A job that was running when Orvlet quit did not finish; say so instead of lying that it ran.
      jobs = state.jobs.map((job) =>
        job.state === "running"
          ? { ...job, state: "failed", finishedAt: now(), reason: "Orvlet quit while this job was running." }
          : job,
      );
    }
    await memory(true);
    await publish();
    await tick();
    schedule(tickMs);
  };

  const processAlive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  return {
    start,

    async getSnapshot(): Promise<MachineSchedulerSnapshot> {
      if (mode === "observer") {
        // The window that owned the queue may have quit; take it over here instead of idling.
        const lock = await readMachineSchedulerLock(dataRoot);
        if (!lock || !processAlive(lock.pid)) {
          mode = "stopped";
          await start();
        }
      }
      if (mode === "observer") {
        const state = await readMachineSchedulerState(dataRoot);
        jobs = state?.jobs ?? [];
        await memory(false);
        return buildMachineSchedulerSnapshot({ jobs, memory: lastMemory, limits, runner: "observer", now: now() });
      }
      if (mode === "owner") await memory(false);
      return snapshot();
    },

    async submit(raw: unknown): Promise<MachineSchedulerSnapshot> {
      const parsed = machineJobRequestSchema.parse(raw);
      if (jobs.some((job) => job.id === parsed.id)) return snapshot();
      if (jobs.length >= MACHINE_MAX_JOBS) throw new Error(`The queue already holds ${MACHINE_MAX_JOBS} jobs.`);
      jobs = [...jobs, toJob(parsed)];
      await publish();
      void tick();
      return snapshot();
    },

    async cancel(id: string): Promise<MachineSchedulerSnapshot> {
      const job = jobs.find((candidate) => candidate.id === id);
      if (!job) return snapshot();
      if (job.state === "running") stopRunning(job, "Cancelled by the user.");
      else if (job.state === "queued" || job.state === "deadlocked") {
        patch(id, { state: "cancelled", finishedAt: now(), reason: "Cancelled by the user." });
        await publish();
      }
      return snapshot();
    },

    async clearFinished(): Promise<MachineSchedulerSnapshot> {
      jobs = jobs.filter((job) => job.state === "queued" || job.state === "running");
      await publish();
      return snapshot();
    },

    async tick(): Promise<void> {
      await tick();
    },

    get mode(): "owner" | "observer" | "stopped" {
      return mode;
    },

    dispose(): void {
      disposed = true;
      if (timer) clearTimeout(timer);
      for (const job of jobs.filter((candidate) => candidate.state === "running")) {
        const running = children.get(job.id);
        if (!running) continue;
        running.killed = true;
        running.child.killTree("SIGTERM");
        const force = setTimeout(() => running.child.killTree("SIGKILL"), KILL_GRACE_MS);
        force.unref?.();
        patch(job.id, { state: "cancelled", finishedAt: now(), reason: "Orvlet quit while this job was running." });
      }
      children.clear();
      if (mode === "owner") {
        void persist().catch(() => undefined);
        void releaseMachineRunnerLock(dataRoot, process.pid).catch(() => undefined);
      }
      mode = "stopped";
    },
  };
}
