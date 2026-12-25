// Presentation of runner tasks in the desktop (specs/cloud-runner-sessions.md, "Desktop: Runner
// tasks"). Pure: status words, which actions a task offers, and a patch split by file.
import type { RunnerTaskMode, RunnerTaskSummary } from "@orvlet/shared";

export type RunnerTaskTone = "running" | "success" | "error" | "muted";

export const RUNNER_TASK_MODE_LABELS: Record<RunnerTaskMode, string> = {
  edit: "Edit",
  plan: "Plan",
  build: "Build",
  yolo: "Full access",
  turbo: "Turbo",
};

export const RUNNER_TASK_FULL_ACCESS_WARNING = "Full access: the runner task runs tools without asking.";
export const RUNNER_TASK_HISTORY_WARNING =
  "Files committed earlier travel with it, including any secret committed and later removed.";

function capitalize(text: string): string {
  return text ? `${text[0]!.toUpperCase()}${text.slice(1)}` : text;
}

/** The status shown for a task: the runner's answer, or why it was not asked. */
export function runnerTaskStatusLabel(task: Pick<RunnerTaskSummary, "live" | "note">): string {
  if (task.note) {
    if (task.note === "runner not reachable") return "Runner not reachable";
    return `${capitalize(task.note)} (not queried)`;
  }
  const live = task.live;
  if (!live) return "Status not checked";
  switch (live.state) {
    case "running":
      return "Running";
    case "stopped":
      return "Stopped";
    case "missing":
      return "No longer on the runner";
    case "finished":
      if (live.exitCode === 0) return "Finished";
      return live.exitCode === undefined ? "Finished (exit code unknown)" : `Failed (exit code ${live.exitCode})`;
  }
}

export function runnerTaskStatusTone(task: Pick<RunnerTaskSummary, "live" | "note">): RunnerTaskTone {
  if (task.note || !task.live) return "muted";
  if (task.live.state === "running") return "running";
  if (task.live.state === "finished" && task.live.exitCode === 0) return "success";
  return task.live.state === "missing" ? "muted" : "error";
}

/** Fetch is offered once the runner reported that the task is no longer running. */
export function canFetchRunnerTask(task: Pick<RunnerTaskSummary, "live" | "note">): boolean {
  return !task.note && (task.live?.state === "finished" || task.live?.state === "stopped");
}

/** Show changes and Apply need a fetched result. */
export function hasFetchedRunnerTask(task: Pick<RunnerTaskSummary, "fetchedBranch">): boolean {
  return task.fetchedBranch !== null;
}

export interface RunnerTaskFilePatch {
  path: string;
  lines: string[];
}

/** Splits a `git diff` patch into its files (`diff --git a/<path> b/<path>` headers). */
export function splitRunnerTaskPatch(patch: string): RunnerTaskFilePatch[] {
  const files: RunnerTaskFilePatch[] = [];
  let current: RunnerTaskFilePatch | null = null;
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) {
      const path = /^diff --git a\/(.+) b\/\1$/u.exec(line)?.[1] ?? line.slice("diff --git ".length);
      current = { path, lines: [] };
      files.push(current);
      continue;
    }
    if (!current) continue;
    // File headers stay out of the preview; the path is the section title.
    if (/^(index |--- |\+\+\+ |new file mode |deleted file mode |old mode |new mode |similarity index )/u.test(line)) continue;
    current.lines.push(line);
  }
  for (const file of files) {
    while (file.lines.length > 0 && file.lines.at(-1) === "") file.lines.pop();
  }
  return files;
}

export function formatRunnerTaskTime(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
}
