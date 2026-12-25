import { useEffect, useMemo, useState } from "react";
import type { V4ConversationWorkflowRunNodeResultResult } from "@orvlet/shared/orvlet-protocol-v4";
import { logger } from "@/logger.js";
import { useV4Conversation } from "@/v4/V4ConversationContext.js";

/** Fetch a workspace node body only when its card expands. Cache by session, run and site@sequence for collapse/reopen and cross-tab reuse. Cache only immutable settled journal rows; running rows have no cacheable body. Keep at most 256 entries, evicting the oldest: 256 bodies capped at 32 KB fit the renderer's 8 MB immediate-reopening budget. */

const CACHE_CAP = 256;
const cache = new Map<string, V4ConversationWorkflowRunNodeResultResult>();

function cacheKey(sessionId: string, runId: string, siteId: string, ordinal: number): string {
  return `${sessionId}\u0000${runId}\u0000${siteId}@${ordinal}`;
}

function remember(key: string, value: V4ConversationWorkflowRunNodeResultResult): void {
  if (cache.size >= CACHE_CAP) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
}

interface WorkflowRunNodeResultState {
  result: V4ConversationWorkflowRunNodeResultResult | null;
  loading: boolean;
  error: string | null;
}

export function useWorkflowRunNodeResult(options: {
  sessionId: string;
  runId: string;
  siteId: string;
  ordinal: number;
  /** Disabled means no read, including collapsed cards and running rows. */
  enabled?: boolean;
}): WorkflowRunNodeResultState {
  const { workflowRunNodeResult } = useV4Conversation();
  const { ordinal, runId, sessionId, siteId } = options;
  const key = cacheKey(sessionId, runId, siteId, ordinal);
  const enabled =
    options.enabled !== false && sessionId.length > 0 && runId.length > 0 && siteId.length > 0;
  const [state, setState] = useState<WorkflowRunNodeResultState>(() => ({
    result: cache.get(key) ?? null,
    loading: false,
    error: null,
  }));

  useEffect(() => {
    const cached = cache.get(key);
    if (cached !== undefined) {
      setState({ result: cached, loading: false, error: null });
      return;
    }
    if (!enabled) {
      setState({ result: null, loading: false, error: null });
      return;
    }
    let alive = true;
    setState({ result: null, loading: true, error: null });
    void (async () => {
      try {
        const result = await workflowRunNodeResult({ sessionId, runId, siteId, ordinal });
        if (!alive) return;
        if (result.status !== "running") remember(key, result);
        setState({ result, loading: false, error: null });
      } catch (caught) {
        if (!alive) return;
        const message = caught instanceof Error ? caught.message : String(caught);
        logger.warn("[workflow-workspace] Could not read node body", {
          error: message,
          ordinal,
          runId,
          sessionId,
          siteId,
        });
        setState({ result: null, loading: false, error: message });
      }
    })();
    return () => {
      alive = false;
    };
  }, [enabled, key, ordinal, runId, sessionId, siteId, workflowRunNodeResult]);

  return useMemo(() => state, [state]);
}
