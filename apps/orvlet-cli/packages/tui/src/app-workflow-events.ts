// Mirror bridge from Session Events → workflowRuns (for the dwf case in app-events.ts, just change this function).
//
// It is a module for two reasons: the contracts types are consumed here, letting app-workflow-mirror.ts
// Keep the "depend only on @orvlet/shared" discipline (same behavior as the sharing reducer); do not create a reverse dependency on contracts;
// Split out of JAN app-events.ts to stay within max-lines.
import type { DynamicWorkflowRunProgressPayload } from "@orvlet/contracts";
import type { WorkflowRunProgressEnvelope } from "@orvlet/shared/orvlet-protocol-v4";
import { applyWorkflowProgressToMirror, type TuiWorkflowMirror } from "./app-workflow-mirror.js";

export type WorkflowMirrorSetter = (
  updater: (current: TuiWorkflowMirror) => TuiWorkflowMirror,
) => void;

/**
 * Feed a `dynamic_workflow_run_progress` event into the mirror.
 *
 * The project side bootstraps `onDynamicWorkflowRunProgress` — both sides **share the same** reducer,
 * so TUI cannot compute a different state from the desktop for the same event sequence.
 */
export function applyWorkflowProgressEvent(
  payload: unknown,
  setWorkflowMirror?: WorkflowMirrorSetter,
): void {
  if (!setWorkflowMirror) return;
  // First convert the boundary payload from the contract, then hand it to the shared structured input: the value of this line is "the shape on both sides does not move".
  // The same state during compilation (and at v4 project bootstrap).
  const envelope: WorkflowRunProgressEnvelope = payload as DynamicWorkflowRunProgressPayload;
  // When applyWorkflowProgressToMirror returns no change with the same reference, React skips re-rendering directly:
  // The shared reducer's "null = semantics unchanged" means "no update" on the UI side.
  setWorkflowMirror((current) => applyWorkflowProgressToMirror(current, envelope));
}
