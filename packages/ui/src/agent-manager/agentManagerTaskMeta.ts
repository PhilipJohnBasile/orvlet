// The task as the sidebar's task mutations expect it (specs/agent-manager.md): the cached row when
// the task list cache has it, otherwise a minimal row from the entry. Only the scope fields
// (taskId, workspacePath, workspaceIdentity) are used to address the task's own workspace.
import type { OrvletTaskMeta, TraceId } from "@orvlet/shared";
import { isLiveAgentManagerStatus, type AgentManagerEntry } from "@/agent-manager/agentManagerModel.js";
import { buildTaskEntityKey } from "@/lib/taskQueryCache.js";
import { useTaskQueryCacheStore } from "@/store/taskQueryCacheStore.js";

export function agentManagerFallbackTaskMeta(entry: AgentManagerEntry): OrvletTaskMeta {
  return {
    taskId: entry.taskId,
    traceId: `session-${entry.taskId}` as TraceId,
    title: entry.title,
    workspacePath: entry.workspacePath,
    ...(entry.workspaceIdentity ? { workspaceIdentity: entry.workspaceIdentity } : {}),
    createdAt: entry.lastActivityAt,
    updatedAt: entry.lastActivityAt,
    mode: "build",
    ...(entry.automationId ? { cronAutomationId: entry.automationId } : {}),
    ...(entry.completedAt ? { completedAt: entry.completedAt } : {}),
  };
}

export function agentManagerTaskMeta(entry: AgentManagerEntry): OrvletTaskMeta {
  const cached = useTaskQueryCacheStore.getState().taskMetaByEntityKey[buildTaskEntityKey(entry)];
  const base = cached ?? agentManagerFallbackTaskMeta(entry);
  return isLiveAgentManagerStatus(entry.status) ? { ...base, status: "running" } : base;
}
