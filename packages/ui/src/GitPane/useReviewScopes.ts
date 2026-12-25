// Review pane scopes (specs/review-and-diff.md, "Scopes"): reads one commit or the branch against a
// chosen base through the workspace's own Git service, and the task's last turn through its existing
// conversation connection. Read-only; nothing here stages, sends or changes files.
import { useEffect, useMemo, useState } from "react";
import { REVISION_REVIEW_COMMIT_LIMIT, type GitGraphRef, type ReviewBranchCommit } from "@orvlet/shared";
import type { IGitService } from "@orvlet/services";
import type { GitPaneDataset } from "@/hooks/useGitRepository.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { acquireWorkspaceConnection, type WorkspaceConnectionLease } from "@/v4/workspaceConnectionRegistry.js";
import type { SessionLease } from "@/v4/sessionDataLayer.js";
import { useConversationProjection } from "@/v4/useConversationProjection.js";
import { createGitStatusCache } from "@/git-action-menu/gitStatusCache.js";
import { SCOPE_KEPT_NOTICE, findLastAgentTurn, isVanishedScopeError, lastTurnItemsToDataset, revisionDiffToDataset, sumChangeLines } from "@/GitPane/reviewScopes.js";

export interface ReviewScopeState {
  status: "idle" | "loading" | "ready" | "error";
  dataset: GitPaneDataset | null;
  error: string | null;
  /** The chosen commit or base no longer exists: the pane resets to the branch scope. */
  vanished?: boolean;
  /** A refresh failed but the last good list is kept; set once per failing streak. */
  notice?: string;
}

const IDLE: ReviewScopeState = { status: "idle", dataset: null, error: null };

/** Review scopes already read in this window (specs/pr-follow-up-actions.md, "Status cache"). */
const scopeCache = createGitStatusCache<GitPaneDataset>();
/** The One commit picker shows the same newest 100 commits as the branch comparison (row 3210). */
export const REVIEW_RECENT_COMMIT_LIMIT = REVISION_REVIEW_COMMIT_LIMIT;
const isVanishedCommit = (error: unknown) => isVanishedScopeError(getErrorMessage(error));

/** `target` is a `/review`-style revision (`<commit>`, `A...B`); null keeps the scope idle. */
export function useRevisionScope(input: {
  gitService: IGitService;
  workspacePath: string;
  workspaceIdentity?: string;
  sourceId: "commit" | "branch";
  target: string | null;
  refreshToken: unknown;
}): ReviewScopeState {
  const { gitService, workspacePath, workspaceIdentity, sourceId, target, refreshToken } = input;
  const [state, setState] = useState<ReviewScopeState & { key: string; failing?: boolean }>({ ...IDLE, key: "" });
  const key = target ? `${workspaceIdentity?.trim() || workspacePath}\u0000${sourceId}\u0000${target}` : "";
  useEffect(() => {
    if (!target) return;
    let current = true;
    const workspaceKey = workspaceIdentity?.trim() || workspacePath;
    // A scope read before in this window paints at once from the cache, then refreshes.
    const cached = scopeCache.peek(workspaceKey, sourceId, target);
    setState((previous) =>
      cached
        ? {
            status: "ready",
            dataset: cached,
            error: null,
            key,
            ...(previous.key === key && previous.failing ? { failing: true } : {}),
          }
        : {
            status: "loading",
            dataset: previous.key === key ? previous.dataset : null,
            error: null,
            key,
            ...(previous.key === key && previous.failing ? { failing: true } : {}),
          },
    );
    scopeCache
      .read(
        workspaceKey,
        sourceId,
        target,
        async () =>
          revisionDiffToDataset(
            sourceId,
            workspacePath,
            await gitService.getRevisionReviewDiff({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}), target }),
          ),
        isVanishedCommit,
      )
      .then(
        (dataset) => {
          if (current) setState({ status: "ready", dataset, error: null, key });
        },
        (error: unknown) => {
          if (!current) return;
          const message = getErrorMessage(error);
          if (isVanishedScopeError(message)) {
            setState({ status: "error", dataset: null, error: message, vanished: true, key });
            return;
          }
          // A timeout or network error keeps the chosen scope and its last good list.
          setState((previous) =>
            previous.key === key && previous.dataset
              ? {
                  status: "ready",
                  dataset: previous.dataset,
                  error: null,
                  key,
                  failing: true,
                  ...(previous.failing ? {} : { notice: SCOPE_KEPT_NOTICE }),
                }
              : { status: "error", dataset: null, error: message, key },
          );
        },
      );
    return () => {
      current = false;
    };
  }, [gitService, key, refreshToken, sourceId, target, workspaceIdentity, workspacePath]);
  return target && state.key === key ? state : IDLE;
}

/** Recent commits of the branch comparison for the One commit picker (newest first). */
export function useRecentCommitRange(input: {
  gitService: IGitService;
  workspacePath: string;
  workspaceIdentity?: string;
  baseRef?: string | null;
  enabled: boolean;
  refreshToken: unknown;
}): { commits: ReviewBranchCommit[]; truncated: boolean; historyFallback?: boolean; error?: string } {
  const { gitService, workspacePath, workspaceIdentity, baseRef, enabled, refreshToken } = input;
  const key = `${workspaceIdentity?.trim() || workspacePath}\0${baseRef ?? ""}`;
  const [state, setState] = useState<{ key: string; service: IGitService; commits: ReviewBranchCommit[]; truncated: boolean; historyFallback?: boolean; error?: string }>({
    key,
    service: gitService,
    commits: [],
    truncated: false,
  });
  useEffect(() => {
    if (!enabled) return;
    let current = true;
    gitService
      .getReviewBranchCommits({
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        ...(baseRef?.trim() ? { baseRef: baseRef.trim() } : {}),
      })
      .then(
        (result) => {
          if (current) setState({ key, service: gitService, commits: result.commits, truncated: result.truncated, ...(result.historyFallback ? { historyFallback: true } : {}) });
        },
        (error: unknown) => {
          if (current) setState({ key, service: gitService, commits: [], truncated: false, error: getErrorMessage(error) });
        },
      );
    return () => {
      current = false;
    };
  }, [key, baseRef, enabled, gitService, refreshToken, workspaceIdentity, workspacePath]);
  return enabled && state.key === key && state.service === gitService ? state : { commits: [], truncated: false };
}

export function useRecentCommits(input: {
  gitService: IGitService;
  workspacePath: string;
  workspaceIdentity?: string;
  baseRef?: string | null;
  enabled: boolean;
  refreshToken: unknown;
}): ReviewBranchCommit[] {
  return useRecentCommitRange(input).commits;
}

/** Branch names for the Compare with field, from the repository's refs. */
export function useBranchNames(input: {
  gitService: IGitService;
  workspacePath: string;
  enabled: boolean;
  refreshToken: unknown;
}): string[] {
  const { gitService, workspacePath, enabled, refreshToken } = input;
  const [refs, setRefs] = useState<GitGraphRef[]>([]);
  useEffect(() => {
    if (!enabled) return;
    let current = true;
    gitService.getGraphRefs({ workspacePath }).then(
      (result) => {
        if (current) setRefs(result.refs);
      },
      () => {
        if (current) setRefs([]);
      },
    );
    return () => {
      current = false;
    };
  }, [enabled, gitService, refreshToken, workspacePath]);
  return useMemo(
    () => [...new Set(refs.filter((ref) => ref.kind !== "tag").map((ref) => ref.name))],
    [refs],
  );
}

/**
 * The task's last agent turn: its recorded file changes with their hunks, read with the same
 * `fileChanges` query as the turn's Changes card. Without a task the scope stays idle.
 */
export function useLastTurnChanges(input: {
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  sessionId: string | null;
  enabled: boolean;
  /** All folders of a multi-folder project, main folder first; the turn's files of every folder are shown. */
  folders?: readonly string[];
}): ReviewScopeState {
  const { workspacePath, workspaceIdentity, remoteSessionId, sessionId, enabled } = input;
  const folders = input.folders && input.folders.length > 0 ? input.folders : [workspacePath];
  const foldersKey = folders.join("\u0000");
  const resolution = useWorkspaceServicesResolution(workspacePath, remoteSessionId, workspaceIdentity);
  const { orvletAgentService } = resolution.services;
  const platform = useOptionalPlatform();
  const active = enabled && resolution.rpcReady && Boolean(sessionId);
  const leaseKey = `${workspaceIdentity?.trim() || workspacePath}\u0000${resolution.remoteSessionId ?? ""}\u0000${sessionId ?? ""}`;
  const [connection, setConnection] = useState<{ key: string; workspace: WorkspaceConnectionLease; session: SessionLease } | null>(null);
  useEffect(() => {
    if (!active || !sessionId) return;
    const workspace = acquireWorkspaceConnection(
      {
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        ...(resolution.remoteSessionId ? { remoteSessionId: resolution.remoteSessionId } : {}),
      },
      orvletAgentService,
      resolution.isRemoteTarget ? undefined : platform?.createLocalMediaPreviewUrl,
    );
    workspace.activateRemoteService();
    const session = workspace.layer.acquire(sessionId);
    setConnection({ key: leaseKey, workspace, session });
    return () => {
      session.release();
      workspace.release();
    };
  }, [active, leaseKey, orvletAgentService, platform?.createLocalMediaPreviewUrl, resolution.isRemoteTarget, resolution.remoteSessionId, sessionId, workspaceIdentity, workspacePath]);
  const current = active && connection?.key === leaseKey ? connection : null;
  const projection = useConversationProjection(current?.session ?? null);
  const snapshot = projection.snapshot?.sessionId === sessionId ? projection.snapshot : null;
  const turn = useMemo(() => (snapshot ? findLastAgentTurn(snapshot.rows.window) : null), [snapshot]);
  const turnKey = turn
    ? `${turn.rowId}:${turn.entityId}:${turn.state}:${turn.fileChanges?.files ?? 0}/${turn.fileChanges?.additions ?? 0}/${turn.fileChanges?.deletions ?? 0}/${turn.fileChanges?.state ?? ""}/${turn.fileChanges?.shell ?? ""}/${turn.fileChanges?.shellFiles ?? 0}`
    : "";
  const [result, setResult] = useState<ReviewScopeState & { key: string }>({ ...IDLE, key: "" });
  const resultKey = `${leaseKey}\u0000${turnKey}\u0000${foldersKey}`;
  useEffect(() => {
    if (!current || !snapshot) return;
    const label = turn ? (folders.length > 1 ? `the agent's last turn in all ${folders.length} folders` : "the agent's last turn") : null;
    if (!turn?.entityId || !turn.fileChanges || turn.fileChanges.files <= 0 || turn.fileChanges.state === "reverted") {
      setResult({ status: "ready", dataset: lastTurnItemsToDataset(workspacePath, [], label, folders), error: null, key: resultKey });
      return;
    }
    let live = true;
    setResult((previous) => ({ status: "loading", dataset: previous.key === resultKey ? previous.dataset : null, error: null, key: resultKey }));
    current.workspace.transport
      .fileChanges({
        sessionId: snapshot.sessionId,
        target: { rowId: turn.rowId, entityId: turn.entityId },
        baseRevision: snapshot.revision,
        baseLogEpoch: snapshot.logEpoch,
      })
      .then(
        (changes) => {
          if (live) setResult({ status: "ready", dataset: lastTurnItemsToDataset(workspacePath, changes.items, label, folders, changes.shell), error: null, key: resultKey });
        },
        (error: unknown) => {
          if (live) setResult({ status: "error", dataset: null, error: getErrorMessage(error), key: resultKey });
        },
      );
    return () => {
      live = false;
    };
    // The snapshot revision is read when the turn changes; other projection updates do not refetch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current, resultKey]);
  return current && result.key === resultKey ? result : IDLE;
}

/**
 * Added/removed lines of each folder's uncommitted changes, for the Folder picker of a multi-folder
 * project (specs/multi-folder-projects.md). One status read per folder, again when the pane refreshes.
 */
export function useFolderChangeCounts(input: {
  gitService: IGitService;
  folders: readonly string[];
  refreshToken: unknown;
}): ReadonlyMap<string, { added: number; removed: number }> {
  const { gitService, folders, refreshToken } = input;
  const foldersKey = folders.join("\u0000");
  const [counts, setCounts] = useState<ReadonlyMap<string, { added: number; removed: number }>>(new Map());
  useEffect(() => {
    if (folders.length < 2) return;
    let current = true;
    void Promise.all(
      folders.map(async (folder) => {
        try {
          const result = await gitService.refresh({ workspacePath: folder });
          return [folder, sumChangeLines([...result.unstagedChanges, ...result.stagedChanges])] as const;
        } catch {
          return null;
        }
      }),
    ).then((entries) => {
      if (current) setCounts(new Map(entries.filter((entry): entry is NonNullable<typeof entry> => entry !== null)));
    });
    return () => {
      current = false;
    };
    // foldersKey stands for the folder list.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [foldersKey, gitService, refreshToken]);
  return counts;
}
