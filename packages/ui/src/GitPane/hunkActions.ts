// Hunk action runner shared by the hunk strip and the Review pane file menu (specs/review-and-diff.md).
import { useCallback } from "react";
import type { GitApplyHunksResult, GitDiffHunk, GitHunkAction, GitHunkSelection, GitHunkSource } from "@orvlet/shared";
import { toast } from "@/components/ui/toast.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { useServices } from "@/hooks/useServices.js";
import { useOrvletIntl, type IntlInstance } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";

export function formatReviewLineCount(intl: IntlInstance, count: number): string {
  return count === 1
    ? intl.formatMessage({ id: "git.hunk.lineCount.one" })
    : intl.formatMessage({ id: "git.hunk.lineCount.other" }, { count });
}

export function toHunkSelection(hunk: GitDiffHunk, lineIndices?: readonly number[]): GitHunkSelection {
  return {
    oldStart: hunk.oldStart,
    oldLines: hunk.oldLines,
    newStart: hunk.newStart,
    newLines: hunk.newLines,
    fingerprint: hunk.fingerprint,
    ...(lineIndices ? { lineIndices: [...lineIndices] } : {}),
  };
}

export function countChangedLines(hunk: GitDiffHunk): number {
  return hunk.lines.filter((line) => line.kind !== "context").length;
}

export interface GitHunkActionContext {
  workspacePath: string;
  workspaceIdentity?: string;
  path: string;
  displayName: string;
  source: GitHunkSource;
  onChanged: () => void;
}

/**
 * Runs a hunk action with confirmation for revert, toasts the outcome and offers Undo after a revert.
 * Shared by the hunk strip and the file context menu ("Revert all changes in file…").
 */
export function useGitHunkActionRunner() {
  const { gitService } = useServices();
  const { intl } = useOrvletIntl();
  const requestConfirmation = useConfirmDialog();

  return useCallback(
    async (
      context: GitHunkActionContext,
      action: GitHunkAction,
      hunks: GitHunkSelection[],
      changedLineCount: number,
    ): Promise<GitApplyHunksResult | null> => {
      const lines = formatReviewLineCount(intl, changedLineCount);
      if (action === "revert") {
        const confirmed = await requestConfirmation({
          title: intl.formatMessage({ id: "git.hunk.revertConfirm.title" }),
          description: intl.formatMessage(
            { id: "git.hunk.revertConfirm.description" },
            { lines, file: context.displayName },
          ),
          confirmLabel: intl.formatMessage({ id: "git.hunk.revertConfirm.confirm" }),
          confirmVariant: "destructive",
          testId: "git-hunk-revert-confirm",
        });
        if (!confirmed) {
          return null;
        }
      }
      let result: GitApplyHunksResult;
      try {
        result = await gitService.applyHunks({
          workspacePath: context.workspacePath,
          ...(context.workspaceIdentity ? { workspaceIdentity: context.workspaceIdentity } : {}),
          path: context.path,
          source: context.source,
          action,
          hunks,
        });
      } catch (error) {
        result = { status: "conflict", message: error instanceof Error ? error.message : String(error) };
      }
      logger.info("[GitPaneHunks] hunk action", {
        action,
        source: context.source,
        path: context.path,
        hunks: hunks.length,
        status: result.status,
      });
      context.onChanged();
      if (result.status !== "applied") {
        toast(
          intl.formatMessage(
            { id: "git.hunk.toast.failed" },
            { file: context.displayName, message: result.message },
          ),
          { variant: "warning", dedupeKey: `git-hunk:${context.path}` },
        );
        return result;
      }
      const appliedLines = formatReviewLineCount(intl, result.changedLineCount);
      const messageId =
        action === "stage"
          ? "git.hunk.toast.staged"
          : action === "unstage"
            ? "git.hunk.toast.unstaged"
            : action === "keepBoth"
              ? "git.hunk.toast.keptBoth"
              : "git.hunk.toast.reverted";
      const undoToken = result.undoToken;
      toast(intl.formatMessage({ id: messageId }, { lines: appliedLines, file: context.displayName }), {
        dedupeKey: `git-hunk:${context.path}`,
        ...(undoToken
          ? {
              // Only notice variants render an action button.
              variant: "info" as const,
              durationMs: 10_000,
              actionLabel: intl.formatMessage({ id: "git.hunk.toast.undo" }),
              onAction: () => {
                void gitService
                  .undoHunkRevert({
                    workspacePath: context.workspacePath,
                    ...(context.workspaceIdentity ? { workspaceIdentity: context.workspaceIdentity } : {}),
                    undoToken,
                  })
                  .then((undo) => {
                    context.onChanged();
                    toast(
                      undo.status === "applied"
                        ? intl.formatMessage({ id: "git.hunk.toast.undone" }, { file: context.displayName })
                        : intl.formatMessage(
                            { id: "git.hunk.toast.failed" },
                            { file: context.displayName, message: undo.message },
                          ),
                      undo.status === "applied" ? undefined : { variant: "warning" },
                    );
                  })
                  .catch((error: unknown) => {
                    toast(
                      intl.formatMessage(
                        { id: "git.hunk.toast.failed" },
                        {
                          file: context.displayName,
                          message: error instanceof Error ? error.message : String(error),
                        },
                      ),
                      { variant: "warning" },
                    );
                  });
              },
            }
          : {}),
      });
      return result;
    },
    [gitService, intl, requestConfirmation],
  );
}

