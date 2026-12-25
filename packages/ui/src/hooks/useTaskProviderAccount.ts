// The account a task uses for its provider (specs/provider-account-switcher.md, "Per-task account").
// The Host that owns the task stores the choice in its task index; this hook reads it through the
// task service of the pane's own workspace and re-reads when the Host announces a change for this
// task or when the caller's refresh key (the provider settings revision) changes.
import { useCallback, useEffect, useRef, useState } from "react";
import type { OrvletWorkspaceEvent, TaskProviderAccountView } from "@orvlet/shared";
import { useServices } from "@/hooks/useServices.js";
import { logger } from "@/logger.js";

export interface TaskProviderAccountScope {
  taskId: string;
  workspacePath: string;
  workspaceIdentity?: string;
  providerId: string;
}

export interface TaskProviderAccountState {
  /** Null until the first read finished, or when it failed. */
  view: TaskProviderAccountView | null;
  /** `null` returns the task to the provider's active account. */
  setAccount(accountId: string | null): Promise<void>;
}

function workspaceKeyOf(scope: { workspacePath: string; workspaceIdentity?: string }): string {
  return scope.workspaceIdentity?.trim() || scope.workspacePath;
}

export function useTaskProviderAccount(
  scope: TaskProviderAccountScope | null,
  refreshKey?: unknown,
): TaskProviderAccountState {
  const { orvletTaskService } = useServices();
  const [state, setState] = useState<{ key: string; view: TaskProviderAccountView | null } | null>(null);
  const taskId = scope?.taskId ?? "";
  const workspacePath = scope?.workspacePath ?? "";
  const workspaceIdentity = scope?.workspaceIdentity?.trim() || undefined;
  const providerId = scope?.providerId ?? "";
  const scopeKey = scope ? `${workspaceKeyOf(scope)}\u0000${taskId}\u0000${providerId}` : "";
  const requestSeq = useRef(0);

  const target = useCallback(
    () => ({ taskId, workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}), providerId }),
    [providerId, taskId, workspaceIdentity, workspacePath],
  );

  const reload = useCallback(() => {
    if (!scopeKey) return;
    const seq = ++requestSeq.current;
    orvletTaskService
      .getTaskProviderAccount(target())
      .then((view) => {
        // A slower earlier read must not overwrite a newer one.
        if (seq === requestSeq.current) setState({ key: scopeKey, view });
      })
      .catch((error: unknown) => {
        if (seq !== requestSeq.current) return;
        logger.warn("[task-provider-account] reading the task's account failed", error);
        setState({ key: scopeKey, view: null });
      });
  }, [orvletTaskService, scopeKey, target]);

  useEffect(() => {
    if (!scopeKey) return;
    reload();
    const disposable = orvletTaskService.onDynamicWorkspaceEvent({
      workspacePath,
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
    })((event: OrvletWorkspaceEvent) => {
      if (event.type !== "workspace_task_annotations_changed") return;
      if (event.taskId !== taskId) return;
      if (workspaceKeyOf(event) !== workspaceKeyOf({ workspacePath, workspaceIdentity })) return;
      reload();
    });
    return () => disposable.dispose();
  }, [orvletTaskService, reload, scopeKey, taskId, workspaceIdentity, workspacePath, refreshKey]);

  const setAccount = useCallback(
    async (accountId: string | null) => {
      if (!scopeKey) throw new Error("This conversation is not a saved task yet.");
      const seq = ++requestSeq.current;
      const view = await orvletTaskService.setTaskProviderAccount({ ...target(), accountId });
      if (seq === requestSeq.current) setState({ key: scopeKey, view });
    },
    [orvletTaskService, scopeKey, target],
  );

  return { view: state && state.key === scopeKey ? state.view : null, setAccount };
}
