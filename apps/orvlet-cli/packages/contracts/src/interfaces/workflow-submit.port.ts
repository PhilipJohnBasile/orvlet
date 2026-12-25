// ============================================================
// Workflow Submit Port - actor terminal-result verdict boundary
// ============================================================

import type { TraceContext } from "../tracing/tracer.js";
import type { ToolCallId } from "./shared.js";

/**
 * The scanner produces a single-line violation, designed to be fed directly back as a repair tool_result: one line containing
 * the JSON path and the expectation (`expected`) and the actual value (`got`).
 *
 * The structure is agreed with the synthesis side of dynamic-workflow; the driver is responsible
 * for sending engine violations to this port contract, with no reverse dependency on dynamic-workflow.
 */
export interface SubmitViolation {
  /** The JSON path of the violation, e.g. `$`, `$.foo`, `$.items[0]`. */
  path: string;
  /** A brief description of the expected value. */
  expected: string;
  /** A brief description of the value actually received. */
  got: string;
}

export interface SubmitResultRequest {
  /** Tool call id of the `submit_result` call initiated by the actor in the subsession. */
  toolCallId: ToolCallId | string;
  /** The raw structured result submitted by the model (JSON, without any validation by the port). */
  result: unknown;
  trace: TraceContext;
}

/** The engine accepts this submission: the actor turn must be terminated after the result is returned. */
export interface SubmitAccepted {
  accept: true;
}

/** The engine refuses this submission: Returns the irregular list for the model to re-test in the same session. */
export interface SubmitRejected {
  accept: false;
  violations: readonly SubmitViolation[];
}

export type SubmitVerdict = SubmitAccepted | SubmitRejected;

export interface WorkflowSubmitPort {
  /**
   * submitted actor Structured end result and waiting for the engine decision.
   *
   * and CoordinatorResponsePort Different here **blocked** Until the engine is completed the test: the engine may be out of the belt
   * Running multiple repairs/the budget is determined, so resolve it may take any time. cancellation is not expressed by this port — by suspended
   * to be tool call (abort)to deal with, driver They will bring out ask cancelled to convert turn abort.
   *
   * The identity of the router ( instance/actor/session)by port closure Connected, the model cannot cover.
   */
  respond(request: SubmitResultRequest): Promise<SubmitVerdict>;
}
