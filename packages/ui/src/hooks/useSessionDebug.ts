import { useEffect, useState } from "react";
import type { SessionDebugSnapshot } from "@orvlet/shared";
import { useServices } from "@/hooks/useServices.js";

const REFRESH_INTERVAL_MS = 1000;
const EMPTY_DEBUG = { rounds: [], networkEntries: [], cache: null } as const;

export function useSessionDebug({
  workspacePath,
  workspaceIdentity,
  taskId,
  enabled = true,
  intervalMs = REFRESH_INTERVAL_MS,
  skipWhenHidden = false,
  refreshKey = "",
}: {
  workspacePath: string;
  workspaceIdentity?: string;
  taskId: string | null;
  enabled?: boolean;
  intervalMs?: number;
  /** Skip reads while the document is hidden (the status bar); the next visible tick reads. */
  skipWhenHidden?: boolean;
  /**
   * A change re-reads at once instead of waiting for the next interval (the status bar passes the
   * open task's phase, so a stopped turn's request is not shown as running). The last result stays
   * shown until the new read arrives.
   */
  refreshKey?: string;
}) {
  const { orvletAgentService } = useServices();
  const scopeKey = JSON.stringify([workspaceIdentity?.trim() || workspacePath, taskId]);
  const [result, setResult] = useState<{
    key: string;
    service: typeof orvletAgentService;
    data: SessionDebugSnapshot | null;
    error: boolean;
  } | null>(null);
  useEffect(() => {
    if (!enabled || !taskId) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = async () => {
      if (skipWhenHidden && typeof document !== "undefined" && document.visibilityState === "hidden") {
        if (!disposed) timer = setTimeout(() => void refresh(), intervalMs);
        return;
      }
      try {
        const data = await orvletAgentService.readSessionDebug({
          workspacePath,
          workspaceIdentity,
          sessionId: taskId,
        });
        if (!disposed) setResult({ key: scopeKey, service: orvletAgentService, data, error: false });
      } catch {
        if (!disposed)
          setResult((previous) => ({
            key: scopeKey,
            service: orvletAgentService,
            data:
              previous?.key === scopeKey && previous.service === orvletAgentService
                ? previous.data
                : null,
            error: true,
          }));
      } finally {
        // The download query is updated according to the completion section, not overlaping the request; the old results after the cutting task cannot cover the new task.
        if (!disposed) timer = setTimeout(() => void refresh(), intervalMs);
      }
    };
    void refresh();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [enabled, intervalMs, refreshKey, scopeKey, skipWhenHidden, taskId, workspaceIdentity, workspacePath, orvletAgentService]);
  const current = result?.key === scopeKey && result.service === orvletAgentService ? result : null;
  return { ...(current?.data ?? EMPTY_DEBUG), error: current?.error ?? false };
}
