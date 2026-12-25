import {
  AlertCircle,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  LoaderCircle,
  RefreshCw,
} from "lucide-react";
import type { GitLabMergeRequest, GitLabMergeRequestResult } from "@orvlet/shared";
import { useEffect, useState } from "react";
import { useServices } from "@/hooks/useServices.js";
import { getErrorMessage } from "@/lib/errorMessage.js";

const CACHE_TTL_MS = 30_000;
const CACHE_MAX_ENTRIES = 128;
const MAX_CONCURRENT_READS = 8;

type StatusResult = GitLabMergeRequestResult<GitLabMergeRequest | null>;
interface CacheEntry {
  expiresAt: number;
  result: StatusResult;
}

const statusCache = new Map<string, CacheEntry>();
const statusReads = new Map<string, Promise<StatusResult>>();
// Badges of the same workspace (a row's metadata line and its hover/focus actions) show one result:
// a check from either one updates the other.
const statusListeners = new Set<(key: string) => void>();

function workspaceKey(workspacePath: string, workspaceIdentity?: string | null, remoteSessionId?: string): string {
  const identity = workspaceIdentity?.trim() || workspacePath;
  return JSON.stringify([identity, remoteSessionId ?? null]);
}

function readCached(key: string): StatusResult | null {
  const entry = statusCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    statusCache.delete(key);
    return null;
  }
  return entry.result;
}

function cacheResult(key: string, result: StatusResult): void {
  statusCache.delete(key);
  statusCache.set(key, { expiresAt: Date.now() + CACHE_TTL_MS, result });
  while (statusCache.size > CACHE_MAX_ENTRIES) {
    const oldest = statusCache.keys().next().value;
    if (!oldest) break;
    statusCache.delete(oldest);
  }
  for (const listener of statusListeners) listener(key);
}

function requestLabel(result: StatusResult | null): string {
  if (!result) return "Check GitLab merge request status";
  if (!result.ok) return `GitLab merge request status unavailable: ${result.error.message}`;
  if (!result.value) return "No GitLab merge request found for this branch";
  return `GitLab merge request !${result.value.iid}${result.value.isDraft ? " draft" : ""}: ${result.value.state}; ${result.value.sourceBranch} into ${result.value.targetBranch}`;
}

export function GitLabMergeRequestBadge({
  workspacePath,
  workspaceIdentity,
  remoteSessionId,
  compact = false,
  checkedOnly = false,
}: {
  workspacePath: string;
  workspaceIdentity?: string | null;
  remoteSessionId?: string;
  compact?: boolean;
  /**
   * Render nothing until this workspace has been checked. Task rows use it for their metadata
   * line, so the unchecked action appears only with the row's hover/focus actions.
   */
  checkedOnly?: boolean;
}) {
  const { gitService } = useServices();
  const key = workspaceKey(workspacePath, workspaceIdentity, remoteSessionId);
  const localIdentity = workspaceIdentity?.trim() || workspacePath;
  const isLocal = !remoteSessionId && localIdentity === workspacePath;
  const [view, setView] = useState<{ key: string; result: StatusResult | null }>(() => ({ key, result: readCached(key) }));
  const result = view.key === key ? view.result : readCached(key);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    setView({ key, result: readCached(key) });
    setLoading(false);
  }, [key]);
  useEffect(() => {
    const listener = (changedKey: string) => {
      if (changedKey === key) setView({ key, result: readCached(key) });
    };
    statusListeners.add(listener);
    return () => {
      statusListeners.delete(listener);
    };
  }, [key]);

  if (!isLocal) return null;
  if (checkedOnly && !result && !loading) return null;

  const refresh = async (force = false) => {
    const cached = force ? null : readCached(key);
    if (cached) {
      setView({ key, result: cached });
      return;
    }
    if (force) statusCache.delete(key);
    setLoading(true);
    try {
      const pendingExisting = statusReads.get(key);
      if (!pendingExisting && statusReads.size >= MAX_CONCURRENT_READS) {
        const busy: StatusResult = { ok: false, error: { code: "failed", message: "GitLab checks are busy. Try again shortly." } };
        setView({ key, result: busy });
        return;
      }
      const pending = pendingExisting ?? gitService.getGitLabMergeRequestForCurrentBranch({
        workspacePath,
        ...(workspaceIdentity?.trim() ? { workspaceIdentity: workspaceIdentity.trim() } : {}),
      });
      statusReads.set(key, pending);
      const response = await pending;
      cacheResult(key, response);
      setView({ key, result: response });
    } catch (error) {
      const failed: StatusResult = { ok: false, error: { code: "failed", message: getErrorMessage(error) } };
      cacheResult(key, failed);
      setView({ key, result: failed });
    } finally {
      statusReads.delete(key);
      setLoading(false);
    }
  };

  const mr = result?.ok ? result.value : null;
  const Icon = loading
    ? LoaderCircle
    : result && !result.ok
      ? AlertCircle
      : mr?.state === "merged"
        ? GitMerge
        : mr?.state === "closed"
          ? GitPullRequestClosed
          : GitPullRequest;
  const label = requestLabel(result);
  const tone = result && !result.ok
    ? "text-warning"
    : mr?.state === "merged"
      ? "text-success"
      : mr?.state === "closed"
        ? "text-foreground-subtle"
        : "text-foreground-subtle";

  return (
    <span className={`inline-flex shrink-0 items-center gap-1 text-ui-xs ${tone}`} data-testid="gitlab-mr-badge">
      {mr ? (
        <a
          href={mr.url}
          target="_blank"
          rel="noreferrer"
          title={label}
          aria-label={label}
          className="inline-flex min-w-0 items-center gap-1 hover:text-foreground"
          onClick={(event) => event.stopPropagation()}
          data-testid="gitlab-mr-link"
        >
          <Icon aria-hidden className={`size-3.5 shrink-0 ${loading ? "animate-spin" : ""}`} />
          {!compact ? <span className="max-w-28 truncate">!{mr.iid}{mr.isDraft ? " draft" : ""} {mr.state}</span> : null}
        </a>
      ) : (
        <button
          type="button"
          disabled={loading}
          onClick={(event) => {
            // The badge sits inside a task row; checking must not also open the task.
            event.stopPropagation();
            void refresh(result !== null);
          }}
          title={label}
          aria-label={label}
          className="inline-flex min-w-0 items-center gap-1 hover:text-foreground disabled:opacity-70"
          data-testid="gitlab-mr-check"
        >
          <Icon aria-hidden className={`size-3.5 shrink-0 ${loading ? "animate-spin" : ""}`} />
          {!compact ? <span className="max-w-28 truncate">{result?.ok ? "No MR" : result ? "Retry MR" : "GitLab MR"}</span> : null}
        </button>
      )}
      {result ? (
        <button
          type="button"
          disabled={loading}
          onClick={(event) => {
            event.stopPropagation();
            void refresh(true);
          }}
          title="Refresh GitLab merge request status"
          aria-label="Refresh GitLab merge request status"
          className="inline-flex size-4 items-center justify-center hover:text-foreground disabled:opacity-70"
          data-testid="gitlab-mr-refresh"
        >
          <RefreshCw aria-hidden className={`size-3 ${loading ? "animate-spin" : ""}`} />
        </button>
      ) : null}
    </span>
  );
}
