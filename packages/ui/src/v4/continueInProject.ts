// Continue in another project (row 3079; specs/session-continuation-commands.md): summarize the
// task through its own agent and open a new, linked task in a different open project whose first
// message carries the summary, the files that task touched and a back-link. A session never moves
// between workspaces: the source task and its owner/lease are untouched. Pure apart from the
// injected calls.
import type { SuggestedTaskStartRequest } from "../lib/suggestedTaskStart.js";
import {
  claimContinuationSlot,
  summarizeTaskForContinuation,
  type ContinuationTarget,
  type TaskContinuationDeps,
} from "./sessionContinuation.js";

/** One open project a task can continue in. */
export interface ContinuationProject {
  label: string;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
}

function identityOf(input: { workspacePath: string; workspaceIdentity?: string }): string {
  return input.workspaceIdentity?.trim() || input.workspacePath;
}

/** The open projects other than the source task's own, first occurrence per identity, in tab order. */
export function listContinuationProjects(
  openProjects: readonly ContinuationProject[],
  source: { workspacePath: string; workspaceIdentity?: string },
): ContinuationProject[] {
  const sourceIdentity = identityOf(source);
  const seen = new Set<string>();
  const projects: ContinuationProject[] = [];
  for (const project of openProjects) {
    const identity = identityOf(project);
    if (identity === sourceIdentity || seen.has(identity)) continue;
    seen.add(identity);
    projects.push(project);
  }
  return projects;
}

function oneLine(value: string, max: number): string {
  const flat = value.replace(/\s+/gu, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

const MAX_TOUCHED_FILES = 20;

/** The first message of the new task (an ordinary user message, prefilled and not sent). */
export function buildProjectContinuationFirstMessage(input: {
  title: string;
  sourceProjectLabel: string;
  summary: string;
  touchedPaths: readonly string[];
}): string {
  const files = input.touchedPaths.slice(0, MAX_TOUCHED_FILES);
  return [
    `Continuing from the task "${oneLine(input.title, 120) || "Untitled task"}" in the project ${oneLine(input.sourceProjectLabel, 120)}. That task stays there; this is a new task in this project. Summary of that task:`,
    "",
    input.summary,
    ...(files.length > 0
      ? ["", "Files that task touched:", ...files.map((path) => `- ${path}`)]
      : []),
    "",
    "Continue this work in this project.",
  ].join("\n");
}

export interface ContinueInProjectDeps extends Pick<
  TaskContinuationDeps,
  "readSession" | "generateWorkspaceText"
> {
  startTask(request: SuggestedTaskStartRequest): boolean;
  notify(message: string): void;
}

/**
 * Summarizes the source task and opens the prefilled continuation in the destination project.
 * The source is only read; nothing about it is changed or moved. Never throws.
 */
export async function runContinueInProject(
  deps: ContinueInProjectDeps,
  source: ContinuationTarget & { projectLabel: string },
  destination: ContinuationProject,
): Promise<"started" | "refused" | "failed"> {
  if (identityOf(destination) === identityOf(source)) {
    deps.notify("Choose a different project to continue in.");
    return "refused";
  }
  const release = claimContinuationSlot(source);
  if (!release) {
    deps.notify("A summary for this task is already being prepared.");
    return "refused";
  }
  try {
    deps.notify("Summarizing this task…");
    const outcome = await summarizeTaskForContinuation(deps, source, "fresh");
    if (outcome.status !== "ok") {
      deps.notify(outcome.message);
      return outcome.status;
    }
    const prompt = buildProjectContinuationFirstMessage({
      title: outcome.title,
      sourceProjectLabel: source.projectLabel,
      summary: outcome.summary,
      touchedPaths: outcome.touchedPaths,
    });
    const started = deps.startTask({
      workspacePath: destination.workspacePath,
      ...(destination.workspaceIdentity?.trim()
        ? { workspaceIdentity: destination.workspaceIdentity.trim() }
        : {}),
      ...(destination.remoteSessionId ? { remoteSessionId: destination.remoteSessionId } : {}),
      prompt,
      // Prefilled, not sent: the user reviews the carried summary in the new project first.
      submit: false,
    });
    if (!started) {
      deps.notify("Could not open a new task in this window.");
      return "failed";
    }
    return "started";
  } finally {
    release();
  }
}
