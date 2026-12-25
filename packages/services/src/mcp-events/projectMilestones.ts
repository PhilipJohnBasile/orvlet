import { createHash } from "node:crypto";
import type { MilestoneName, MilestoneWatchWakeReason } from "@orvlet/shared/mcp-events-publisher";
import type { SessionSummary } from "@orvlet/shared/orvlet-protocol-v4";
import { resolveWorkspaceKey } from "@orvlet/shared/workspace-key";

export type PublishMcpMilestone = (
  workspace: { workspaceIdentity?: string; workspacePath: string; remoteSessionId?: string },
  name: MilestoneName,
  payload: unknown,
) => void;

export function mcpWorkspaceProjectId(workspaceKey: string): string {
  return `project_${createHash("sha256").update(workspaceKey).digest("base64url")}`;
}

type TaskScope = Parameters<PublishMcpMilestone>[0] & { taskId: string };
type TaskTransition =
  | { requestId: string; resolution?: "sent" | "dismissed" | "closed"; at: number }
  | { watchId: string; number: number; reason: MilestoneWatchWakeReason; occurrence: string; at: number };

export type ReportMcpTaskTransition = (task: TaskScope, change: TaskTransition) => Promise<void>;

/** A held question or watch transition need not have a running turn. Consult the existing task index only. */
export function createMcpTaskReporter(
  publish: PublishMcpMilestone | undefined,
  tasks: { getTaskMeta(task: TaskScope): Promise<(TaskScope & { parentTaskId?: string; forkedFromTaskId?: string }) | null> },
): ReportMcpTaskTransition | undefined {
  if (!publish) return undefined;
  return async (task, change) => {
    try {
      if (task.remoteSessionId && !task.workspaceIdentity?.trim()) return;
      const key = resolveWorkspaceKey(task);
      const meta = await tasks.getTaskMeta(task);
      if (!meta || meta.taskId !== task.taskId || resolveWorkspaceKey(meta) !== key) return;
      const common = {
        projectId: mcpWorkspaceProjectId(key), taskId: meta.taskId, occurredAt: new Date(change.at).toISOString(),
        child: Boolean(meta.parentTaskId || meta.forkedFromTaskId),
      };
      if ("requestId" in change) {
        const request = { ...common, id: change.requestId, requestId: change.requestId };
        if (change.resolution) publish(task, "task.guest_request_resolved", { ...request, resolution: change.resolution });
        else publish(task, "task.guest_request", request);
      } else {
        const id = createHash("sha256").update(JSON.stringify([change.watchId, change.reason, change.occurrence])).digest("base64url");
        publish(task, "pr.watch_wake", { ...common, id, watchId: change.watchId, pullRequestNumber: change.number, reason: change.reason });
      }
    } catch {
      // A missing or unavailable index must not interrupt inbox admission or the watch owner.
    }
  };
}

export function projectMcpMilestones(
  publish: PublishMcpMilestone,
  workspace: Parameters<PublishMcpMilestone>[0],
  previous: SessionSummary | undefined,
  next: SessionSummary,
): void {
  // A runtime's logical remote session must have its canonical key before it can publish.
  if (workspace.remoteSessionId && !workspace.workspaceIdentity?.trim()) return;
  const timestamp = new Date(next.lastActivityAt);
  if (!Number.isFinite(timestamp.valueOf())) return;
  const workspaceKey = resolveWorkspaceKey(workspace);
  const common = {
    projectId: next.workspaceId === workspaceKey || next.workspaceId === workspace.workspacePath
      ? mcpWorkspaceProjectId(workspaceKey) : next.workspaceId,
    taskId: next.sessionId,
    occurredAt: timestamp.toISOString(),
    child: Boolean(next.parentSessionId),
  };
  const turn = next.actionTurn;
  if (turn?.settled && previous?.actionTurn?.turnId === turn.turnId && !previous.actionTurn.settled) {
    const outcome = next.phase === "completedSuccess" ? "completed"
      : next.phase === "completedInterrupted" ? "interrupted"
        : next.phase === "error" ? "failed" : undefined;
    if (outcome) publish(workspace, "task.run_settled", { ...common, id: turn.turnId, runId: turn.turnId, outcome });
  }

  const priorInput = previous?.pendingInteraction;
  const input = next.pendingInteraction;
  if (priorInput?.interactionId !== input?.interactionId) {
    if (priorInput && previous?.actionTurn?.turnId) {
      publish(workspace, "task.input_resolved", {
        ...common, id: priorInput.interactionId, requestId: priorInput.interactionId,
        runId: previous.actionTurn.turnId, resolution: "cleared",
      });
    }
    if (input && turn) {
      publish(workspace, "task.needs_input", {
        ...common, id: input.interactionId, requestId: input.interactionId,
        runId: turn.turnId, kind: input.kind === "permission" ? "approval" : "user_input",
      });
    }
  }

  for (const run of next.workflowActivity?.runs ?? []) {
    const prior = previous?.workflowActivity?.runs.find((candidate) => candidate.runId === run.runId);
    if (prior?.status === run.status || run.status === "pending") continue;
    const payload = {
      ...common, id: run.runId, runId: run.runId, workflowRunId: run.runId,
      workflowName: run.name ?? prior?.name,
    };
    if (run.status === "running") {
      publish(workspace, run.resumedFrom ? "workflow.run_resumed" : "workflow.run_started", payload);
    } else if (prior) {
      const outcome = run.status === "completed" ? "completed" : run.status === "errored" ? "failed"
        : run.stopReason === "user" ? "cancelled" : "interrupted";
      if (run.status === "stopped" && run.resumable && run.stopReason !== "superseded") {
        publish(workspace, "workflow.run_paused", payload);
      } else {
        publish(workspace, "workflow.run_ended", { ...payload, outcome });
      }
    }
  }
}
