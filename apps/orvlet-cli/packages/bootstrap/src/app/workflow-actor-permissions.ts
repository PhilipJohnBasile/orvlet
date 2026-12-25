// Permission mode of workflow actors (specs/dynamic-workflows.md, "Permission mode").
//
// Confirming a workflow approves running its script, not everything its actors do. An actor
// follows the parent task's current mode; it gets Full access only when the parent is in Full
// access and the user explicitly allowed it for this run in the confirmation.

import type { CollaborationMode } from "@orvlet/contracts";

export interface WorkflowActorExecutionState {
  mode: CollaborationMode;
  planEnabled: boolean;
}

/** Pure: the mode an actor's tool calls are checked with, given the parent's live state. */
export function resolveWorkflowActorExecutionState(
  parent: { mode: CollaborationMode; planEnabled: boolean },
  actorsFullAccess: boolean,
): WorkflowActorExecutionState {
  if (parent.planEnabled || parent.mode === "plan") {
    return { mode: parent.mode === "yolo" || parent.mode === "plan" ? "build" : parent.mode, planEnabled: true };
  }
  if (parent.mode === "yolo") {
    return { mode: actorsFullAccess ? "yolo" : "build", planEnabled: false };
  }
  return { mode: parent.mode, planEnabled: false };
}

/** Reads the parent runtime on every call, so a mode change in the parent reaches running actors. */
export function inheritWorkflowActorExecutionState(
  parent: { getMode(): CollaborationMode; getPlanEnabled(): boolean },
  actorsFullAccess: boolean,
): () => WorkflowActorExecutionState {
  return () =>
    resolveWorkflowActorExecutionState(
      { mode: parent.getMode(), planEnabled: parent.getPlanEnabled() },
      actorsFullAccess,
    );
}
