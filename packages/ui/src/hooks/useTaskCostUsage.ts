import { useEffect, useMemo, useRef, useState } from "react";
import type { OrvletTaskTokenUsageResult } from "@orvlet/shared";
import { summarizeRecordedCosts, summarizeTaskTotalCosts } from "@orvlet/shared/model-cost";
import { logger } from "@/logger.js";
import { useOrvletTaskService } from "@/hooks/useOrvletTaskService.js";

export interface TaskCostUsageState {
  loading: boolean;
  usage: OrvletTaskTokenUsageResult | null;
  error: string | null;
}

const INITIAL_STATE: TaskCostUsageState = { loading: false, usage: null, error: null };

/**
 * Reads a task's recorded usage per serving model with its priced cost
 * (specs/model-cost-and-budgets.md). The workspace's own Host answers from its usage store, so
 * remote workspaces report their own usage. `refreshKey` re-reads after the task changed.
 */
export function useTaskCostUsage({
  workspacePath,
  workspaceIdentity,
  taskId,
  refreshKey,
  enabled = true,
  sessionDetails = false,
}: {
  workspacePath: string;
  workspaceIdentity?: string;
  taskId: string | null;
  refreshKey?: unknown;
  enabled?: boolean;
  /** `/session`: also count messages and report the storage path (reads the whole task). */
  sessionDetails?: boolean;
}) {
  const orvletTaskService = useOrvletTaskService(workspacePath, undefined, workspaceIdentity);
  const [state, setState] = useState<TaskCostUsageState>(INITIAL_STATE);
  const requestVersionRef = useRef(0);

  useEffect(() => {
    let disposed = false;
    if (!taskId || !enabled || !workspacePath) {
      requestVersionRef.current += 1;
      setState(INITIAL_STATE);
      return () => {
        disposed = true;
      };
    }
    const requestVersion = requestVersionRef.current + 1;
    requestVersionRef.current = requestVersion;
    // Keep the last value while re-reading so the badge does not flicker between turns.
    setState((previous) => ({ ...previous, loading: true }));
    void orvletTaskService
      .getTaskTokenUsage({
        taskId,
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        ...(sessionDetails ? { sessionDetails: true } : {}),
      })
      .then((usage) => {
        if (disposed || requestVersionRef.current !== requestVersion) return;
        setState({ loading: false, usage, error: null });
      })
      .catch((error: unknown) => {
        if (disposed || requestVersionRef.current !== requestVersion) return;
        const message = error instanceof Error ? error.message : String(error);
        logger.warn("[useTaskCostUsage] Reading task usage failed", { taskId, error: message });
        setState({ loading: false, usage: null, error: message });
      });
    return () => {
      disposed = true;
    };
  }, [enabled, orvletTaskService, refreshKey, sessionDetails, taskId, workspaceIdentity, workspacePath]);

  const summary = useMemo(
    () => (state.usage?.models ? summarizeRecordedCosts(state.usage.models) : null),
    [state.usage],
  );
  // The task's total with its subagents and workflow actors, for the header, status bar and context card.
  const totalSummary = useMemo(
    () => (state.usage ? summarizeTaskTotalCosts(state.usage) : null),
    [state.usage],
  );
  return { ...state, summary, totalSummary };
}
