/**
 * Share a read-only link for the task this pane shows (specs/task-share-read-only-link-row3152.md).
 * Task menus dispatch a window request; the pane that owns the task opens the consent sheet and
 * creates, copies or stops the one link for this exact workspace and task.
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import type { IPlatformService, TaskShareState, TaskShareView } from "@orvlet/shared";
import { isRemoteWorkspaceIdentity } from "@orvlet/shared";
import { logger } from "@/logger.js";
import { ReadOnlyTaskShareDialog } from "./ReadOnlyTaskShareDialog.js";
import { READ_ONLY_TASK_SHARE_EVENT } from "./readOnlyShareRequests.js";

function errorText(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

export function useReadOnlyTaskShare(input: {
  sessionId: string | null;
  title: string;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  platform: IPlatformService | null;
}): ReactNode {
  const { sessionId, title, workspacePath, workspaceIdentity, remoteSessionId, platform } = input;
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<TaskShareState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const workspace = workspaceIdentity?.trim() || workspacePath;
  const remote = Boolean(remoteSessionId) || isRemoteWorkspaceIdentity(workspaceIdentity ?? "");
  useEffect(() => { setOpen(false); setState(null); setError(null); }, [sessionId, workspace, remoteSessionId]);
  const share = useMemo<TaskShareView | null>(() => {
    if (!state || !sessionId) return null;
    return (
      state.shares.find(
        (candidate) =>
          candidate.taskId === sessionId &&
          candidate.workspace === workspace &&
          candidate.remote === remote &&
          candidate.remoteSessionId === remoteSessionId,
      ) ?? null
    );
  }, [remote, remoteSessionId, sessionId, state, workspace]);

  useEffect(() => {
    if (!sessionId || !platform?.createTaskShare || typeof window === "undefined") return;
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<{ taskId?: string; workspace?: string; remoteSessionId?: string }>).detail;
      if (detail?.taskId !== sessionId || detail.workspace !== workspace || detail.remoteSessionId !== remoteSessionId || event.defaultPrevented) return;
      event.preventDefault();
      setError(null);
      setOpen(true);
    };
    window.addEventListener(READ_ONLY_TASK_SHARE_EVENT, handler);
    return () => window.removeEventListener(READ_ONLY_TASK_SHARE_EVENT, handler);
  }, [sessionId, workspace, remoteSessionId, platform]);

  useEffect(() => {
    if (!open || !platform?.getTaskShareState) return undefined;
    let disposed = false;
    void platform
      .getTaskShareState()
      .then((next) => {
        if (!disposed) setState(next);
      })
      .catch((reason: unknown) => {
        if (!disposed) setError(errorText(reason));
      });
    const dispose = platform.onTaskShareStateChanged?.((next) => setState(next));
    return () => {
      disposed = true;
      dispose?.();
    };
  }, [open, platform]);

  const create = useCallback(() => {
    const createShare = platform?.createTaskShare;
    if (!createShare || !sessionId) return;
    setBusy(true);
    setError(null);
    void createShare({
      workspace,
      remote,
      ...(remoteSessionId ? { remoteSessionId } : {}),
      taskId: sessionId,
      title: title.trim() || "Task",
    })
      .then((next) => setState(next))
      .catch((reason: unknown) => {
        logger.warn("[task-share] link could not be created");
        setError(errorText(reason));
      })
      .finally(() => setBusy(false));
  }, [platform, remote, remoteSessionId, sessionId, title, workspace]);

  const stop = useCallback(() => {
    const revoke = platform?.revokeTaskShare;
    if (!revoke || !share) return;
    setBusy(true);
    setError(null);
    void revoke(share.id)
      .then((next) => setState(next))
      .catch((reason: unknown) => setError(errorText(reason)))
      .finally(() => setBusy(false));
  }, [platform, share]);

  const copy = useCallback(
    (url: string) => {
      const write = platform?.writeClipboardText;
      if (!write) return;
      void write.call(platform, url).catch(() => {
        logger.warn("[task-share] link could not be copied");
      });
    },
    [platform],
  );

  if (!sessionId || !platform?.createTaskShare) return null;
  return (
    <ReadOnlyTaskShareDialog
      open={open}
      onOpenChange={setOpen}
      taskTitle={title.trim() || "Task"}
      share={share}
      busy={busy}
      error={error}
      onCreate={create}
      onStop={stop}
      onCopy={copy}
    />
  );
}
