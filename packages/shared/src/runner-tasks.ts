// Runner tasks over IEnvironmentService (specs/cloud-runner-sessions.md, "Desktop: Runner tasks"):
// transport types and the runtime request schemas only. Nothing here reads a file, runs Git or opens
// SSH; the one Node implementation is `@orvlet/shared/node/runner-tasks`.
import { z } from "zod";

export type RunnerTaskMode = "plan" | "build" | "edit" | "yolo" | "turbo";
export const RUNNER_TASK_MODE_VALUES = ["plan", "build", "edit", "yolo", "turbo"] as const satisfies readonly RunnerTaskMode[];

/** What the runner answered: `finished` carries the exit code of `orvlet exec`. */
export interface RunnerTaskLiveStatus {
  state: "missing" | "running" | "stopped" | "finished";
  exitCode?: number;
}

/** One runner task as the Local Host projects its record (`~/.orvlet/cli/runner-tasks.json`). */
export interface RunnerTaskSummary {
  id: string;
  environment: string;
  /** `ssh://<host>[:<port>]/<directory>` at start time. */
  runnerIdentity: string;
  /** The repository root the task was started from. */
  localRoot: string;
  mode: RunnerTaskMode;
  startedAt: string;
  /** Whether the repository's history was sent. */
  snapshotHistory: boolean;
  /** Files left out of the snapshot because they may contain secrets. */
  leftOut: string[];
  /** Set once fetched: diff and apply are available. */
  fetchedBranch: string | null;
  appliedAt: string | null;
  /** The runner's answer; null when it was not asked (see `note`). */
  live: RunnerTaskLiveStatus | null;
  /** Why the runner was not asked or did not answer ("runner not reachable", "recorded for …"). */
  note: string | null;
}

export interface RunnerTaskList {
  /** The project's repository root; null when the project is not a Git repository. */
  repositoryRoot: string | null;
  /** Newest first. */
  tasks: RunnerTaskSummary[];
}

export interface RunnerTaskDetailView {
  task: RunnerTaskSummary;
  remoteSessionId: string | null;
  lastMessage: string;
  /** The last lines of `stderr.log` (shown when the task is not running). */
  stderrTail: string;
}

export interface RunnerTaskStartResult {
  task: RunnerTaskSummary;
  leftOut: string[];
}

export interface RunnerTaskFetchResult {
  task: RunnerTaskSummary;
  branch: string;
  /** Files of the runner's work left out because they may contain secrets. */
  leftOut: string[];
  stat: string;
}

export interface RunnerTaskChangedFileView {
  path: string;
  /** Null for a binary file. */
  added: number | null;
  deleted: number | null;
}

export interface RunnerTaskDiffView {
  task: RunnerTaskSummary;
  /** Snapshot commit the runner received. */
  from: string;
  /** Result commit it sent back. */
  to: string;
  files: RunnerTaskChangedFileView[];
  stat: string;
  /** At most `RUNNER_TASK_DIFF_DISPLAY_MAX_BYTES`. */
  patch: string;
  truncated: boolean;
}

export interface RunnerTaskApplyResult {
  task: RunnerTaskSummary;
  files: RunnerTaskChangedFileView[];
  stat: string;
  /** False when the runner made no changes (nothing was written). */
  changed: boolean;
}

export const RUNNER_TASK_INSTRUCTION_MAX_CHARS = 100_000;
export const RUNNER_TASK_DIFF_DISPLAY_MAX_BYTES = 2 * 1024 * 1024;
export const RUNNER_TASKS_LOCAL_HOST_ONLY_MESSAGE = "Runner tasks are managed by the Local Host on this Mac.";
export const RUNNER_TASKS_NOT_A_REPOSITORY_MESSAGE =
  "This project is not a Git repository with a commit; runner tasks snapshot a Git repository.";

const workspacePathSchema = z.string().min(1).max(4096);
const runnerTaskIdSchema = z.string().regex(/^r-[0-9a-f]{12}$/u, "A runner task id is r- and 12 hexadecimal characters");

/** `listRunnerTasks`: the project, and whether to ask the runners for status (default true). */
export const runnerTaskListRequestSchema = z.object({ workspacePath: workspacePathSchema, status: z.boolean().optional() }).strict();
export type RunnerTaskListRequest = z.infer<typeof runnerTaskListRequestSchema>;

/** `getRunnerTask`, `fetchRunnerTask`, `diffRunnerTask` and `applyRunnerTask`. */
export const runnerTaskTargetSchema = z.object({ workspacePath: workspacePathSchema, id: runnerTaskIdSchema }).strict();
export type RunnerTaskTarget = z.infer<typeof runnerTaskTargetSchema>;

/** `startRunnerTask`: an instruction for the project on a saved runner environment. */
export const runnerTaskStartRequestSchema = z
  .object({
    workspacePath: workspacePathSchema,
    environment: z.string().min(1).max(63),
    /** The environment identity the user saw; refused when the profile changed since. */
    expectedIdentity: z.string().min(1).max(8192),
    instruction: z.string().trim().min(1, "Write an instruction for the runner task").max(RUNNER_TASK_INSTRUCTION_MAX_CHARS),
    mode: z.enum(RUNNER_TASK_MODE_VALUES),
    history: z.boolean(),
  })
  .strict();
export type RunnerTaskStartRequest = z.input<typeof runnerTaskStartRequestSchema>;
