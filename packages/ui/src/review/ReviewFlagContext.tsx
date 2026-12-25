// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The task whose review comments file tabs flag (specs/review-feedback.md, "Files and the Review
// flag"), and the flag a file tab shows. The side pane provides the active task; a tab outside a
// provider shows no flag.
import { createContext, useContext } from "react";
import { useReviewComments } from "@/hooks/useReviewComments.js";
import { reviewFlagForPath, summarizeReviewFiles } from "@/lib/reviewComments.js";

export interface ReviewFlagScope {
  taskId: string | null;
}

export const ReviewFlagContext = createContext<ReviewFlagScope | null>(null);

/** Accent while the file holds an unsent draft, muted once only sent comments remain, nothing otherwise. */
export function FileTabReviewFlag({
  path,
  workspacePath,
  workspaceIdentity,
  remoteSessionId,
}: {
  path: string;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
}) {
  const scope = useContext(ReviewFlagContext);
  const state = useReviewComments({
    taskId: scope?.taskId ?? null,
    workspacePath,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    ...(remoteSessionId ? { remoteSessionId } : {}),
  });
  const flag = reviewFlagForPath(summarizeReviewFiles(state.comments), path);
  if (!scope || flag === "none") return null;
  return (
    <span
      role="img"
      aria-label={flag === "draft" ? "Review: unsent comments" : "Review: sent comments"}
      title={flag === "draft" ? "Review: unsent comments" : "Review: sent comments"}
      data-testid="side-pane-tab-review-flag"
      data-review-flag={flag}
      className={`ml-0.5 shrink-0 rounded-full border px-1 text-ui-xs leading-3 ${flag === "draft" ? "border-primary text-primary" : "border-border text-foreground-subtle"}`}
    >
      Review
    </span>
  );
}
