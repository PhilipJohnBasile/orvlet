// Review-file expansion, prefetch consumption, and optimistic viewed-state toggle for
// GitPullRequestsPane (specs/runtime-and-ui-performance.md §4).
import { useEffect, useRef, useState } from "react";
import type { IGitService } from "@orvlet/services";
import { runOptimisticPullRequestAction } from "@/git-action-menu/optimisticPullRequestAction.js";
import {
  buildPullRequestPrefetchKey,
  sharedPullRequestPrefetchCache,
} from "@/git-action-menu/pullRequestPrefetchCache.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import type { ReviewFileState } from "./GitPullRequestReviewFilesPanel.js";

export function usePullRequestReviewFiles(params: {
  gitService: IGitService;
  workspacePath: string;
  workspaceIdentity?: string;
  resetToken: unknown;
}) {
  const { gitService, workspacePath, workspaceIdentity, resetToken } = params;
  const workspaceKey = workspaceIdentity?.trim() || workspacePath;
  const [expandedFiles, setExpandedFiles] = useState<Record<number, boolean>>({});
  const [reviewFiles, setReviewFiles] = useState<Record<number, ReviewFileState>>({});
  const [pendingViewed, setPendingViewed] = useState<Record<string, boolean>>({});
  const [viewedErrors, setViewedErrors] = useState<Record<number, string>>({});
  const fileRequestGeneration = useRef(0);

  useEffect(() => {
    fileRequestGeneration.current += 1;
    setExpandedFiles({});
    setReviewFiles({});
    return () => {
      fileRequestGeneration.current += 1;
    };
  }, [resetToken, gitService, workspaceIdentity, workspacePath]);

  const toggleReviewFiles = async (number: number) => {
    if (expandedFiles[number]) {
      setExpandedFiles((current) => ({ ...current, [number]: false }));
      return;
    }
    setExpandedFiles((current) => ({ ...current, [number]: true }));
    const cached = reviewFiles[number];
    if (cached?.loading || cached?.files) return;

    const prefetched = sharedPullRequestPrefetchCache.get(
      buildPullRequestPrefetchKey(workspaceKey, number),
    );
    if (prefetched?.reviewFiles) {
      setReviewFiles((current) => ({
        ...current,
        [number]: { loading: false, files: [...prefetched.reviewFiles!], error: "" },
      }));
      return;
    }

    const generation = fileRequestGeneration.current;
    setReviewFiles((current) => ({
      ...current,
      [number]: { loading: true, files: null, error: "" },
    }));
    try {
      const result = await gitService.getPullRequestReviewFiles({
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        number,
      });
      if (generation !== fileRequestGeneration.current) return;
      setReviewFiles((current) => ({
        ...current,
        [number]: result.ok
          ? { loading: false, files: result.value, error: "" }
          : { loading: false, files: null, error: result.error.message },
      }));
    } catch (error) {
      if (generation !== fileRequestGeneration.current) return;
      setReviewFiles((current) => ({
        ...current,
        [number]: { loading: false, files: null, error: getErrorMessage(error) },
      }));
    }
  };

  const setFileViewed = async (number: number, path: string, viewed: boolean) => {
    const key = `${number}:${path}`;
    const generation = fileRequestGeneration.current;
    const optimisticState = viewed ? ("VIEWED" as const) : ("UNVIEWED" as const);
    await runOptimisticPullRequestAction({
      captureSnapshot: () => reviewFiles[number]?.files ?? null,
      applyOptimistic: () => {
        setReviewFiles((current) => {
          const entry = current[number];
          if (!entry?.files) return current;
          return {
            ...current,
            [number]: {
              ...entry,
              files: entry.files.map((file) =>
                file.path === path ? { ...file, viewedState: optimisticState } : file,
              ),
            },
          };
        });
      },
      execute: async () => {
        const result = await gitService.setPullRequestFileViewed({
          workspacePath,
          ...(workspaceIdentity ? { workspaceIdentity } : {}),
          number,
          path,
          viewed,
        });
        if (!result.ok) {
          throw new Error(result.error.message);
        }
        return result.value;
      },
      commit: (updated) => {
        if (generation !== fileRequestGeneration.current) return;
        sharedPullRequestPrefetchCache.invalidate(buildPullRequestPrefetchKey(workspaceKey, number));
        setReviewFiles((current) => {
          const entry = current[number];
          if (!entry?.files) return current;
          return {
            ...current,
            [number]: {
              ...entry,
              files: entry.files.map((file) =>
                file.path === path ? { ...file, viewedState: updated.viewedState } : file,
              ),
            },
          };
        });
      },
      rollback: (previousFiles) => {
        if (generation !== fileRequestGeneration.current || !previousFiles) return;
        setReviewFiles((current) => {
          const entry = current[number];
          if (!entry) return current;
          return { ...current, [number]: { ...entry, files: previousFiles } };
        });
      },
      onPendingChange: (isPending) => {
        setPendingViewed((current) => {
          if (isPending) return { ...current, [key]: true };
          const next = { ...current };
          delete next[key];
          return next;
        });
      },
      onError: (message) => {
        if (generation !== fileRequestGeneration.current) return;
        setViewedErrors((current) => ({ ...current, [number]: message ?? "" }));
      },
      fallbackErrorMessage: "Could not update file viewed state.",
    });
  };

  return {
    expandedFiles,
    reviewFiles,
    pendingViewed,
    viewedErrors,
    toggleReviewFiles,
    setFileViewed,
  };
}
