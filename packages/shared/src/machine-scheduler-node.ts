// Files of the machine scheduler (specs/machine-scheduler.md): one data folder under Orvlet's data
// root. `inbox/` takes one validated request per file from any agent process; `state.json` is the
// runner's snapshot, replaced atomically after every change; `runner.lock` names the one host that
// runs jobs, so a second Orvlet window observes the same queue instead of starting a second one.
import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  machineJobRequestSchema,
  machineSchedulerStateSchema,
  type MachineJobRequest,
  type MachineSchedulerStateFile,
} from "./machine-scheduler-protocol.js";

const STATE_FILE = "state.json";
const INBOX_DIR = "inbox";
const REJECTED_DIR = "rejected";
const CANCEL_DIR = "cancel";
const LOCK_FILE = "runner.lock";

export interface MachineSchedulerPaths {
  readonly dir: string;
  readonly state: string;
  readonly inbox: string;
  readonly rejected: string;
  readonly cancel: string;
  readonly lock: string;
}

export function machineSchedulerPaths(dataRoot: string): MachineSchedulerPaths {
  const dir = join(dataRoot, "machine-scheduler");
  return {
    dir,
    state: join(dir, STATE_FILE),
    inbox: join(dir, INBOX_DIR),
    rejected: join(dir, REJECTED_DIR),
    cancel: join(dir, CANCEL_DIR),
    lock: join(dir, LOCK_FILE),
  };
}

async function writePrivateFile(path: string, text: string): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, text, { mode: 0o600 });
  await rename(temporary, path);
}

export async function readMachineSchedulerState(dataRoot: string): Promise<MachineSchedulerStateFile | undefined> {
  let text: string;
  try {
    text = await readFile(machineSchedulerPaths(dataRoot).state, "utf8");
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw cause;
  }
  try {
    const parsed = machineSchedulerStateSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export async function writeMachineSchedulerState(dataRoot: string, state: MachineSchedulerStateFile): Promise<void> {
  const paths = machineSchedulerPaths(dataRoot);
  await mkdir(paths.dir, { recursive: true, mode: 0o700 });
  await writePrivateFile(paths.state, JSON.stringify(state));
}

/** Writes one request for the runner; the temporary name is never picked up as a request. */
export async function enqueueMachineJobRequest(dataRoot: string, request: MachineJobRequest): Promise<string> {
  const paths = machineSchedulerPaths(dataRoot);
  await mkdir(paths.inbox, { recursive: true, mode: 0o700 });
  const path = join(paths.inbox, `${request.id}.json`);
  await writePrivateFile(path, JSON.stringify(request));
  return path;
}

export interface MachineInboxRead {
  readonly requests: readonly MachineJobRequest[];
  /** Files that were not a valid request; moved aside so they are not read again. */
  readonly rejected: readonly { readonly file: string; readonly reason: string }[];
}

export async function takeMachineJobRequests(dataRoot: string): Promise<MachineInboxRead> {
  const paths = machineSchedulerPaths(dataRoot);
  let names: string[];
  try {
    names = await readdir(paths.inbox);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return { requests: [], rejected: [] };
    throw cause;
  }
  const requests: MachineJobRequest[] = [];
  const rejected: { file: string; reason: string }[] = [];
  for (const name of names.sort()) {
    if (!name.endsWith(".json")) continue;
    const path = join(paths.inbox, name);
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "ENOENT") rejected.push({ file: name, reason: String(cause) });
      continue;
    }
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      await moveRejected(paths, path, name, "The request file is not JSON.");
      rejected.push({ file: name, reason: "The request file is not JSON." });
      continue;
    }
    const parsed = machineJobRequestSchema.safeParse(value);
    if (!parsed.success) {
      const reason = parsed.error.issues[0]?.message ?? "The job request is not valid.";
      await moveRejected(paths, path, name, reason);
      rejected.push({ file: name, reason });
      continue;
    }
    // The runner's answer is the state file; the request itself is consumed now so a restart does
    // not run it twice (a queued job survives in state.json).
    await rm(path, { force: true });
    requests.push(parsed.data);
  }
  return { requests, rejected };
}

async function moveRejected(paths: MachineSchedulerPaths, path: string, name: string, reason: string): Promise<void> {
  await mkdir(paths.rejected, { recursive: true, mode: 0o700 });
  const target = join(paths.rejected, `${name}.${Date.now()}.txt`);
  await writeFile(target, `${reason}\n`, { mode: 0o600 }).catch(() => undefined);
  await rename(path, join(paths.rejected, `${name}.${Date.now()}.json`)).catch(() => undefined);
}

/** Asks the runner to stop one job; the CLI cannot write the runner's state file itself. */
export async function requestMachineJobCancel(dataRoot: string, id: string): Promise<void> {
  const paths = machineSchedulerPaths(dataRoot);
  await mkdir(paths.cancel, { recursive: true, mode: 0o700 });
  await writePrivateFile(join(paths.cancel, `${id}.json`), JSON.stringify({ id }));
}

export async function takeMachineJobCancels(dataRoot: string): Promise<string[]> {
  const paths = machineSchedulerPaths(dataRoot);
  let names: string[];
  try {
    names = await readdir(paths.cancel);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw cause;
  }
  const ids: string[] = [];
  for (const name of names.sort()) {
    if (!name.endsWith(".json")) continue;
    const path = join(paths.cancel, name);
    try {
      const parsed = JSON.parse(await readFile(path, "utf8")) as { id?: unknown };
      if (typeof parsed.id === "string") ids.push(parsed.id);
    } catch {
      // A torn cancel marker is dropped; the job stays as it was.
    }
    await rm(path, { force: true });
  }
  return ids;
}

export interface MachineRunnerLock {
  readonly pid: number;
  readonly startedAt: number;
}

export async function readMachineSchedulerLock(dataRoot: string): Promise<MachineRunnerLock | undefined> {
  try {
    const parsed = JSON.parse(await readFile(machineSchedulerPaths(dataRoot).lock, "utf8")) as Partial<MachineRunnerLock>;
    return typeof parsed.pid === "number" && typeof parsed.startedAt === "number"
      ? { pid: parsed.pid, startedAt: parsed.startedAt }
      : undefined;
  } catch {
    return undefined;
  }
}

/** Takes the runner lock; `held` means a live host already runs this data folder's queue. */
export async function acquireMachineRunnerLock(dataRoot: string, pid: number, now: number): Promise<"acquired" | "held"> {
  const paths = machineSchedulerPaths(dataRoot);
  await mkdir(paths.dir, { recursive: true, mode: 0o700 });
  const body = JSON.stringify({ pid, startedAt: now });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await writeFile(paths.lock, body, { flag: "wx", mode: 0o600 });
      return "acquired";
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "EEXIST") throw cause;
      const current = await readMachineSchedulerLock(dataRoot);
      const age = Date.now() - ((await stat(paths.lock).catch(() => null))?.mtimeMs ?? 0);
      if (!current || !isProcessAlive(current.pid) || age > 60_000) {
        // A host that quit without releasing its lock: take it over.
        await rm(paths.lock, { force: true });
        continue;
      }
      return "held";
    }
  }
  return "held";
}

export async function releaseMachineRunnerLock(dataRoot: string, pid: number): Promise<void> {
  const current = await readMachineSchedulerLock(dataRoot);
  if (current?.pid === pid) await rm(machineSchedulerPaths(dataRoot).lock, { force: true });
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
