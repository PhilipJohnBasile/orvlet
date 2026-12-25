// ============================================================
// Guard for the submit profile operation
// ============================================================
// Separate file: workflow-driver.ts already exceeds max-lines, and this part—the read-only driver's deps / sink / meeting,
// It is not related to the rest of the state machine.
//
// static profile is guidance for what the site map may set; a single typed ask is probably not enough analysis to reach a session that doesn't match it
// accurately—it is not the script's fault, nor should it fail silently:
//   - `mono` but different schema: replace this session's submit_result with the generic schema, and runtime recomputes the tool surface,
//     From now on the session uses the generic (whole) schema. The cost is a cache prefix miss; correctness is not affected.
//   - `untyped`: this runtime has no submit port factory profile at all; no injection, and no tools can be replaced—
//     use DriverError to fail **this ask** and report which site, rather than let it run out and nudge afterward
//     ResultNotSubmitted Failure, concealing the analysis problem as a model problem.

import { submitResultToolEntry } from "@orvlet/core";
import {
  GENERIC_SUBMIT_PROFILE,
  canonicalJson,
  refToString,
  WorkflowError,
  type AskMessage,
  type InstanceRef,
  type WorkflowReportSink,
} from "@orvlet/dynamic-workflow";
import type { AgentRuntimeWorkflowDriverDeps, SessionState } from "./workflow-driver-types.js";

/** Log event name for when static profile and ask do not match. */
const SUBMIT_PROFILE_MISMATCH_EVENT = "dynamic_workflow.submit_profile.mismatch";

/**
 * Return false when the session's submit_result shape is not compatible with this typed ask; this indicates the ask failed and the caller
 * can no longer send a turn. A generic Session with the same schema as a mono session passes as-is.
 */
export function ensureSubmitProfileFits(
  deps: AgentRuntimeWorkflowDriverDeps,
  sink: WorkflowReportSink,
  state: SessionState,
  instance: InstanceRef,
  message: AskMessage,
): boolean {
  const profile = state.submitProfile;
  if (profile.kind === "generic") return true;
  if (profile.kind === "mono" && canonicalJson(profile.schema) === canonicalJson(message.schema)) {
    return true;
  }
  if (profile.kind === "untyped") {
    sink.askFailed(
      instance,
      new WorkflowError(
        "DriverError",
        `Typed ask ${refToString(instance)} reached subagent session ${state.sessionId} whose static ` +
          `submit profile is "untyped" (no submit_result registered): the ask→actor analysis missed this ask.`,
      ),
    );
    return false;
  }
  deps.logger?.warn?.(
    "Dynamic workflow submit profile mismatch: falling back to the generic submit_result",
    {
      event: SUBMIT_PROFILE_MISMATCH_EVENT,
      module: "bootstrap.app",
      instance: refToString(instance),
      runId: deps.runId ?? "run",
      sessionId: state.sessionId,
    },
  );
  // The same registration, the same name: register covered typed Items; silence, because coverage is the intention. cache must fail,
  // otherwise getTools We will continue to take the old typed Declaration to the model.
  state.runtime.getToolRegistry().register(submitResultToolEntry, { silentDuplicateWarning: true });
  state.runtime.invalidateToolCache();
  state.submitProfile = GENERIC_SUBMIT_PROFILE;
  return true;
}
