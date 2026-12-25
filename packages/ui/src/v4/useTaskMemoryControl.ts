import { useEffect } from "react";
import { toast } from "@/components/ui/toast.js";
import { logger } from "@/logger.js";
import { addTaskMemoryListener, useTaskMemoryStateStore } from "@/v4/taskMemoryRequests.js";

/** The pane owns dispatch; this hook exposes only the runtime snapshot to its task menu. */
export function useTaskMemoryControl({
  workspacePath,
  workspaceIdentity,
  sessionId,
  enabled,
  dispatchCommand,
}: {
  workspacePath: string;
  workspaceIdentity?: string;
  sessionId: string | null;
  enabled: boolean | undefined;
  dispatchCommand: (
    type: "setTaskMemory",
    payload: { enabled: boolean },
    sessionId: string,
  ) => Promise<{ status: string; message?: string }>;
}) {
  const normalizedIdentity = workspaceIdentity?.trim() || undefined;
  useEffect(() => {
    if (!sessionId || enabled === undefined) return;
    return useTaskMemoryStateStore
      .getState()
      .attach(
        { workspacePath, workspaceIdentity: normalizedIdentity, taskId: sessionId },
        { enabled },
      );
  }, [workspacePath, normalizedIdentity, sessionId, enabled]);
  const available = enabled !== undefined;
  useEffect(() => {
    if (!sessionId || !available) return;
    let live = true;
    let revision = 0;
    const dispose = addTaskMemoryListener(
      { workspacePath, workspaceIdentity: normalizedIdentity, taskId: sessionId },
      (next) => {
        const requestRevision = ++revision;
        void Promise.resolve()
          .then(() => dispatchCommand("setTaskMemory", { enabled: next }, sessionId))
          .then((ack) => {
            if (!live || requestRevision !== revision) return;
            if (ack.status === "accepted" || ack.status === "noop") {
              toast(
                next
                  ? "Memory is on for this task from its next message."
                  : "Memory is off for this task from its next message.",
              );
            } else {
              toast(ack.message ?? "Could not change memory for this task.", {
                variant: "warning",
              });
            }
          })
          .catch((error: unknown) => {
            if (!live || requestRevision !== revision) return;
            logger.warn(`[v4-pane] setTaskMemory failed: ${String(error)}`);
            toast("Could not change memory for this task.", { variant: "warning" });
          });
      },
    );
    return () => {
      live = false;
      dispose();
    };
  }, [available, dispatchCommand, sessionId, workspacePath, normalizedIdentity]);
}
