import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { TaskFolderProjectView, TaskFolderRemoveResult } from "@orvlet/shared/task-folder-view";
import type { TaskFolderRewindResult } from "@orvlet/shared/task-folders";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";

export interface TaskFoldersTargetInput {
  workspacePath?: string | null;
  workspaceIdentity?: string | null;
  workspaceRemoteSessionId?: string | null;
}

type SystemService = ReturnType<typeof useWorkspaceServicesResolution>["services"]["systemService"];

export interface TaskFoldersState {
  /** The Host that owns this project does not offer task folders (an older Host). */
  unavailable: boolean;
  view: TaskFolderProjectView | null;
  loading: boolean;
  /** The action in progress, if any. */
  pending: string | null;
  error: string | null;
  rewindResult: TaskFolderRewindResult | null;
  lastRemoval: TaskFolderRemoveResult | null;
  /** What happened to the project's custom worktree layout in the last create or removal. */
  layoutNotice: string | null;
  target: { workspacePath: string; workspaceIdentity?: string } | null;
  refresh: () => Promise<void>;
  /** Runs one Host action, then re-reads the view. Returns false when the action failed. */
  run: <T>(label: string, action: (service: Required<SystemService>) => Promise<T>, after?: (result: T) => void) => Promise<boolean>;
}

const errorText = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause)).replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, "");

/**
 * Task folders of a project on the Host that owns it (specs/multi-folder-projects.md, "Desktop
 * wiring"). The Host owns the store; this hook keeps only the last view it read and drops any
 * response for a superseded request or another project.
 */
export function useTaskFolders(input: TaskFoldersTargetInput): TaskFoldersState {
  const workspacePath = input.workspacePath?.trim() || undefined;
  const workspaceIdentity = input.workspaceIdentity?.trim() || undefined;
  const resolution = useWorkspaceServicesResolution(workspacePath ?? null, input.workspaceRemoteSessionId ?? null, workspaceIdentity ?? null);
  const systemService = resolution.services.systemService;
  const unavailable = !resolution.rpcReady || (resolution.isRemoteTarget && !workspaceIdentity) ||
    typeof systemService.getTaskFolders !== "function";
  const projectKey = workspaceIdentity ?? workspacePath ?? "";
  const [view, setView] = useState<TaskFolderProjectView | null>(null);
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [rewindResult, setRewindResult] = useState<TaskFolderRewindResult | null>(null);
  const [lastRemoval, setLastRemoval] = useState<TaskFolderRemoveResult | null>(null);
  const [layoutNotice, setLayoutNotice] = useState<string | null>(null);
  const versionRef = useRef(0);
  const owner = useMemo(() => ({ projectKey, systemService, session: resolution.remoteSessionId, unavailable }),
    [projectKey, systemService, resolution.remoteSessionId, unavailable]);
  const active = useRef<typeof owner | null>(null);
  const running = useRef(false);
  useLayoutEffect(() => {
    active.current = owner;
    running.current = false;
    setPending(null);
    setView(null);
    return () => {
      active.current = null;
      versionRef.current += 1;
    };
  }, [owner]);
  const target = workspacePath ? { workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) } : null;

  const refresh = useCallback(async () => {
    if (active.current !== owner) return;
    const version = versionRef.current + 1;
    versionRef.current = version;
    if (unavailable || !workspacePath || typeof systemService.getTaskFolders !== "function") {
      setView(null);
      setLoading(false);
      return;
    }
    try {
      const next = await systemService.getTaskFolders({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) });
      if (versionRef.current !== version || active.current !== owner || next.projectKey !== projectKey) return;
      setView(next);
    } catch (cause) {
      if (versionRef.current !== version || active.current !== owner) return;
      logger.warn("[task-folders] reading failed");
      setError(`Could not read the task folders: ${errorText(cause)}`);
    } finally {
      if (versionRef.current === version) setLoading(false);
    }
  }, [owner, projectKey, unavailable, systemService, workspaceIdentity, workspacePath]);

  useEffect(() => {
    setView(null);
    setError(null);
    setRewindResult(null);
    setLastRemoval(null);
    setLayoutNotice(null);
    setLoading(true);
    void refresh();
  }, [refresh]);

  const run = useCallback<TaskFoldersState["run"]>(async (label, action, after) => {
    if (unavailable || active.current !== owner || running.current) return false;
    running.current = true;
    setPending(label);
    setError(null);
    try {
      const result = await action(systemService as Required<SystemService>);
      if (active.current !== owner) return false;
      after?.(result);
      return true;
    } catch (cause) {
      if (active.current === owner) setError(errorText(cause));
      return false;
    } finally {
      if (active.current === owner) {
        await refresh();
        if (active.current === owner) {
          running.current = false;
          setPending(null);
        }
      }
    }
  }, [owner, refresh, systemService, unavailable]);

  const wrappedRun = useCallback<TaskFoldersState["run"]>((label, action, after) => run(label, action, (result) => {
    if (result && typeof result === "object" && "rewound" in result && "skipped" in result) setRewindResult(result as unknown as TaskFolderRewindResult);
    if (result && typeof result === "object" && "manifestRemoved" in result) setLastRemoval(result as unknown as TaskFolderRemoveResult);
    const layout = result && typeof result === "object" && "layout" in result ? (result as { layout?: { message?: unknown } }).layout : undefined;
    if (layout && typeof layout.message === "string") setLayoutNotice(layout.message);
    after?.(result);
  }), [run]);

  return { unavailable, view, loading, pending, error, rewindResult, lastRemoval, layoutNotice, target, refresh, run: wrappedRun };
}
