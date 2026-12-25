import { useCallback, useEffect, useRef, useState } from "react";
import type { PromptCacheWarmResult } from "@orvlet/shared/provider-cache-controls";
import { useServices } from "@/hooks/useServices.js";
import { logger } from "@/logger.js";

export type PromptCacheWarmState =
  | { readonly status: "idle" }
  | { readonly status: "warming" }
  | { readonly status: "done"; readonly result: PromptCacheWarmResult }
  | { readonly status: "failed"; readonly message: string };

/**
 * The desktop Warm action (specs/provider-cache-controls.md, "Explicit warming"): one explicit call
 * to the task's running agent per click, no retry and no background warming. A result that arrives
 * after the task changed is dropped.
 */
export function usePromptCacheWarm({
  workspacePath,
  workspaceIdentity,
  taskId,
}: {
  workspacePath: string;
  workspaceIdentity?: string;
  taskId: string | null;
}) {
  const { orvletAgentService } = useServices();
  const scopeKey = JSON.stringify([workspaceIdentity?.trim() || workspacePath, taskId]);
  const [state, setState] = useState<{ key: string; value: PromptCacheWarmState }>({
    key: scopeKey,
    value: { status: "idle" },
  });
  const scopeRef = useRef(scopeKey);
  useEffect(() => {
    scopeRef.current = scopeKey;
  }, [scopeKey]);
  const supported = typeof orvletAgentService.warmPromptCache === "function";
  const warm = useCallback(async () => {
    if (!taskId || typeof orvletAgentService.warmPromptCache !== "function") return;
    const key = scopeKey;
    setState({ key, value: { status: "warming" } });
    try {
      const result = await orvletAgentService.warmPromptCache({
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        sessionId: taskId,
      });
      if (scopeRef.current === key) setState({ key, value: { status: "done", result } });
    } catch (error) {
      logger.warn("[prompt-cache] cache warming failed", error);
      if (scopeRef.current === key) {
        setState({ key, value: { status: "failed", message: error instanceof Error ? error.message : String(error) } });
      }
    }
  }, [orvletAgentService, scopeKey, taskId, workspaceIdentity, workspacePath]);
  const current: PromptCacheWarmState = state.key === scopeKey ? state.value : { status: "idle" };
  return { supported, state: current, warm };
}
