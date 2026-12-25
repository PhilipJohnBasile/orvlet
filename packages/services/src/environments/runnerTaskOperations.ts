// Local Host owner of a project's runner tasks (specs/cloud-runner-sessions.md, "Desktop: Runner
// tasks"). Every request is runtime-validated here and scoped to the project's repository root; the
// snapshot, runner scripts, records, fetch, diff and apply are the one shared implementation that
// `orvlet env` also runs, with the same records file.
import {
  RUNNER_TASK_DIFF_DISPLAY_MAX_BYTES,
  RUNNER_TASKS_LOCAL_HOST_ONLY_MESSAGE,
  RUNNER_TASKS_NOT_A_REPOSITORY_MESSAGE,
  runnerTaskListRequestSchema,
  runnerTaskStartRequestSchema,
  runnerTaskTargetSchema,
  type RunnerTaskSummary,
} from "@orvlet/shared";
import {
  RunnerTaskError,
  applyRunnerTask,
  diffRunnerTask,
  fetchRunnerTask,
  findRunnerTask,
  listRunnerTasks,
  readRunnerTask,
  runnerTaskRepositoryRoot,
  startRunnerTask,
  type LiveState,
  type RunnerTaskHost,
  type RunnerTaskRecord,
} from "@orvlet/shared/node/runner-tasks";
import type { z } from "zod";
import type { RunnerTaskOperations } from "./environment.js";

export interface CreateRunnerTaskServiceOptions {
  /** Host environment: `HOME` locates `~/.orvlet/cli`; ssh and Git run with it. */
  env?: NodeJS.ProcessEnv;
  sshProgram?: string;
  now?: () => Date;
}

function parseRequest<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `${issue.path.length > 0 ? `${issue.path.join(".")}: ` : ""}${issue.message}`)
      .join("; ");
    throw new RunnerTaskError(`The runner task request is not valid: ${detail}`);
  }
  return parsed.data;
}

/** Only the fields the transport defines reach the renderer. */
function summarize(record: RunnerTaskRecord, live: LiveState | null = null, note: string | null = null): RunnerTaskSummary {
  return {
    id: record.id,
    environment: record.environment,
    runnerIdentity: record.runnerIdentity,
    localRoot: record.localRoot,
    mode: record.mode,
    startedAt: record.startedAt,
    snapshotHistory: record.snapshotHistory !== false,
    leftOut: [...(record.leftOut ?? [])],
    fetchedBranch: record.fetchedBranch ?? null,
    appliedAt: record.appliedAt ?? null,
    live: live ? { state: live.state, ...(live.exitCode !== undefined ? { exitCode: live.exitCode } : {}) } : null,
    note,
  };
}

export function createRunnerTaskService(options: CreateRunnerTaskServiceOptions = {}): RunnerTaskOperations {
  const host: RunnerTaskHost = {
    env: options.env ?? process.env,
    ...(options.sshProgram ? { sshProgram: options.sshProgram } : {}),
    ...(options.now ? { now: options.now } : {}),
  };

  /** The record, only when it was started from this project's repository. */
  async function taskOfProject(input: unknown): Promise<RunnerTaskRecord> {
    const request = parseRequest(runnerTaskTargetSchema, input);
    const record = await findRunnerTask(host, request.id);
    const root = await runnerTaskRepositoryRoot(host, request.workspacePath);
    if (root !== record.localRoot) {
      throw new RunnerTaskError(`Runner task ${record.id} was started from ${record.localRoot}, not from this project.`);
    }
    return record;
  }

  return {
    async listRunnerTasks(input) {
      const request = parseRequest(runnerTaskListRequestSchema, input);
      const repositoryRoot = await runnerTaskRepositoryRoot(host, request.workspacePath);
      if (!repositoryRoot) return { repositoryRoot: null, tasks: [] };
      const entries = await listRunnerTasks(host, { localRoot: repositoryRoot, status: request.status !== false });
      const tasks = entries
        .map((entry) => summarize(entry.record, entry.live, entry.note))
        .sort((left, right) => right.startedAt.localeCompare(left.startedAt));
      return { repositoryRoot, tasks };
    },

    async startRunnerTask(input) {
      const request = parseRequest(runnerTaskStartRequestSchema, input);
      if (!(await runnerTaskRepositoryRoot(host, request.workspacePath))) throw new RunnerTaskError(RUNNER_TASKS_NOT_A_REPOSITORY_MESSAGE);
      const started = await startRunnerTask(host, {
        environment: request.environment,
        expectedIdentity: request.expectedIdentity,
        cwd: request.workspacePath,
        instruction: request.instruction,
        mode: request.mode,
        history: request.history,
      });
      return { task: summarize(started.record), leftOut: started.leftOut };
    },

    async getRunnerTask(input) {
      const record = await taskOfProject(input);
      const view = await readRunnerTask(host, record);
      return {
        task: summarize(record, view.detail?.live ?? null, view.note),
        remoteSessionId: view.detail?.remoteSessionId ?? null,
        lastMessage: view.detail?.lastMessage ?? "",
        stderrTail: view.detail?.stderrTail ?? "",
      };
    },

    async fetchRunnerTask(input) {
      const record = await taskOfProject(input);
      const fetched = await fetchRunnerTask(host, record);
      return { task: summarize(fetched.record), branch: fetched.branch, leftOut: fetched.leftOut, stat: fetched.stat };
    },

    async diffRunnerTask(input) {
      const record = await taskOfProject(input);
      const changes = await diffRunnerTask(host, record, { maxBytes: RUNNER_TASK_DIFF_DISPLAY_MAX_BYTES });
      return {
        task: summarize(changes.record),
        from: changes.from,
        to: changes.to,
        files: changes.files,
        stat: changes.stat,
        patch: changes.patch,
        truncated: changes.truncated,
      };
    },

    async applyRunnerTask(input) {
      const record = await taskOfProject(input);
      const applied = await applyRunnerTask(host, record);
      return { task: summarize(applied.record), files: applied.files, stat: applied.stat, changed: applied.changed };
    },
  };
}

/**
 * The runner task operations `IEnvironmentService` exposes. Omitted (`undefined`): the Local Host
 * runs them with its own environment, created on first use. `null`: this Host does not own runner
 * tasks (a desktop-attached remote Host) and refuses every call.
 */
export function runnerTaskOperations(configured: RunnerTaskOperations | null | undefined): RunnerTaskOperations {
  if (configured === null) {
    const refuse = async (): Promise<never> => {
      throw new RunnerTaskError(RUNNER_TASKS_LOCAL_HOST_ONLY_MESSAGE);
    };
    return {
      listRunnerTasks: refuse,
      startRunnerTask: refuse,
      getRunnerTask: refuse,
      fetchRunnerTask: refuse,
      diffRunnerTask: refuse,
      applyRunnerTask: refuse,
    };
  }
  let service = configured;
  const owner = () => (service ??= createRunnerTaskService());
  return {
    listRunnerTasks: (request) => owner().listRunnerTasks(request),
    startRunnerTask: (request) => owner().startRunnerTask(request),
    getRunnerTask: (request) => owner().getRunnerTask(request),
    fetchRunnerTask: (request) => owner().fetchRunnerTask(request),
    diffRunnerTask: (request) => owner().diffRunnerTask(request),
    applyRunnerTask: (request) => owner().applyRunnerTask(request),
  };
}

/** Adds the runner task operations to the environment service so `IEnvironmentService` is one channel. */
export function withRunnerTaskOperations<T extends object>(
  service: T,
  configured: RunnerTaskOperations | null | undefined,
): T & RunnerTaskOperations {
  return Object.assign(service, runnerTaskOperations(configured));
}
