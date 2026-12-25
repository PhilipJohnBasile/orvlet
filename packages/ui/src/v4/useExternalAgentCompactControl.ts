import { useCallback, useEffect } from "react";
import { toast } from "@/components/ui/toast.js";
import { logger } from "@/logger.js";
import {
  addExternalAgentCompactListener,
  addExternalAgentRestartListener,
  useExternalAgentCompactStateStore,
} from "@/v4/externalAgentCompactRequests.js";

/**
 * The pane owns dispatch; this hook publishes the task's external agent to the task menu and asks
 * the runtime to compact or restart that agent's session (specs/external-agents.md).
 */
export function useExternalAgentCompactControl({
  workspacePath,
  workspaceIdentity,
  sessionId,
  agentTitle,
  dispatchCompact,
  dispatchKeep,
  dispatchRestart,
}: {
  workspacePath: string;
  workspaceIdentity?: string;
  sessionId: string | null;
  agentTitle: string | undefined;
  dispatchCompact: (sessionId: string) => Promise<{ status: string; message?: string }>;
  dispatchKeep: (
    sessionId: string,
    lastPromptAt: number,
  ) => Promise<{ status: string; message?: string }>;
  dispatchRestart?: (sessionId: string) => Promise<{ status: string; message?: string }>;
}) {
  const normalizedIdentity = workspaceIdentity?.trim() || undefined;
  const title = agentTitle?.trim() || undefined;
  const requestCompact = useCallback(async () => {
    if (!sessionId || !title) return;
    try {
      const ack = await dispatchCompact(sessionId);
      if (ack.status === "accepted" || ack.status === "noop") {
        toast(`Asked ${title} to compact its context.`);
      } else {
        toast(ack.message ?? `Could not compact ${title}'s context.`, { variant: "warning" });
      }
    } catch (error) {
      logger.warn(`[v4-pane] compactExternalAgent failed: ${String(error)}`);
      toast(`Could not compact ${title}'s context.`, { variant: "warning" });
    }
  }, [dispatchCompact, sessionId, title]);
  const keepForPrompt = useCallback(
    async (lastPromptAt: number) => {
      if (!sessionId || !title) return;
      try {
        const ack = await dispatchKeep(sessionId, lastPromptAt);
        if (ack.status === "accepted" || ack.status === "noop") return;
        toast(ack.message ?? `Could not keep ${title}'s context.`, { variant: "warning" });
      } catch (error) {
        logger.warn(`[v4-pane] dismissExternalAgentCompaction failed: ${String(error)}`);
        toast(`Could not keep ${title}'s context.`, { variant: "warning" });
      }
    },
    [dispatchKeep, sessionId, title],
  );
  const requestRestart = useCallback(async () => {
    if (!sessionId || !title || !dispatchRestart) return;
    try {
      const ack = await dispatchRestart(sessionId);
      if (ack.status === "accepted" || ack.status === "noop") {
        toast(`Restarted ${title} session.`);
      } else {
        toast(ack.message ?? `Could not restart ${title}'s session.`, { variant: "warning" });
      }
    } catch (error) {
      logger.warn(`[v4-pane] restartExternalAgent failed: ${String(error)}`);
      toast(`Could not restart ${title}'s session.`, { variant: "warning" });
    }
  }, [dispatchRestart, sessionId, title]);
  useEffect(() => {
    if (!sessionId || !title) return;
    return useExternalAgentCompactStateStore
      .getState()
      .attach(
        { workspacePath, workspaceIdentity: normalizedIdentity, taskId: sessionId },
        { agentTitle: title },
      );
  }, [workspacePath, normalizedIdentity, sessionId, title]);
  useEffect(() => {
    if (!sessionId || !title) return;
    let live = true;
    const disposeCompact = addExternalAgentCompactListener(
      { workspacePath, workspaceIdentity: normalizedIdentity, taskId: sessionId },
      () => {
        if (live) void requestCompact();
      },
    );
    const disposeRestart = addExternalAgentRestartListener(
      { workspacePath, workspaceIdentity: normalizedIdentity, taskId: sessionId },
      () => {
        if (live) void requestRestart();
      },
    );
    return () => {
      live = false;
      disposeCompact();
      disposeRestart();
    };
  }, [normalizedIdentity, requestCompact, requestRestart, sessionId, title, workspacePath]);

  return { requestCompact, keepForPrompt, requestRestart };
}
