// Listing and reading runner tasks (specs/cloud-runner-sessions.md, "Following and fetching"). A
// record is queried only on the runner identity it was started on; one connection per environment.
import { readRunnerEnvironments, runScriptOnRunner, runnerEnvironmentPaths, type RunnerEnvironment } from "../runner-environments/index.js";
import { RunnerTaskError } from "./errors.js";
import { RUNNER_SCRIPT_TIMEOUT_MS, recordsPath, runnerFailure, sshOptions, type RunnerTaskHost } from "./host.js";
import { currentEnvironment, parseDetail, parseStatusLines, type LiveState, type RunnerTaskDetail } from "./presentation.js";
import { readRecords, type RunnerTaskRecord } from "./records.js";
import { RUNNER_TASK_ID_PATTERN, buildCancelScript, buildDetailScript, buildStatusScript } from "./scripts.js";

export const RUNNER_NOT_REACHABLE_NOTE = "runner not reachable";

export interface RunnerTaskListEntry {
  record: RunnerTaskRecord;
  /** The runner's answer; null when it was not asked (see `note`). */
  live: LiveState | null;
  /** Why the runner was not asked or did not answer. */
  note: string | null;
}

export interface ListRunnerTasksOptions {
  environment?: string;
  /** Only records started from this repository root. */
  localRoot?: string;
  /** Ask the runners (default). False lists the local records without connecting. */
  status?: boolean;
}

export async function listRunnerTasks(host: RunnerTaskHost, options: ListRunnerTasksOptions = {}): Promise<RunnerTaskListEntry[]> {
  const records = (await readRecords(recordsPath(host))).filter(
    (record) =>
      (options.environment === undefined || record.environment === options.environment) &&
      (options.localRoot === undefined || record.localRoot === options.localRoot),
  );
  const live = new Map<string, LiveState>();
  const notes = new Map<string, string>();
  if (options.status !== false && records.length > 0) {
    const environments = await readRunnerEnvironments(runnerEnvironmentPaths(host.env).file);
    const groups = new Map<string, { environment: RunnerEnvironment; ids: string[] }>();
    for (const record of records) {
      const environment = currentEnvironment(record, environments);
      if (typeof environment === "string") {
        notes.set(record.id, environment);
        continue;
      }
      const group = groups.get(environment.name) ?? { environment, ids: [] };
      group.ids.push(record.id);
      groups.set(environment.name, group);
    }
    await Promise.all(
      [...groups.values()].map(async ({ environment, ids }) => {
        const result = await runScriptOnRunner(environment, buildStatusScript(environment, ids), sshOptions(host, RUNNER_SCRIPT_TIMEOUT_MS));
        if (result.exitCode !== 0) {
          for (const id of ids) notes.set(id, RUNNER_NOT_REACHABLE_NOTE);
          return;
        }
        for (const [id, state] of parseStatusLines(result.stdout)) live.set(id, state);
      }),
    );
  }
  return records.map((record) => ({ record, live: live.get(record.id) ?? null, note: notes.get(record.id) ?? null }));
}

/** The record of a task started from this Mac, or a refusal naming why there is none. */
export async function findRunnerTask(host: RunnerTaskHost, id: string): Promise<RunnerTaskRecord> {
  if (!RUNNER_TASK_ID_PATTERN.test(id)) throw new RunnerTaskError("A runner task id is r- and 12 hexadecimal characters.", 2);
  const record = (await readRecords(recordsPath(host))).find((candidate) => candidate.id === id);
  if (!record) throw new RunnerTaskError(`No runner task ${id} was started from this Mac.`);
  return record;
}

export interface RunnerTaskView {
  record: RunnerTaskRecord;
  /** The runner's state, final message and stderr tail; null when it was not asked. */
  detail: RunnerTaskDetail | null;
  /** Why it was not asked (the environment was removed or now names another runner). */
  note: string | null;
}

/** Reads the task on the runner it was started on; refuses when that runner cannot be read. */
export async function readRunnerTask(host: RunnerTaskHost, record: RunnerTaskRecord): Promise<RunnerTaskView> {
  const environment = currentEnvironment(record, await readRunnerEnvironments(runnerEnvironmentPaths(host.env).file));
  if (typeof environment === "string") return { record, detail: null, note: environment };
  const result = await runScriptOnRunner(environment, buildDetailScript(environment, record.id), sshOptions(host, RUNNER_SCRIPT_TIMEOUT_MS));
  if (result.exitCode !== 0) throw new RunnerTaskError(runnerFailure(environment, result, "read the runner task").message);
  return { record, detail: parseDetail(result.stdout), note: null };
}

/**
 * Stops a recorded task on the runner it was started on (specs/runner-scheduled-automations-row1361.md).
 * Refuses when the environment now names another runner; true when it was running and was stopped.
 */
export async function cancelRunnerTask(host: RunnerTaskHost, record: RunnerTaskRecord): Promise<boolean> {
  const environment = currentEnvironment(record, await readRunnerEnvironments(runnerEnvironmentPaths(host.env).file));
  if (typeof environment === "string") throw new RunnerTaskError(`Runner task ${record.id} cannot be cancelled: ${environment}.`);
  const result = await runScriptOnRunner(environment, buildCancelScript(environment, record.id), sshOptions(host, RUNNER_SCRIPT_TIMEOUT_MS));
  if (result.exitCode !== 0) throw new RunnerTaskError(runnerFailure(environment, result, "cancel the runner task").message);
  return result.stdout.trim().endsWith("cancelled");
}
