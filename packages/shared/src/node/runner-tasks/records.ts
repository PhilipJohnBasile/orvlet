// Local records of runner tasks started from this Mac (specs/cloud-runner-sessions.md):
// ~/.orvlet/cli/runner-tasks.json, written atomically. Every change is one read-modify-write under the
// cross-process file lock, so `orvlet env` and a desktop window never lose each other's record.

import { readFile } from "node:fs/promises";
import { z } from "zod";
import { ORVLET_FILE_LOCK_TIMEOUT_ERROR_CODE } from "../../errors.js";
import { withFileLock } from "../privateFilePersistence.js";
import { writePrivateJson } from "../runner-environments/profiles.js";
import { RunnerTaskError } from "./errors.js";
import { RUNNER_TASK_ID_PATTERN } from "./scripts.js";

export const runnerTaskRecordSchema = z.object({
  id: z.string().regex(RUNNER_TASK_ID_PATTERN),
  environment: z.string(),
  runnerIdentity: z.string(),
  remotePath: z.string(),
  localRoot: z.string(),
  localSessionId: z.string().optional(),
  snapshotRef: z.string(),
  snapshotCommit: z.string(),
  baseCommit: z.string(),
  /** Absent in records made before the option: they were sent with history. */
  snapshotHistory: z.boolean().optional(),
  leftOut: z.array(z.string()).optional(),
  mode: z.enum(["plan", "build", "edit", "yolo", "turbo"]),
  startedAt: z.string(),
  fetchedBranch: z.string().optional(),
  /** The commit the last fetch put on `fetchedBranch` (replayed results). */
  fetchedCommit: z.string().optional(),
  /** The runner's result as the last fetch brought it back (`refs/orvlet/result/<id>`). */
  resultCommit: z.string().optional(),
  /** When `apply` last wrote the runner's changes into the working tree (informational). */
  appliedAt: z.string().optional(),
});
export type RunnerTaskRecord = z.infer<typeof runnerTaskRecordSchema>;
const recordsFileSchema = z.object({ version: z.literal(1), tasks: z.array(runnerTaskRecordSchema) });

export async function readRecords(path: string): Promise<RunnerTaskRecord[]> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  let parsed: ReturnType<typeof recordsFileSchema.safeParse>;
  try {
    parsed = recordsFileSchema.safeParse(JSON.parse(text));
  } catch {
    throw new RunnerTaskError(`${path} is not valid.`);
  }
  if (!parsed.success) throw new RunnerTaskError(`${path} is not valid.`);
  return parsed.data.tasks;
}

/**
 * Changes the records under the file lock. Returning the array it was given (the same instance)
 * writes nothing; a file that does not parse is never overwritten.
 */
export async function updateRecords<T>(
  path: string,
  update: (records: RunnerTaskRecord[]) => { records: RunnerTaskRecord[]; result: T },
): Promise<T> {
  return withFileLock(path, async () => {
    const current = await readRecords(path);
    const { records, result } = update(current);
    if (records !== current) await writePrivateJson(path, recordsFileSchema.parse({ version: 1, tasks: records }));
    return result;
  });
}

/** Adds or replaces the record with the same id. */
export async function saveRecord(path: string, record: RunnerTaskRecord): Promise<void> {
  await updateRecords(path, (records) => ({
    records: [...records.filter((existing) => existing.id !== record.id), record],
    result: undefined,
  }));
}

/** Merges `changes` into the stored record `id` (the stored one wins for every other field). */
export async function patchRecord(path: string, id: string, changes: Partial<RunnerTaskRecord>): Promise<RunnerTaskRecord> {
  return updateRecords(path, (records) => {
    const existing = records.find((record) => record.id === id);
    if (!existing) throw new RunnerTaskError(`No runner task ${id} was started from this Mac.`);
    const next = runnerTaskRecordSchema.parse({ ...existing, ...changes });
    return { records: records.map((record) => (record.id === id ? next : record)), result: next };
  });
}

/** Operations running in this process (the file lock below queues same-process callers instead). */
const activeOperations = new Set<string>();

/**
 * One fetch or apply of a task at a time across the CLI and desktop windows. A second one is refused
 * at once instead of waiting behind a transfer that can take minutes.
 */
export async function withRunnerTaskOperationLock<T>(recordsPath: string, id: string, operation: () => Promise<T>): Promise<T> {
  if (!RUNNER_TASK_ID_PATTERN.test(id)) throw new RunnerTaskError("Invalid runner task id.");
  const busy = () => new RunnerTaskError(`Another fetch or apply of ${id} is running. Try again when it has finished.`);
  const key = `${recordsPath}\0${id}`;
  if (activeOperations.has(key)) throw busy();
  activeOperations.add(key);
  try {
    return await withFileLock(`${recordsPath}.${id}.operation`, operation, { lockMaxWaitMs: 500 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === ORVLET_FILE_LOCK_TIMEOUT_ERROR_CODE) throw busy();
    throw error;
  } finally {
    activeOperations.delete(key);
  }
}
