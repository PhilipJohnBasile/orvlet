// Agent Manager task-list presentation; conversation and approval policy is shared with headless hosts.
import { REMOTE_CONTROL_MAX_TASKS, REMOTE_CONTROL_MAX_TITLE_CHARS, type RemoteTaskSummary } from "@orvlet/shared";
import { PEER_READONLY_THREADS_MAX, type PeerReadOnlyThreadSummary } from "@orvlet/shared/peer-environments";
import { formatAgentManagerToolName, type AgentManagerGroup } from "@/agent-manager/agentManagerModel.js";
export * from "@orvlet/shared/remote-control-policy/remoteControlProjection";
function oneLine(value: string, max: number): string {
  const line = value.replace(/\s+/gu, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}
/** Every task the Agent Manager lists, for the device's task list. */
export function buildRemoteTaskList(
  groups: readonly AgentManagerGroup[],
  untitled: string,
): RemoteTaskSummary[] {
  const tasks: RemoteTaskSummary[] = [];
  for (const group of groups) {
    for (const entry of group.entries) {
      if (tasks.length >= REMOTE_CONTROL_MAX_TASKS) return tasks;
      const step = entry.currentTool
        ? formatAgentManagerToolName(entry.currentTool)
        : (entry.currentStep ?? entry.currentPhase);
      tasks.push({
        taskId: entry.taskId,
        title: oneLine(entry.title || untitled, REMOTE_CONTROL_MAX_TITLE_CHARS),
        project: oneLine(group.label, REMOTE_CONTROL_MAX_TITLE_CHARS),
        remote: group.isRemote,
        status: entry.status,
        since: Math.max(0, Math.round(entry.since)),
        ...(entry.modelLabel ? { model: oneLine(entry.modelLabel, REMOTE_CONTROL_MAX_TITLE_CHARS) } : {}),
        ...(step ? { step: oneLine(step, REMOTE_CONTROL_MAX_TITLE_CHARS) } : {}),
      });
    }
  }
  return tasks;
}

/**
 * Bounded, sanitized read-only thread summaries for linked peer environments (specs/peer-environments.md).
 * Preserves canonical `workspaceIdentity?.trim() || workspacePath` separation without merging remote state.
 */
export function buildPeerReadOnlyThreadList(
  groups: readonly AgentManagerGroup[],
  untitled: string,
): PeerReadOnlyThreadSummary[] {
  const threads: PeerReadOnlyThreadSummary[] = [];
  for (const group of groups) {
    for (const entry of group.entries) {
      if (threads.length >= PEER_READONLY_THREADS_MAX) return threads;
      const identity = (entry.workspaceIdentity?.trim() || entry.workspacePath?.trim() || "").slice(0, 4096);
      if (!identity) continue;
      threads.push({
        threadId: entry.taskId,
        title: oneLine(entry.title || untitled, REMOTE_CONTROL_MAX_TITLE_CHARS),
        workspaceIdentity: identity,
        project: oneLine(group.label, REMOTE_CONTROL_MAX_TITLE_CHARS),
        remote: group.isRemote,
        status: entry.status,
        updatedAt: Math.max(0, Math.round(entry.lastActivityAt || entry.since)),
      });
    }
  }
  return threads;
}
