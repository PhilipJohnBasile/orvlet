// State of `orvlet routines` on a runner (specs/remote-scheduled-routines.md): ~/.orvlet/routines of
// the runner user, owned by these commands. Files are replaced atomically; locks are files created
// exclusively that hold a process id and its start time (routine-locks.ts).

import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { writePrivateJson } from "@orvlet/adapters/environments";

export const ROUTINE_ID_PATTERN = /^rt-[0-9a-f]{12}$/u;
export const ROUTINE_RUN_ID_PATTERN = /^run-[0-9a-f]{12}$/u;
export const ROUTINE_MODES = ["plan", "build", "edit"] as const;
export const ROUTINE_RUNS_KEPT = 50;
export const ROUTINE_MAX_TIMEOUT_MINUTES = 1_440;

export const routineSchema = z.object({
  id: z.string().regex(ROUTINE_ID_PATTERN),
  name: z.string().min(1).max(80),
  cron: z.string().min(1).max(200),
  prompt: z.string().min(1).max(64 * 1024),
  cwd: z.string().min(1),
  mode: z.enum(ROUTINE_MODES),
  timeoutMinutes: z.number().int().min(1).max(ROUTINE_MAX_TIMEOUT_MINUTES),
  env: z.record(z.string(), z.string()),
  enabled: z.boolean(),
  createdAt: z.string(),
  /** Stable CronCreate admission key; absent for person-created and legacy routines. */
  createRequestKey: z.string().regex(/^[0-9a-f]{64}$/u).optional(),
  /** Optional model explicitly selected by the session that created this routine. */
  selectedModel: z.string().min(1).optional(),
  lastScheduledFor: z.string().optional(),
});
export type Routine = z.infer<typeof routineSchema>;
const routinesFileSchema = z.object({ version: z.literal(1), routines: z.array(routineSchema) });

export const runRecordSchema = z.object({
  runId: z.string().regex(ROUTINE_RUN_ID_PATTERN),
  routineId: z.string().regex(ROUTINE_ID_PATTERN),
  scheduledFor: z.string().optional(),
  trigger: z.enum(["schedule", "manual"]),
  caughtUp: z.boolean(),
  startedAt: z.string(),
  finishedAt: z.string().optional(),
  status: z.enum(["running", "succeeded", "failed", "timed_out", "cancelled", "skipped"]),
  exitCode: z.number().int().nullable().optional(),
  sessionId: z.string().optional(),
  reason: z.string().optional(),
  /** Where the run executed (row 793, "Execution destination"); absent in records of older versions. */
  host: z.string().optional(),
  user: z.string().optional(),
  cwd: z.string().optional(),
  /** Process id of the `orvlet routines run` process that owns the run while it is running. */
  pid: z.number().int().optional(),
});
export type RunRecord = z.infer<typeof runRecordSchema>;

export interface RoutinePaths {
  root: string;
  file: string;
  runs: string;
  tickLock: string;
  cronLock: string;
}

export function routinePaths(env: NodeJS.ProcessEnv = process.env): RoutinePaths {
  const root = join(env.HOME?.trim() || homedir(), ".orvlet", "routines");
  return {
    root,
    file: join(root, "routines.json"),
    runs: join(root, "runs"),
    tickLock: join(root, "tick.lock"),
    cronLock: join(root, "cron.lock"),
  };
}

export function newRoutineId(): string {
  return `rt-${randomBytes(6).toString("hex")}`;
}

export function newRunId(): string {
  return `run-${randomBytes(6).toString("hex")}`;
}

export async function readRoutines(paths: RoutinePaths): Promise<Routine[]> {
  let text: string;
  try {
    text = await readFile(paths.file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const parsed = routinesFileSchema.safeParse(JSON.parse(text));
  if (!parsed.success) throw new Error(`${paths.file} is not valid; it was left unchanged.`);
  return parsed.data.routines;
}

export async function writeRoutines(paths: RoutinePaths, routines: readonly Routine[]): Promise<void> {
  await writePrivateJson(paths.file, { version: 1, routines });
}

export function runFolder(paths: RoutinePaths, routineId: string, runId: string): string {
  return join(paths.runs, routineId, runId);
}

/** `orvlet routines cancel` leaves this file in the run folder before signalling the run. */
export function cancelRequestPath(paths: RoutinePaths, routineId: string, runId: string): string {
  return join(runFolder(paths, routineId, runId), "cancel-request.json");
}

export async function writeRunRecord(paths: RoutinePaths, record: RunRecord): Promise<void> {
  const folder = runFolder(paths, record.routineId, record.runId);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  await writePrivateJson(join(folder, "record.json"), record);
}

/** One run's record, or undefined when it is missing or not readable. */
export async function readRunRecord(paths: RoutinePaths, routineId: string, runId: string): Promise<RunRecord | undefined> {
  try {
    const parsed = runRecordSchema.safeParse(JSON.parse(await readFile(join(runFolder(paths, routineId, runId), "record.json"), "utf8")));
    return parsed.success ? parsed.data : undefined;
  } catch {
    // A run folder without a readable record (for example still being created) is skipped.
    return undefined;
  }
}

/** Runs of a routine, newest first. */
export async function readRunRecords(paths: RoutinePaths, routineId: string): Promise<RunRecord[]> {
  let names: string[];
  try {
    names = await readdir(join(paths.runs, routineId));
  } catch {
    return [];
  }
  const records: RunRecord[] = [];
  for (const name of names) {
    if (!ROUTINE_RUN_ID_PATTERN.test(name)) continue;
    const record = await readRunRecord(paths, routineId, name);
    if (record) records.push(record);
  }
  return records.sort((left, right) => right.startedAt.localeCompare(left.startedAt));
}

/** Keeps the newest runs of a routine. */
export async function pruneRuns(paths: RoutinePaths, routineId: string): Promise<void> {
  const records = await readRunRecords(paths, routineId);
  for (const record of records.slice(ROUTINE_RUNS_KEPT)) {
    if (record.status === "running") continue;
    await rm(runFolder(paths, routineId, record.runId), { recursive: true, force: true });
  }
}

import { acquireLock } from "./routine-locks.js";

export { acquireLock, lockHeld } from "./routine-locks.js";

export function routineLockPath(paths: RoutinePaths, routineId: string): string {
  return join(paths.runs, routineId, "run.lock");
}

/** Mutations and tick hold the state lock; a second writer waits up to ten seconds. */
export async function withStateLock<T>(paths: RoutinePaths, action: () => Promise<T>, lockPath = paths.tickLock): Promise<T> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const release = await acquireLock(lockPath);
    if (release) {
      try {
        return await action();
      } finally {
        await release();
      }
    }
    if (Date.now() > deadline) throw new Error("Another orvlet routines command is changing the routines. Try again.");
    await new Promise((done) => setTimeout(done, 100));
  }
}
