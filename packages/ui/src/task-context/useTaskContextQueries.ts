import { useEffect, useState } from "react";
import type { IOrvletAgentService, ITaskOutputService, TaskOutput } from "@orvlet/services";
import type { OrvletSessionSubagentsResult } from "@orvlet/shared";
import { taskContextScopeKey, type TaskContextScope } from "./taskContextModel.js";

export type TaskContextQuery<T> =
  | { status: "loading" | "unavailable" | "error" }
  | { status: "ready"; value: T };

export interface TaskContextQueries {
  outputs: TaskContextQuery<TaskOutput[]>;
  workers: TaskContextQuery<OrvletSessionSubagentsResult>;
}

export function useTaskContextQueries(options: {
  scope: TaskContextScope;
  enabled: boolean;
  outputService?: Pick<ITaskOutputService, "listTaskOutputs">;
  agentService?: Pick<IOrvletAgentService, "listSessionSubagents">;
  refreshKey: string;
}): TaskContextQueries {
  const { scope, enabled, outputService, agentService, refreshKey } = options;
  const scopeKey = taskContextScopeKey(scope);
  const [result, setResult] = useState<{ key: string; outputService: typeof outputService; agentService: typeof agentService; data: TaskContextQueries } | null>(null);
  useEffect(() => {
    if (!enabled || !scope.sessionId) return;
    let current = true;
    const initial: TaskContextQueries = {
      outputs: { status: outputService ? "loading" : "unavailable" },
      workers: { status: typeof agentService?.listSessionSubagents === "function" ? "loading" : "unavailable" },
    };
    setResult({ key: scopeKey, outputService, agentService, data: initial });
    const update = <K extends keyof TaskContextQueries>(kind: K, value: TaskContextQueries[K]) => {
      if (!current) return;
      setResult((previous) => previous?.key === scopeKey ? { ...previous, data: { ...previous.data, [kind]: value } } : previous);
    };
    if (outputService) {
      void Promise.resolve().then(() => outputService.listTaskOutputs({ workspaceKey: scope.workspaceIdentity?.trim() || scope.workspacePath, taskId: scope.sessionId! })).then(
        (record) => update("outputs", { status: "ready", value: record?.outputs ?? [] }),
        () => update("outputs", { status: "error" }),
      );
    }
    if (typeof agentService?.listSessionSubagents === "function") {
      void Promise.resolve().then(() => agentService.listSessionSubagents({
        workspacePath: scope.workspacePath,
        ...(scope.workspaceIdentity ? { workspaceIdentity: scope.workspaceIdentity } : {}),
        ...(scope.remoteSessionId ? { remoteSessionId: scope.remoteSessionId } : {}),
        sessionId: scope.sessionId!,
        endedLimit: 20,
      })).then(
        (workers) => update("workers", { status: "ready", value: workers }),
        () => update("workers", { status: "error" }),
      );
    }
    return () => { current = false; };
  }, [agentService, enabled, outputService, refreshKey, scopeKey, scope.remoteSessionId, scope.sessionId, scope.workspaceIdentity, scope.workspacePath]);

  if (!enabled || !scope.sessionId) return { outputs: { status: "unavailable" }, workers: { status: "unavailable" } };
  if (result?.key !== scopeKey || result.outputService !== outputService || result.agentService !== agentService) {
    return { outputs: { status: outputService ? "loading" : "unavailable" }, workers: { status: agentService ? "loading" : "unavailable" } };
  }
  return result.data;
}
