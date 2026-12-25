// Opening the task's review comments pane (specs/review-feedback.md) and the "Comment saved" toast.
import { useCallback } from "react";
import { toast } from "@/components/ui/toast.js";
import { useArtifactOpener } from "@/artifacts/ArtifactOpenerContext.js";

export const REVIEW_COMMENTS_TAB_TITLE = "Review comments";

/** Opens (or focuses) the review comments tab of `taskId`, or of the open task. */
export function useOpenReviewComments(): ((taskId?: string) => void) | null {
  const opener = useArtifactOpener();
  const open = useCallback(
    (taskId?: string) => opener?.open({ kind: "review-comments", title: REVIEW_COMMENTS_TAB_TITLE }, taskId ? { taskId } : undefined),
    [opener],
  );
  return opener?.available ? open : null;
}

export function toastCommentSaved(openComments: (() => void) | null): void {
  toast("Comment saved", openComments ? { actionLabel: "View comments", onAction: openComments } : {});
}
