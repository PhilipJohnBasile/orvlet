// Row 2900: the runner end to end over a real temporary data folder and a controllable fake
// spawn — admission by slots, output and exit codes, timeouts, cancel markers, deadlock marking,
// restart honesty and a second host observing the same queue. Run:
// pnpm exec tsx --test packages/services/test/machineSchedulerRunner.row2900.test.ts
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  MACHINE_DEFAULT_LIMITS,
  type MachineJobKind,
  type MachineSchedulerLimits,
} from "@orvlet/shared/machine-scheduler";
import { machineSchedulerStateSchema, type MachineJobRequest } from "@orvlet/shared/machine-scheduler-protocol";
import {
  enqueueMachineJobRequest,
  machineSchedulerPaths,
  readMachineSchedulerState,
  requestMachineJobCancel,
  writeMachineSchedulerState,
} from "@orvlet/shared/machine-scheduler-node";
import { createMachineSchedulerRunner, type MachineChildProcess, type MachineSpawn } from "../src/machine-scheduler/machineSchedulerRunner.ts";

const GIB = 1024 ** 3;

class FakeChild implements MachineChildProcess {
  readonly pid = 4242;
  readonly signals: string[] = [];
  private stdoutListener: ((chunk: string) => void) | undefined;
  private stderrListener: ((chunk: string) => void) | undefined;
  private exitListener: ((code: number | null, signal: string | null) => void) | undefined;
  private errorListener: ((error: Error) => void) | undefined;
  onStdout(listener: (chunk: string) => void): void {
    this.stdoutListener = listener;
  }
  onStderr(listener: (chunk: string) => void): void {
    this.stderrListener = listener;
  }
  onExit(listener: (code: number | null, signal: string | null) => void): void {
    this.exitListener = listener;
  }
  onError(listener: (error: Error) => void): void {
    this.errorListener = listener;
  }
  kill(signal: "SIGTERM" | "SIGKILL"): void {
    this.signals.push(signal);
  }
  killTree(signal: "SIGTERM" | "SIGKILL"): void {
    this.signals.push(signal);
  }
  out(text: string): void {
    this.stdoutListener?.(text);
  }
  exit(code: number | null, signal: string | null = null): void {
    this.exitListener?.(code, signal);
  }
  fail(error: Error): void {
    this.errorListener?.(error);
  }
}

interface Harness {
  dataRoot: string;
  clock: { value: number };
  children: FakeChild[];
  argv: string[][];
  limits: MachineSchedulerLimits;
  spawn: MachineSpawn;
  runner: ReturnType<typeof createMachineSchedulerRunner>;
  cleanup(): Promise<void>;
}

async function harness(overrides: Partial<MachineSchedulerLimits> = {}, options: { dataRoot?: string; autoTick?: boolean } = {}): Promise<Harness> {
  const dataRoot = options.dataRoot ?? (await mkdtemp(join(tmpdir(), "machine-scheduler-")));
  const clock = { value: 1_000_000 };
  const children: FakeChild[] = [];
  const argv: string[][] = [];
  const limits: MachineSchedulerLimits = {
    ...MACHINE_DEFAULT_LIMITS,
    slots: { build: 4, app: 3, gpu: 2, bench: 1 },
    headroomBytes: 1 * GIB,
    minAvailableBytes: 2 * GIB,
    agingMs: 60_000,
    ...overrides,
  };
  const spawn: MachineSpawn = (command) => {
    argv.push([...command]);
    const child = new FakeChild();
    children.push(child);
    return child;
  };
  const runner = createMachineSchedulerRunner({
    dataRoot,
    spawnProcess: spawn,
    readMemory: async () => ({ availableBytes: 100 * GIB, totalBytes: 128 * GIB, swapUsedBytes: 0, swapTotalBytes: 8 * GIB, sampledAt: clock.value }),
    now: () => clock.value,
    limits,
    autoTick: options.autoTick ?? false,
    logger: { warn: () => undefined },
  });
  await runner.start();
  return {
    dataRoot,
    clock,
    children,
    argv,
    limits,
    spawn,
    runner,
    async cleanup() {
      runner.dispose();
      await rm(dataRoot, { recursive: true, force: true });
    },
  };
}

function request(overrides: Partial<MachineJobRequest> = {}): MachineJobRequest {
  return {
    version: 1,
    id: `job_${Math.random().toString(36).slice(2, 12)}`,
    kind: "build" as MachineJobKind,
    label: "build the parser",
    agent: "agent-alpha",
    priority: "normal",
    argv: ["node", "-e", "process.exit(0)"],
    memoryBytes: 1 * GIB,
    needs: [],
    timeoutMs: 60_000,
    createdAt: 1_000_000,
    ...overrides,
  };
}

test("a request from an agent is admitted, runs as its argv and finishes with its output", async () => {
  const h = await harness();
  try {
    const job = request();
    await enqueueMachineJobRequest(h.dataRoot, job);
    await h.runner.tick();
    assert.deepEqual(h.argv[0], ["node", "-e", "process.exit(0)"]);
    let snapshot = await h.runner.getSnapshot();
    assert.equal(snapshot.jobs[0]?.state, "running");
    assert.equal(snapshot.slots.build.inUse, 1);

    h.children[0]!.out("compiled 41 files\n");
    h.clock.value += 1_500;
    h.children[0]!.exit(0);
    await h.runner.tick();
    snapshot = await h.runner.getSnapshot();
    assert.equal(snapshot.jobs[0]?.state, "done");
    assert.equal(snapshot.jobs[0]?.exitCode, 0);
    assert.deepEqual(snapshot.jobs[0]?.outputTail, ["compiled 41 files"]);
    assert.equal(snapshot.slots.build.inUse, 0);

    const files = await readdir(machineSchedulerPaths(h.dataRoot).inbox);
    assert.deepEqual(files, [], "a request is consumed once");
  } finally {
    await h.cleanup();
  }
});

test("slots hold the second job until the first exits, and the queue says why", async () => {
  const h = await harness({ slots: { build: 1, app: 3, gpu: 2, bench: 1 } });
  try {
    const first = request();
    const second = request({ label: "second build" });
    await enqueueMachineJobRequest(h.dataRoot, first);
    await enqueueMachineJobRequest(h.dataRoot, second);
    await h.runner.tick();
    let snapshot = await h.runner.getSnapshot();
    assert.equal(snapshot.jobs.filter((job) => job.state === "running").length, 1);
    const waiting = snapshot.jobs.find((job) => job.state === "queued")!;
    assert.match(snapshot.waits[waiting.id] ?? "", /Waiting for a build slot/u);
    assert.equal(h.argv.length, 1);

    h.children[0]!.exit(0);
    await h.runner.tick();
    await h.runner.tick();
    snapshot = await h.runner.getSnapshot();
    assert.equal(h.argv.length, 2, "the next job starts when the slot frees");
    assert.equal(snapshot.jobs.filter((job) => job.state === "running").length, 1);
  } finally {
    await h.cleanup();
  }
});

test("a non-zero exit is a failure with the exit code and the last lines", async () => {
  const h = await harness();
  try {
    const job = request();
    await enqueueMachineJobRequest(h.dataRoot, job);
    await h.runner.tick();
    h.children[0]!.out("line 1\nline 2\n");
    h.children[0]!.exit(2);
    await h.runner.tick();
    const snapshot = await h.runner.getSnapshot();
    const finished = snapshot.jobs[0]!;
    assert.equal(finished.state, "failed");
    assert.equal(finished.exitCode, 2);
    assert.match(finished.reason ?? "", /Exited with code 2/u);
  } finally {
    await h.cleanup();
  }
});

test("a job past its timeout is killed and reported as failed", async () => {
  const h = await harness();
  try {
    const job = request({ timeoutMs: 10_000 });
    await enqueueMachineJobRequest(h.dataRoot, job);
    await h.runner.tick();
    h.clock.value += 11_000;
    await h.runner.tick();
    const snapshot = await h.runner.getSnapshot();
    assert.equal(snapshot.jobs[0]?.state, "failed");
    assert.match(snapshot.jobs[0]?.reason ?? "", /Timed out after/u);
    assert.ok(h.children[0]!.signals.includes("SIGTERM"));
  } finally {
    await h.cleanup();
  }
});

test("a cancel marker stops a running job's process group", async () => {
  const h = await harness();
  try {
    const job = request();
    await enqueueMachineJobRequest(h.dataRoot, job);
    await h.runner.tick();
    await requestMachineJobCancel(h.dataRoot, job.id);
    await h.runner.tick();
    const snapshot = await h.runner.getSnapshot();
    assert.equal(snapshot.jobs[0]?.state, "cancelled");
    assert.match(snapshot.jobs[0]?.reason ?? "", /Cancelled by the user/u);
    assert.ok(h.children[0]!.signals.includes("SIGTERM"));
  } finally {
    await h.cleanup();
  }
});

test("two jobs that wait on each other are marked deadlocked with the chain", async () => {
  const h = await harness();
  try {
    const a = request();
    const b = request();
    await enqueueMachineJobRequest(h.dataRoot, { ...a, needs: [b.id] });
    await enqueueMachineJobRequest(h.dataRoot, { ...b, needs: [a.id] });
    await h.runner.tick();
    const snapshot = await h.runner.getSnapshot();
    assert.equal(h.argv.length, 0, "a deadlock starts nothing");
    assert.equal(snapshot.deadlocks.length, 2);
    assert.ok(snapshot.jobs.every((job) => job.state === "deadlocked"));
    assert.match(snapshot.jobs[0]!.reason ?? "", /Waiting on each other/u);
  } finally {
    await h.cleanup();
  }
});

test("a job that was running when Orvlet quit is reported, not silently retried", async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), "machine-scheduler-restart-"));
  try {
    const job = request();
    await writeMachineSchedulerState(dataRoot, machineSchedulerStateSchema.parse({
      version: 1,
      runner: "stopped",
      updatedAt: 1_000_000,
      jobs: [{ ...job, state: "running", startedAt: 999_000 }],
    }));
    const h = await harness({}, { dataRoot });
    const snapshot = await h.runner.getSnapshot();
    assert.equal(snapshot.jobs[0]?.state, "failed");
    assert.match(snapshot.jobs[0]?.reason ?? "", /Orvlet quit while this job was running/u);
    await h.cleanup();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test("a second host observes the first host's queue instead of running it", async () => {
  const h = await harness();
  try {
    const job = request();
    await enqueueMachineJobRequest(h.dataRoot, job);
    await h.runner.tick();
    const second = createMachineSchedulerRunner({
      dataRoot: h.dataRoot,
      spawnProcess: () => {
        throw new Error("the observer must not spawn");
      },
      readMemory: async () => ({ availableBytes: 50 * GIB, totalBytes: 128 * GIB, swapUsedBytes: 0, swapTotalBytes: 8 * GIB, sampledAt: h.clock.value }),
      now: () => h.clock.value,
      autoTick: false,
    });
    await second.start();
    assert.equal(second.mode, "observer");
    const snapshot = await second.getSnapshot();
    assert.equal(snapshot.runner, "observer");
    assert.equal(snapshot.jobs[0]?.state, "running");
    assert.equal(h.runner.mode, "owner", "the second host never took the owner's lock");

    // The owner quits; the observer takes the queue over on its next read instead of idling.
    h.runner.dispose();
    await new Promise((resolve) => setTimeout(resolve, 30));
    await second.getSnapshot();
    assert.equal(second.mode, "owner");
    second.dispose();
  } finally {
    await h.cleanup();
  }
});

test("an invalid request is set aside, not run or retried", async () => {
  const h = await harness();
  try {
    const paths = machineSchedulerPaths(h.dataRoot);
    const { mkdir, writeFile } = await import("node:fs/promises");
    await mkdir(paths.inbox, { recursive: true });
    await writeFile(join(paths.inbox, "job_bad.json"), '{"version":1,"id":"nope"}');
    await h.runner.tick();
    const snapshot = await h.runner.getSnapshot();
    assert.equal(snapshot.jobs.length, 0);
    assert.deepEqual(await readdir(paths.inbox), []);
    const rejected = await readdir(paths.rejected);
    assert.equal(rejected.length, 2, "the reason and the file are kept");
    assert.ok(rejected.some((name) => name.endsWith(".txt")));
  } finally {
    await h.cleanup();
  }
});

test("clearing finished jobs leaves the queue and running work alone", async () => {
  const h = await harness();
  try {
    const done = request();
    await enqueueMachineJobRequest(h.dataRoot, done);
    await h.runner.tick();
    h.children[0]!.exit(0);
    await h.runner.tick();
    const running = request({ label: "still running" });
    await enqueueMachineJobRequest(h.dataRoot, running);
    await h.runner.tick();
    const cleared = await h.runner.clearFinished();
    assert.deepEqual(cleared.jobs.map((job) => job.label), ["still running"]);
    const saved = await readMachineSchedulerState(h.dataRoot);
    assert.equal(saved?.jobs.length, 1);
    assert.ok((await readFile(machineSchedulerPaths(h.dataRoot).state, "utf8")).includes("still running"));
  } finally {
    await h.cleanup();
  }
});
