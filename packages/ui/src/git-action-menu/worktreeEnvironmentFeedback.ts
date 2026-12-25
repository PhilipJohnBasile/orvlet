// Toasts for the environment setup/cleanup the Host runs around worktree creation and removal
// (specs/worktrees.md, "Project environment setup and cleanup").
import type { IEnvironmentService } from "@orvlet/services";
import type { GitWorktreeCreateResult, GitWorktreeRemoveResult } from "@orvlet/shared";
import { toast } from "@/components/ui/toast.js";
import { openEnvironmentRunOutput } from "@/environments/EnvironmentRunOutputDialog.js";
import {
  describeWorktreeCleanupOutcome,
  describeWorktreeFolderTrustOutcome,
  describeWorktreeSetupFinished,
  describeWorktreeSetupOutcome,
  type WorktreeFeedback,
} from "@/git-action-menu/worktreeProjectModel.js";
import { logger } from "@/logger.js";

const FEEDBACK_DURATION_MS = 8_000;

function showFeedback(feedback: WorktreeFeedback, outputTitle: string, dedupeKey: string): void {
  const runId = feedback.runId;
  toast(feedback.message, {
    variant: feedback.variant === "warning" ? "warning" : "default",
    durationMs: FEEDBACK_DURATION_MS,
    dedupeKey,
    ...(runId ? { actionLabel: "Show output", onAction: () => openEnvironmentRunOutput(runId, outputTitle) } : {}),
  });
}

/** Reports the setup outcome and, for a started run, its completion (success or failure). */
export function reportWorktreeSetup(
  result: Pick<GitWorktreeCreateResult, "branch" | "environmentSetup">,
  environmentService: Pick<IEnvironmentService, "onDidChangeRun" | "listRuns"> | null | undefined,
): void {
  const feedback = describeWorktreeSetupOutcome(result.environmentSetup, result.branch);
  if (!feedback) return;
  const title = `Setup for ${result.branch}`;
  const dedupeKey = `worktree-setup:${result.branch}`;
  showFeedback(feedback, title, dedupeKey);
  const runId = feedback.runId;
  if (!runId || !environmentService) return;
  let done = false;
  const finish = (run: { runId: string; status: string; exitCode: number | null; error?: string }) => {
    if (done || run.runId !== runId || run.status === "running") return;
    done = true;
    subscription.dispose();
    logger.info("[GitWorktrees] Worktree setup finished", { status: run.status });
    const finished = describeWorktreeSetupFinished(run, result.branch);
    if (finished) showFeedback(finished, title, dedupeKey);
  };
  const subscription = environmentService.onDidChangeRun(finish);
  // The run may have finished before the subscription existed.
  void environmentService
    .listRuns()
    .then((runs) => {
      const run = runs.find((entry) => entry.runId === runId);
      if (run) finish(run);
    })
    .catch((error: unknown) => {
      // The change subscription still reports the finish; this only covers an already-finished run.
      logger.warn("[GitWorktrees] Listing environment runs failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    });
}

export function reportWorktreeFolderTrust(
  result: Pick<GitWorktreeCreateResult, "branch" | "folderTrust">,
): void {
  const feedback = describeWorktreeFolderTrustOutcome(result.folderTrust, result.branch);
  if (!feedback) return;
  logger.warn("[GitWorktrees] Folder trust was not inherited", { branch: result.branch });
  showFeedback(feedback, `Worktree ${result.branch}`, `worktree-trust:${result.branch}`);
}

export function reportWorktreeCleanup(
  result: Pick<GitWorktreeRemoveResult, "environmentCleanup">,
  branch: string | null,
): void {
  const feedback = describeWorktreeCleanupOutcome(result.environmentCleanup);
  if (!feedback) return;
  showFeedback(feedback, `Cleanup for ${branch ?? "worktree"}`, `worktree-cleanup:${branch ?? ""}`);
}
