// `/worktree [next step]` (specs/worktrees.md, "Continue a task in a new worktree"): summarize the
// task with its own model, create a worktree on the owning Host (optionally with the checkout's
// uncommitted changes) and start a new, linked task in the worktree project. The source task is
// never moved or changed. Pure apart from the injected calls.
import type { GitWorktreeCreateRequest, GitWorktreeCreateResult } from "@orvlet/shared";
import type { SuggestedTaskStartRequest } from "../lib/suggestedTaskStart.js";
import {
  claimContinuationSlot,
  summarizeTaskForContinuation,
  type ContinuationTarget,
  type TaskContinuationDeps,
} from "./sessionContinuation.js";

export const CONTINUE_IN_WORKTREE_APP_COMMAND = {
  value: "worktree",
  insertText: "/worktree ",
  description: "Continue this task in a new worktree on its own branch · /worktree [next step]",
  keywords: ["worktree", "branch", "continue", "isolate", "checkout"],
} as const;

const COMMAND = /^\/worktree(?:\s+([\s\S]*))?$/iu;

/** Parses `/worktree [next step]`; null for any other text. */
export function parseContinueInWorktreeCommand(text: string): { nextStep?: string } | null {
  const match = COMMAND.exec(text.trim());
  if (!match) return null;
  const nextStep = (match[1] ?? "").trim();
  return nextStep ? { nextStep } : {};
}

export interface ContinueInWorktreeRefusalInput {
  attachments: number;
  temporary: boolean;
  activeWork: boolean;
  workspaceIdentity?: string;
}

/** Why `/worktree` cannot run now, or null. */
export function refuseContinueInWorktree(input: ContinueInWorktreeRefusalInput): string | null {
  if (input.attachments > 0) return "/worktree does not take attachments.";
  if (input.temporary) return "Temporary chats cannot be continued.";
  if (input.workspaceIdentity?.trim()) return "Continuing in a new worktree is available for local projects only.";
  if (input.activeWork) return "Wait for this task to finish or stop it before /worktree.";
  return null;
}

function oneLine(value: string, max: number): string {
  const flat = value.replace(/\s+/gu, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** The first message of the new task (an ordinary user message). */
export function buildWorktreeContinuationFirstMessage(input: {
  title: string;
  branch: string;
  parentLabel: string;
  carried: boolean;
  summary: string;
  nextStep?: string;
}): string {
  return [
    `Continuing from the task "${oneLine(input.title, 120) || "Untitled task"}" in a new worktree on branch ${input.branch} (from ${oneLine(input.parentLabel, 120)}, uncommitted changes ${input.carried ? "brought over" : "not brought over"}). Summary of that task:`,
    "",
    input.summary,
    ...(input.nextStep ? ["", input.nextStep] : []),
  ].join("\n");
}

export interface ContinueInWorktreeOptions {
  /** Slug source for the branch; the task's title when empty. */
  branchName: string;
  carryUncommittedChanges: boolean;
  nextStep?: string;
  /** The branch a new worktree starts from (specs/worktrees.md, "Start new worktrees from"); absent means HEAD. */
  baseRef?: string;
  /** How the source project is named in the first message. */
  parentLabel: string;
}

export interface ContinueInWorktreeDeps extends Pick<TaskContinuationDeps, "readSession" | "generateWorkspaceText"> {
  createWorktree(request: GitWorktreeCreateRequest): Promise<GitWorktreeCreateResult>;
  /** Folder trust and environment setup feedback for a created worktree. */
  reportCreated?(result: GitWorktreeCreateResult): void;
  startTask(request: SuggestedTaskStartRequest): boolean;
  notify(message: string, variant?: "warning"): void;
}

/**
 * Runs the three steps in order. A failed summary creates nothing; a failed creation or a failed
 * carry starts no task. The target is captured when the dialog opened.
 */
export async function runContinueInWorktree(
  deps: ContinueInWorktreeDeps,
  target: ContinuationTarget,
  options: ContinueInWorktreeOptions,
): Promise<"started" | "refused" | "failed"> {
  if (target.workspaceIdentity?.trim()) {
    deps.notify("Continuing in a new worktree is available for local projects only.");
    return "refused";
  }
  const release = claimContinuationSlot(target);
  if (!release) {
    deps.notify("A summary for this task is already being prepared.");
    return "refused";
  }
  try {
    deps.notify("Summarizing this task…");
    const outcome = await summarizeTaskForContinuation(deps, target, "fresh");
    if (outcome.status !== "ok") {
      deps.notify(outcome.message, outcome.status === "failed" ? "warning" : undefined);
      return outcome.status;
    }
    let created: GitWorktreeCreateResult;
    try {
      created = await deps.createWorktree({
        workspacePath: target.workspacePath,
        title: options.branchName.trim() || outcome.title,
        ...(options.baseRef && options.baseRef !== "HEAD" ? { baseRef: options.baseRef } : {}),
        carryUncommittedChanges: options.carryUncommittedChanges && (!options.baseRef || options.baseRef === "HEAD"),
        createdBy: "user",
        continuedFrom: { sessionId: target.sessionId, title: outcome.title, workspacePath: target.workspacePath },
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message.split("\n")[0] : String(error);
      deps.notify(`Could not create the worktree: ${reason}`, "warning");
      return "failed";
    }
    deps.reportCreated?.(created);
    if (created.carriedChanges?.status === "failed") {
      deps.notify(`${created.carriedChanges.message} No task was started.`, "warning");
      return "failed";
    }
    const nextStep = options.nextStep?.trim();
    const prompt = buildWorktreeContinuationFirstMessage({
      title: outcome.title,
      branch: created.branch,
      parentLabel: options.parentLabel,
      carried: options.carryUncommittedChanges && created.carriedChanges?.status === "carried",
      summary: outcome.summary,
      ...(nextStep ? { nextStep } : {}),
    });
    // The worktree is its own local project: its path is the new task's workspace and identity.
    const started = deps.startTask({ workspacePath: created.worktreePath, prompt, submit: Boolean(nextStep) });
    if (!started) {
      deps.notify(`Created ${created.branch}, but could not open a new task in this window.`, "warning");
      return "failed";
    }
    const skipped = created.carriedChanges?.skippedUntrackedFiles.length ?? 0;
    deps.notify(
      `Continuing on ${created.branch}.${skipped > 0 ? ` ${skipped} untracked ${skipped === 1 ? "file was" : "files were"} not brought over.` : ""}`,
    );
    return "started";
  } finally {
    release();
  }
}
