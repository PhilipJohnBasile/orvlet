import type { ConversationRow, WorkflowLaunchMeta } from "@orvlet/shared/orvlet-protocol-v4";

/**
 * Directly launched runs: action area, description, and actual provenance.
 * Only the workflow center starts a run; it is attached to the start wheel turnHeader / userInput.
 * The same `workflowLaunch` data (same toolCallId); runs started by the tool route are not found in the window, return
 * undefined. The side panel does not have this section. turnHeader is the source of truth; `startedAt` is the start time, returning to the user
 * the same visible line (cold recovery); hydration also writes userInput and the same visible line.
 */
interface WorkflowLaunchProvenance {
  meta: WorkflowLaunchMeta;
  startedAt?: number;
}

export function resolveWorkflowLaunchProvenance(
  rows: readonly ConversationRow[] | undefined,
  toolCallId: string,
): WorkflowLaunchProvenance | undefined {
  let fallback: WorkflowLaunchProvenance | undefined;
  for (const row of rows ?? []) {
    if (row.kind === "turnHeader" && row.workflowLaunch?.toolCallId === toolCallId) {
      return { meta: row.workflowLaunch, startedAt: row.startedAt };
    }
    if (
      fallback === undefined &&
      row.kind === "userInput" &&
      row.workflowLaunch?.toolCallId === toolCallId
    ) {
      fallback = { meta: row.workflowLaunch, startedAt: row.createdAt };
    }
  }
  return fallback;
}
