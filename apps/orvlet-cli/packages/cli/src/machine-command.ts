// `orvlet machine` (specs/machine-scheduler.md, ledger row 2900): an agent submits its build, app
// run, GPU job or timed benchmark to the Orvlet app's one machine queue and waits for the answer.
// The command writes one request into the queue's inbox and reads the runner's state file; it
// starts nothing itself, so every agent's heavy work is admitted by the same slots and the same
// memory and swap guard. Local files only; nothing is sent anywhere.
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  MACHINE_KIND_MEMORY_BYTES,
  MACHINE_KIND_TIMEOUT_MS,
  MACHINE_JOB_KINDS,
  MACHINE_JOB_PRIORITIES,
  MACHINE_MAX_JOB_MEMORY_BYTES,
  MACHINE_MAX_JOB_TIMEOUT_MS,
  formatBytes,
  type MachineJob,
  type MachineJobKind,
  type MachineJobPriority,
} from "@orvlet/shared/machine-scheduler";
import {
  MACHINE_JOB_ID_PATTERN,
  machineJobRequestSchema,
  type MachineJobRequest,
  type MachineSchedulerStateFile,
} from "@orvlet/shared/machine-scheduler-protocol";
import {
  buildMachineSchedulerSnapshot,
  type MachineSchedulerSnapshot,
} from "@orvlet/shared/machine-scheduler-snapshot";
import {
  enqueueMachineJobRequest,
  readMachineSchedulerState,
  requestMachineJobCancel,
} from "@orvlet/shared/machine-scheduler-node";

const USAGE = `Usage:
  orvlet machine run [options] -- <command> [args...]
      Submit a job and wait for it. Options:
        --kind build|app|gpu|bench   What the job is (default: build)
        --label <text>               What it is, shown in the queue (default: the command)
        --agent <name>               Who submits it (default: your user name)
        --priority foreground|normal|background   (default: normal)
        --memory <size>              Estimate, for example 16G; the guard reserves it
        --after <id[,id]>            Wait until these jobs succeeded
        --timeout <minutes>          Kill the job after this long (per kind by default)
        --data-root <dir>            The app's data folder (default: $ORVLET_DATA_BASE_DIR or ~ plus .orvlet)
        --json                       Print the job as JSON
  orvlet machine status [--json] [--data-root <dir>]
      The queue: running jobs, waiting jobs and why, slots, memory and swap.
  orvlet machine wait <id> [--json] [--data-root <dir>]
      Wait for a job submitted earlier.
  orvlet machine cancel <id> [--data-root <dir>]
      Cancel a job and its whole process group.

Exit codes: 0 done, 1 failed, 2 usage, 3 the app's queue is not running, 4 cancelled, 5 timed out.
Nothing runs outside the Orvlet app: the Local Host admits and spawns every job.`;

const EXIT_USAGE = 2;
const EXIT_NOT_RUNNING = 3;
const EXIT_CANCELLED = 4;
const EXIT_TIMED_OUT = 5;
const WAIT_POLL_MS = 500;
const RUNNER_STALE_MS = 20_000;

export interface MachineCommandContext {
  argv: readonly string[];
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
  cwd: string;
  version: string;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** `$ORVLET_DATA_BASE_DIR` (or home) plus `.orvlet`, the folder the desktop's Local Host uses. */
export function machineDataRoot(env: NodeJS.ProcessEnv, explicit?: string): string {
  if (explicit) return isAbsolute(explicit) ? explicit : resolve(explicit);
  return join(env.ORVLET_DATA_BASE_DIR?.trim() || homedir(), ".orvlet");
}

/** "16G", "1536M", "4096" → bytes; undefined for anything else. */
export function parseMemoryBytes(text: string): number | undefined {
  const match = /^(\d+(?:\.\d+)?)([KMGTP]?)B?$/iu.exec(text.trim());
  if (!match) return undefined;
  const scale = { "": 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4, P: 1024 ** 5 }[
    match[2]!.toUpperCase() as "" | "K" | "M" | "G" | "T" | "P"
  ];
  return Math.round(Number(match[1]) * scale);
}

function jobId(now: number): string {
  return `job_${now.toString(36)}${Math.floor(Math.random() * 0xffffff).toString(36).padStart(5, "0")}`;
}

function snapshotOf(state: MachineSchedulerStateFile, now: number): MachineSchedulerSnapshot {
  return buildMachineSchedulerSnapshot({ jobs: state.jobs, memory: state.memory, runner: state.runner, now });
}

function newestState(age: number, now: number): string | undefined {
  return now - age > RUNNER_STALE_MS ? "The Orvlet app's machine queue is not running: open Orvlet and try again." : undefined;
}

function jobLine(snapshot: MachineSchedulerSnapshot, job: MachineJob, now: number): string {
  const position = snapshot.positions[job.id];
  const where = job.state === "queued" && position !== undefined ? `${position}.` : "   ";
  const waited = job.state === "running" && job.startedAt !== undefined ? now - job.startedAt : now - job.createdAt;
  const time = waited < 60_000 ? `${Math.floor(waited / 1000)}s` : `${Math.floor(waited / 60_000)}m`;
  const why = job.state === "running" ? `running ${time}` : job.state === "deadlocked" ? `deadlock: ${job.reason ?? "unresolved"}` : `${time}: ${snapshot.waits[job.id] ?? "queued"}`;
  return `${where} ${job.kind.padEnd(5)} ${job.label} — ${job.agent} — ${why}`;
}

function printStatus(snapshot: MachineSchedulerSnapshot, stdout: NodeJS.WritableStream, now: number): void {
  const running = snapshot.jobs.filter((job) => job.state === "running").length;
  const queued = snapshot.jobs.filter((job) => job.state === "queued").length;
  const deadlocked = snapshot.jobs.filter((job) => job.state === "deadlocked").length;
  const memory = snapshot.memory;
  stdout.write(
    `Machine queue: ${running} running · ${queued} waiting${deadlocked > 0 ? ` · ${deadlocked} deadlocked` : ""}${snapshot.runner === "observer" ? " (another Orvlet window runs it)" : ""}\n`,
  );
  if (memory) {
    stdout.write(`Memory: ${formatBytes(memory.availableBytes)} available of ${formatBytes(memory.totalBytes)} · ${formatBytes(memory.swapUsedBytes)} swapped\n`);
  }
  stdout.write(
    `Slots: ${(["build", "app", "gpu", "bench"] as const).map((kind) => `${kind} ${snapshot.slots[kind].inUse}/${snapshot.slots[kind].limit}`).join(" · ")}\n`,
  );
  if (!snapshot.guard.ok && snapshot.guard.reason) stdout.write(`Paused: ${snapshot.guard.reason}\n`);
  const active = snapshot.jobs.filter((job) => job.state === "running" || job.state === "queued" || job.state === "deadlocked");
  for (const job of active) stdout.write(`${jobLine(snapshot, job, now)}\n`);
  if (active.length === 0) stdout.write("No jobs are queued.\n");
}

function printFinished(job: MachineJob, stdout: NodeJS.WritableStream): void {
  stdout.write(`${job.state === "done" ? "Done" : job.state === "cancelled" ? "Cancelled" : "Failed"}: ${job.label} (${job.id})\n`);
  if (job.reason) stdout.write(`${job.reason}\n`);
  if (job.exitCode !== undefined) stdout.write(`Exit code: ${job.exitCode}\n`);
  if (job.outputTail && job.outputTail.length > 0) stdout.write(`${job.outputTail.join("\n")}\n`);
}

function exitFor(job: MachineJob): number {
  if (job.state === "done") return 0;
  if (job.state === "cancelled") return EXIT_CANCELLED;
  return 1;
}

function error(stderr: NodeJS.WritableStream, text: string): number {
  stderr.write(`${text}\n`);
  return EXIT_USAGE;
}

async function waitForJob(
  context: MachineCommandContext,
  request: MachineJobRequest,
  dataRoot: string,
  deadline: number,
): Promise<number> {
  const now = context.now ?? Date.now;
  const sleep = context.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const missingSince = now();
  for (;;) {
    const state = await readMachineSchedulerState(dataRoot);
    if (!state) {
      context.stderr.write("The Orvlet app's machine queue is not running: open Orvlet and try again.\n");
      return EXIT_NOT_RUNNING;
    }
    const stale = newestState(state.updatedAt, now());
    if (stale) {
      context.stderr.write(`${stale}\n`);
      return EXIT_NOT_RUNNING;
    }
    const job = state.jobs.find((candidate) => candidate.id === request.id);
    if (!job) {
      // The runner ingests the inbox within a tick; only a job that never appears is an error.
      if (now() - missingSince < 5_000) {
        await sleep(WAIT_POLL_MS);
        continue;
      }
      context.stderr.write(`The queue does not list ${request.id}; it may have been cleared.\n`);
      return EXIT_NOT_RUNNING;
    }
    if (["done", "failed", "cancelled", "deadlocked"].includes(job.state)) {
      printFinished(job, context.stdout);
      return exitFor(job);
    }
    if (now() >= deadline) {
      context.stderr.write(`Still ${job.state} after the wait; cancel it with orvlet machine cancel ${job.id}.\n`);
      return EXIT_TIMED_OUT;
    }
    await sleep(WAIT_POLL_MS);
  }
}

/** `wait` and `cancel` for one job: poll the queue until it settles, or ask the runner to stop it. */
async function runWaitOrCancel(
  context: MachineCommandContext,
  command: "wait" | "cancel",
  id: string,
  dataRoot: string,
  at: number,
  readState: () => Promise<MachineSchedulerStateFile | undefined>,
  now: () => number,
): Promise<number> {
  if (command === "cancel") {
    const state = await readState();
    const job = state?.jobs.find((candidate) => candidate.id === id);
    if (!state || !job) return error(context.stderr, `No job ${id} in the queue.`);
    await requestMachineJobCancel(dataRoot, id);
    const sleep = context.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
    // Bounded polling (10 s): a plain `for (;;)` is mis-read as non-terminating by the CLI's linter,
    // and a bounded loop states the stop time anyway.
    const polls = Math.max(1, Math.ceil(10_000 / WAIT_POLL_MS));
    for (let poll = 0; poll < polls; poll += 1) {
      const next = await readState();
      const current = next?.jobs.find((candidate) => candidate.id === id);
      if (current && ["done", "failed", "cancelled", "deadlocked"].includes(current.state)) {
        printFinished(current, context.stdout);
        return exitFor(current);
      }
      if (now() >= at + 10_000) break;
      await sleep(WAIT_POLL_MS);
    }
    context.stderr.write(`The runner did not stop ${id} in time; it may be busy.\n`);
    return EXIT_TIMED_OUT;
  }
  const state = await readState();
  const job = state?.jobs.find((candidate) => candidate.id === id);
  if (!state || !job) return error(context.stderr, `No job ${id} in the queue.`);
  if (["done", "failed", "cancelled", "deadlocked"].includes(job.state)) {
    printFinished(job, context.stdout);
    return exitFor(job);
  }
  return await waitForJob(
    context,
    {
      version: 1, id, kind: job.kind, label: job.label, agent: job.agent, priority: job.priority, argv: job.argv,
      ...(job.cwd ? { cwd: job.cwd } : {}), memoryBytes: job.memoryBytes, needs: job.needs, timeoutMs: job.timeoutMs, createdAt: job.createdAt,
    },
    dataRoot,
    at + job.timeoutMs + 60_000,
  );
}

export async function runMachineCommand(context: MachineCommandContext): Promise<number> {
  const now = context.now ?? Date.now;
  const command = context.argv[0];
  if (command === undefined || command === "help" || command === "--help" || command === "-h") {
    context.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (command !== "run" && command !== "status" && command !== "wait" && command !== "cancel") {
    return error(context.stderr, `Unknown machine command: ${command}\n\n${USAGE}`);
  }
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: context.argv.slice(1),
      allowPositionals: true,
      strict: true,
      options: {
        kind: { type: "string", default: "build" },
        label: { type: "string" },
        agent: { type: "string" },
        priority: { type: "string", default: "normal" },
        memory: { type: "string" },
        after: { type: "string" },
        timeout: { type: "string" },
        "data-root": { type: "string" },
        json: { type: "boolean", default: false },
      },
    });
  } catch (cause) {
    return error(context.stderr, cause instanceof Error ? cause.message : String(cause));
  }
  const values = parsed.values as {
    kind: string;
    label?: string;
    agent?: string;
    priority: string;
    memory?: string;
    after?: string;
    timeout?: string;
    "data-root"?: string;
    json: boolean;
  };
  const dataRoot = machineDataRoot(context.env, values["data-root"]);
  const at = now();
  const readState = async (): Promise<MachineSchedulerStateFile | undefined> => readMachineSchedulerState(dataRoot);

  if (command === "status") {
    const state = await readState();
    if (!state) return error(context.stderr, "The Orvlet app's machine queue has not run yet: open Orvlet first.");
    const stale = newestState(state.updatedAt, at);
    if (stale) return error(context.stderr, stale);
    const snapshot = snapshotOf(state, at);
    if (values.json) context.stdout.write(`${JSON.stringify(snapshot, null, 2)}\n`);
    else printStatus(snapshot, context.stdout, at);
    return 0;
  }

  if (command === "wait" || command === "cancel") {
    const id = parsed.positionals[0];
    if (id === undefined || !MACHINE_JOB_ID_PATTERN.test(id)) return error(context.stderr, `Not a job id: ${JSON.stringify(id)}`);
    return await runWaitOrCancel(context, command, id, dataRoot, at, readState, now);
  }

  // run
  if (!(MACHINE_JOB_KINDS as readonly string[]).includes(values.kind)) {
    return error(context.stderr, `--kind must be one of ${MACHINE_JOB_KINDS.join(", ")}.`);
  }
  if (!(MACHINE_JOB_PRIORITIES as readonly string[]).includes(values.priority)) {
    return error(context.stderr, `--priority must be one of ${MACHINE_JOB_PRIORITIES.join(", ")}.`);
  }
  const kind = values.kind as MachineJobKind;
  const argv = parsed.positionals;
  if (argv.length === 0) return error(context.stderr, `Nothing to run.\n\n${USAGE}`);
  const memoryBytes = values.memory === undefined ? MACHINE_KIND_MEMORY_BYTES[kind] : parseMemoryBytes(values.memory);
  if (memoryBytes === undefined || memoryBytes <= 0 || memoryBytes > MACHINE_MAX_JOB_MEMORY_BYTES) {
    return error(context.stderr, `--memory must be a size between 1 and ${formatBytes(MACHINE_MAX_JOB_MEMORY_BYTES)}.`);
  }
  const timeoutMinutes = values.timeout === undefined ? undefined : Number(values.timeout);
  if (timeoutMinutes !== undefined && (!Number.isFinite(timeoutMinutes) || timeoutMinutes <= 0 || timeoutMinutes * 60_000 > MACHINE_MAX_JOB_TIMEOUT_MS)) {
    return error(context.stderr, `--timeout must be minutes between 1 and ${MACHINE_MAX_JOB_TIMEOUT_MS / 60_000}.`);
  }
  const needs = (values.after ?? "").split(",").map((entry) => entry.trim()).filter(Boolean);
  if (needs.some((id) => !MACHINE_JOB_ID_PATTERN.test(id))) return error(context.stderr, "--after takes comma-separated job ids.");
  const label = (values.label ?? argv.join(" ")).trim().slice(0, 200);
  const request: MachineJobRequest = {
    version: 1,
    id: jobId(at),
    kind,
    label,
    agent: (values.agent ?? context.env.ORVLET_AGENT_LABEL?.trim() ?? context.env.USER?.trim() ?? "user").slice(0, 64),
    priority: values.priority as MachineJobPriority,
    argv,
    cwd: context.cwd,
    memoryBytes,
    needs,
    timeoutMs: timeoutMinutes === undefined ? MACHINE_KIND_TIMEOUT_MS[kind] : Math.round(timeoutMinutes * 60_000),
    createdAt: at,
  };
  const problem = machineJobRequestSchema.safeParse(request);
  if (!problem.success) return error(context.stderr, problem.error.issues[0]?.message ?? "The job request is not valid.");
  const state = await readState();
  if (!state) {
    context.stderr.write("The Orvlet app's machine queue is not running: open Orvlet and try again.\n");
    return EXIT_NOT_RUNNING;
  }
  const stale = newestState(state.updatedAt, at);
  if (stale) {
    context.stderr.write(`${stale}\n`);
    return EXIT_NOT_RUNNING;
  }
  await enqueueMachineJobRequest(dataRoot, request);
  context.stdout.write(`Queued ${request.id}: ${kind} · ${label} · agent ${request.agent}\n`);
  const code = await waitForJob(context, request, dataRoot, at + request.timeoutMs + 60_000);
  if (values.json) {
    const final = await readState();
    const job = final?.jobs.find((candidate) => candidate.id === request.id);
    if (job) context.stdout.write(`${JSON.stringify(job, null, 2)}\n`);
  }
  return code;
}
