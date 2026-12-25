import { useCallback, useEffect, useRef, useState } from "react";
import type {
  GitHubCheck,
  GitHubError,
  GitHubPullRequest,
  GitHubReviewComment,
  GitHubStatus,
} from "@orvlet/shared";
import { useBackgroundActivity } from "@/hooks/useBackgroundActivity.js";
import { useServices } from "@/hooks/useServices.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import {
  buildPullRequestPrefetchKey,
  sharedPullRequestPrefetchCache,
} from "@/git-action-menu/pullRequestPrefetchCache.js";

/** Upper bound for refreshing an open PR section (specs/github.md). */
export const PULL_REQUEST_REFRESH_INTERVAL_MS = 60_000;

export interface GitHubPullRequestState {
  status: GitHubStatus | null;
  pullRequest: GitHubPullRequest | null;
  checks: GitHubCheck[];
  comments: GitHubReviewComment[];
  error: GitHubError | null;
  loading: boolean;
  loadedAt: number | null;
  refresh: (options?: { force?: boolean; allowPrefetchCache?: boolean }) => Promise<void>;
  /** Applies an optimistic mutation to the displayed pull request and returns the previous snapshot for rollback. */
  applyOptimisticPullRequest: (
    updater: (current: GitHubPullRequest | null) => GitHubPullRequest | null,
  ) => GitHubPullRequest | null;
  /** Restores a captured pull request snapshot after an optimistic mutation fails. */
  restorePullRequest: (snapshot: GitHubPullRequest | null) => void;
}

function toUnexpectedError(error: unknown): GitHubError {
  return { code: "failed", message: getErrorMessage(error) };
}

/**
 * GitHub state for the current branch. It refreshes when opened, on `refresh()`, and while open
 * at most every 60 seconds. The interval stops when closed and after any error until the user
 * refreshes again; nothing is retried in the background.
 */
export function useGitHubPullRequest(params: {
  workspacePath: string;
  workspaceIdentity?: string;
  open: boolean;
  /** False reads once per open and per refresh() with no 60 s interval (the title-bar strip, row 2067). */
  poll?: boolean;
}): GitHubPullRequestState {
  const { gitService } = useServices();
  const { workspacePath, workspaceIdentity, open, poll = true } = params;
  const [status, setStatus] = useState<GitHubStatus | null>(null);
  const [pullRequest, setPullRequest] = useState<GitHubPullRequest | null>(null);
  const [checks, setChecks] = useState<GitHubCheck[]>([]);
  const [comments, setComments] = useState<GitHubReviewComment[]>([]);
  const [error, setError] = useState<GitHubError | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadedAt, setLoadedAt] = useState<number | null>(null);
  const generationRef = useRef(0);
  const inFlightRef = useRef(false);
  const pullRequestRef = useRef<GitHubPullRequest | null>(null);
  pullRequestRef.current = pullRequest;
  const workspaceKey = workspaceIdentity?.trim() || workspacePath;
  const branchPrefetchKey = buildPullRequestPrefetchKey(workspaceKey, "branch");

  const applyOptimisticPullRequest = useCallback(
    (updater: (current: GitHubPullRequest | null) => GitHubPullRequest | null) => {
      const previous = pullRequestRef.current;
      const next = updater(previous);
      pullRequestRef.current = next;
      setPullRequest(next);
      sharedPullRequestPrefetchCache.invalidate(branchPrefetchKey);
      return previous;
    },
    [branchPrefetchKey],
  );

  const restorePullRequest = useCallback(
    (snapshot: GitHubPullRequest | null) => {
      pullRequestRef.current = snapshot;
      setPullRequest(snapshot);
      sharedPullRequestPrefetchCache.invalidate(branchPrefetchKey);
    },
    [branchPrefetchKey],
  );

  const refresh = useCallback(async (options?: { force?: boolean; allowPrefetchCache?: boolean }) => {
    if (inFlightRef.current) return;
    const shouldCheckPrefetch = options?.allowPrefetchCache === true && options?.force !== true;
    if (!shouldCheckPrefetch) {
      sharedPullRequestPrefetchCache.invalidate(branchPrefetchKey);
    } else {
      const prefetched = sharedPullRequestPrefetchCache.get(branchPrefetchKey);
      if (prefetched && prefetched.status !== undefined) {
        sharedPullRequestPrefetchCache.invalidate(branchPrefetchKey);
        setStatus(prefetched.status);
        setPullRequest(prefetched.pullRequest);
        setChecks(prefetched.checks ? [...prefetched.checks] : []);
        setError(null);
        setLoadedAt(prefetched.fetchedAt);
        // If comments have not been fetched yet for an existing PR, fetch only comments without
        // repeating status/PR/checks calls.
        if (!prefetched.pullRequest || typeof gitService.getPullRequestComments !== "function") {
          setComments([]);
          return;
        }
        inFlightRef.current = true;
        const generation = ++generationRef.current;
        const request = { workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) };
        try {
          const nextComments = await gitService.getPullRequestComments({
            ...request,
            number: prefetched.pullRequest.number,
          });
          if (generation !== generationRef.current) return;
          setComments(nextComments.ok ? nextComments.value : []);
          if (!nextComments.ok) setError(nextComments.error);
        } catch (nextError) {
          if (generation === generationRef.current) setError(toUnexpectedError(nextError));
        } finally {
          inFlightRef.current = false;
        }
        return;
      }
    }
    inFlightRef.current = true;
    const generation = ++generationRef.current;
    const request = { workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) };
    const stale = () => generation !== generationRef.current;
    setLoading(true);
    try {
      const nextStatus = await gitService.getGitHubStatus(request);
      if (stale()) return;
      if (!nextStatus.ok) {
        setError(nextStatus.error);
        return;
      }
      setStatus(nextStatus.value);
      if (!nextStatus.value.repository) {
        setError({ code: "no-remote", message: "This repository has no GitHub remote." });
        setPullRequest(null);
        return;
      }
      if (!nextStatus.value.method) {
        setError({ code: "not-configured", message: "Install GitHub CLI or add a token." });
        setPullRequest(null);
        return;
      }
      const pr = await gitService.getPullRequest(request);
      if (stale()) return;
      if (!pr.ok) {
        setError(pr.error);
        return;
      }
      setPullRequest(pr.value);
      let resolvedChecks: GitHubCheck[] = [];
      if (pr.value) {
        const [nextChecks, nextComments] = await Promise.all([
          gitService.getPullRequestChecks({ ...request, number: pr.value.number }),
          gitService.getPullRequestComments({ ...request, number: pr.value.number }),
        ]);
        if (stale()) return;
        resolvedChecks = nextChecks.ok ? nextChecks.value : [];
        setChecks(resolvedChecks);
        setComments(nextComments.ok ? nextComments.value : []);
        const failure = !nextChecks.ok ? nextChecks.error : !nextComments.ok ? nextComments.error : null;
        setError(failure);
      } else {
        setChecks([]);
        setComments([]);
        setError(null);
      }
      const fetchedAt = Date.now();
      setLoadedAt(fetchedAt);
    } catch (nextError) {
      if (!stale()) setError(toUnexpectedError(nextError));
    } finally {
      inFlightRef.current = false;
      if (!stale()) setLoading(false);
    }
  }, [branchPrefetchKey, gitService, workspaceIdentity, workspacePath]);

  useEffect(() => {
    generationRef.current += 1;
    inFlightRef.current = false;
    setStatus(null);
    setPullRequest(null);
    setChecks([]);
    setComments([]);
    setError(null);
    setLoadedAt(null);
    setLoading(false);
  }, [workspaceIdentity, workspacePath]);

  useEffect(() => {
    if (open) void refresh({ allowPrefetchCache: true });
  }, [open, refresh]);

  const hasError = error !== null;
  // The background activity profile sets the cadence and pauses it (specs/background-activity.md).
  const background = useBackgroundActivity();
  const refreshMs = background.refreshMs;
  useEffect(() => {
    if (!open || !poll || hasError || !pullRequest || refreshMs === null) return;
    const timer = window.setInterval(() => {
      void refresh();
    }, refreshMs);
    return () => window.clearInterval(timer);
  }, [hasError, open, poll, pullRequest, refresh, refreshMs]);

  return {
    status,
    pullRequest,
    checks,
    comments,
    error,
    loading,
    loadedAt,
    refresh,
    applyOptimisticPullRequest,
    restorePullRequest,
  };
}
