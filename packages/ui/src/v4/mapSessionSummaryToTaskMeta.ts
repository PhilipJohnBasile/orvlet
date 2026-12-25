// sessions-index SessionSummary → sidebar session detail OrvletTaskMeta mapping.
// These objects do not independently determine whether the list row exists; that follows the tasks-index.sqlite persistence behavior via left join.
// Note: summary.sessionEnded means "successfully completed" (completedSuccess is true), not that it was removed;
// session.removed only removes it from the session detail; permanent removal is still determined by the tasks-index row/tombstone.
import type { TraceId, OrvletProvider, OrvletTaskMeta } from "@orvlet/shared";
import type { SessionSummary } from "@orvlet/shared/orvlet-protocol-v4";
import {
  attachTaskListRowActivity,
  type TaskListMetaWithActivity,
} from "@/v4/taskListRowActivity.js";

/** phase → sidebar persistence status (running/completed/error); draft has no result state. */
function phaseToStatus(phase: SessionSummary["phase"]): OrvletTaskMeta["status"] {
  switch (phase) {
    case "running":
    case "prewarming":
      return "running";
    case "completedSuccess":
    case "completedInterrupted":
      return "completed";
    case "error":
      return "error";
    default:
      return undefined; // draft
  }
}

interface MapSessionSummaryOptions {
  workspacePath: string;
  workspaceIdentity?: string;
  /** Prefer existing local meta (keep manual title/provider and similar old values, avoid overwriting from the list). */
  previous?: OrvletTaskMeta;
}

/**
 * SessionSummary → session detail OrvletTaskMeta. For fields not carried by sessions-index
 * (traceId/mode/provider), fall back to previous reliable values where sensible; true permanent fields come from the task join.
 */
export function mapSessionSummaryToTaskMeta(
  summary: SessionSummary,
  options: MapSessionSummaryOptions,
): TaskListMetaWithActivity {
  const previous = options.previous;
  const status = phaseToStatus(summary.phase);
  const summaryTitleIsCustom = summary.titleSource === "custom";
  // the previous task-index already has a manually supplied title with titleOverridden=true,
  // A cold-start summary from sessions-index may still have a first_input/generated title: only v4 sessions
  // once the store clears the custom flag, summary.title becomes the new manual title authority.
  const title =
    previous?.titleOverridden === true && !summaryTitleIsCustom
      ? previous.title
      : summary.title || previous?.title || "";
  const titleOverridden =
    summaryTitleIsCustom || previous?.titleOverridden === true ? true : undefined;
  return attachTaskListRowActivity(
    {
      taskId: summary.sessionId,
      traceId: (previous?.traceId ?? `session-${summary.sessionId}`) as TraceId,
      title,
      ...(titleOverridden ? { titleOverridden } : {}),
      workspacePath: options.workspacePath,
      ...(options.workspaceIdentity ? { workspaceIdentity: options.workspaceIdentity } : {}),
      createdAt: summary.createdAt || previous?.createdAt || 0,
      updatedAt: summary.lastActivityAt || previous?.updatedAt || 0,
      mode: previous?.mode ?? "build",
      ...(previous?.model ? { model: previous.model } : {}),
      ...(summary.parentSessionId ? { forkedFromTaskId: summary.parentSessionId } : {}),
      ...(previous?.provider ? { provider: previous.provider as OrvletProvider } : {}),
      ...(status ? { status } : {}),
      ...(summary.pendingInteraction
        ? {
            pendingInteraction: {
              interactionId: summary.pendingInteraction.interactionId,
              kind: summary.pendingInteraction.kind,
              ...(summary.pendingInteraction.toolName
                ? { toolName: summary.pendingInteraction.toolName }
                : {}),
              ...(summary.pendingInteraction.autoResolution
                ? { autoResolution: summary.pendingInteraction.autoResolution }
                : {}),
            },
          }
        : {}),
      ...(previous?.unreadAt ? { unreadAt: previous.unreadAt } : {}),
      ...(summary.providerBrand ? { providerBrand: summary.providerBrand } : previous?.providerBrand ? { providerBrand: previous.providerBrand } : {}),
      ...(summary.startupPhase ? { startupPhase: summary.startupPhase } : previous?.startupPhase ? { startupPhase: previous.startupPhase } : {}),
      ...(summary.parkedOnSubagents !== undefined ? { parkedOnSubagents: summary.parkedOnSubagents } : previous?.parkedOnSubagents !== undefined ? { parkedOnSubagents: previous.parkedOnSubagents } : {}),
      ...(summary.activeSubagentCount !== undefined ? { activeSubagentCount: summary.activeSubagentCount } : previous?.activeSubagentCount !== undefined ? { activeSubagentCount: previous.activeSubagentCount } : {}),
    },
    {
      phase: summary.phase,
      lastActivityAt: summary.lastActivityAt,
      hasBackgroundWork: summary.hasBackgroundWork,
      ...(summary.pendingInteractionSummary
        ? { pendingInteractions: summary.pendingInteractionSummary }
        : {}),
      ...(summary.workflowActivity ? { workflowActivity: summary.workflowActivity } : {}),
      ...(summary.providerBrand ? { providerBrand: summary.providerBrand } : {}),
      ...(summary.startupPhase ? { startupPhase: summary.startupPhase } : {}),
      ...(summary.parkedOnSubagents !== undefined ? { parkedOnSubagents: summary.parkedOnSubagents } : {}),
      ...(summary.activeSubagentCount !== undefined ? { activeSubagentCount: summary.activeSubagentCount } : {}),
    },
  );
}
