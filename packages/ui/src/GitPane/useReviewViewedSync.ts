// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 3185 (specs/review-and-diff.md, "Viewed marks on a pull request"): when the Review pane shows the
// branch's changes and the branch has an open GitHub pull request, viewed marks mirror GitHub's own per-file
// state (GitHub resets a mark to Changed when the file is pushed to); everywhere else they stay on this Mac
// and the toolbar says so.
import { useCallback, useEffect, useState } from "react";
import type { GitHubPullRequestFileViewedState } from "@orvlet/shared";
import { useServices } from "@/hooks/useServices.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import type { ReviewViewedState } from "@/GitPane/reviewState.js";

export type ReviewViewedSyncMode = "github" | "local";

/** GitHub's per-file state as a pane state: only VIEWED counts; DISMISSED (pushed to since) is Changed. */
export function githubViewedToPaneState(state: GitHubPullRequestFileViewedState | undefined): ReviewViewedState {
  if (state === "VIEWED") return "viewed";
  if (state === "DISMISSED") return "changed";
  return "unviewed";
}

export function viewedSyncNote(mode: ReviewViewedSyncMode, number: number | null, error: string | null): string {
  if (error) return `GitHub viewed marks unavailable: ${error}`;
  return mode === "github" && number !== null
    ? `Viewed marks sync with GitHub (pull request #${number}).`
    : "Viewed marks are stored on this Mac only.";
}

export function useReviewViewedSync(params: {
  workspacePath: string;
  workspaceIdentity?: string;
  /** True while the pane shows the branch's changes. */
  active: boolean;
}) {
  const { gitService } = useServices();
  const { workspacePath, workspaceIdentity, active } = params;
  const [number, setNumber] = useState<number | null>(null);
  const [states, setStates] = useState<Record<string, GitHubPullRequestFileViewedState> | null>(null);
  const [error, setError] = useState<string | null>(null);

  const owner = { workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) };
  const load = useCallback(async () => {
    try {
      const pull = await gitService.getPullRequest(owner);
      if (!pull.ok || !pull.value || pull.value.state !== "open") {
        setNumber(null);
        setStates(null);
        setError(null);
        return;
      }
      const files = await gitService.getPullRequestReviewFiles({ ...owner, number: pull.value.number });
      if (!files.ok) {
        setNumber(null);
        setStates(null);
        setError(files.error.message);
        return;
      }
      setNumber(pull.value.number);
      setStates(Object.fromEntries(files.value.map((file) => [file.path, file.viewedState])));
      setError(null);
    } catch (nextError) {
      setNumber(null);
      setStates(null);
      setError(getErrorMessage(nextError));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- owner is rebuilt from the two stable props below.
  }, [gitService, workspacePath, workspaceIdentity]);

  useEffect(() => {
    if (active) void load();
  }, [active, load]);

  /** Writes one mark to GitHub; returns an error message or null. The local mark is only kept when this succeeds or no pull request is synced. */
  const setViewed = useCallback(
    async (path: string, viewed: boolean): Promise<string | null> => {
      if (number === null) return null;
      try {
        const result = await gitService.setPullRequestFileViewed({ ...owner, number, path, viewed });
        if (!result.ok) return result.error.message;
        setStates((current) => (current ? { ...current, [path]: result.value.viewedState } : current));
        return null;
      } catch (nextError) {
        return getErrorMessage(nextError);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- owner is rebuilt from the two stable props below.
    [gitService, number, workspacePath, workspaceIdentity],
  );

  const mode: ReviewViewedSyncMode = active && number !== null && states !== null ? "github" : "local";
  return { mode, number, states: mode === "github" ? states : null, error, setViewed, reload: load };
}
