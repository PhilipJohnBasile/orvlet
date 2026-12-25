/**
 * Pure decision function specific to review monotonicity.
 *
 * Background: `reviewFlowId/generation` only exist inside the individual Runtime controller. If this rule were
 * product-projected (the event return, prompt-turn observer (live monitor), renderer
 * review store (binding display) each react to it independently and were mechanically split, it could only be kept in fragile sync by the same comment.
 * This module makes the "decision" a pure function; the "applied strategy" (drop/defer/accept a new flow) is still up to each
 * consumer, which must use this function and no longer hand-write the comparison.
 */

/** The review identity triple: only these three fields are compared; the rest of the payload fields do not participate in monotonicity. */
export interface WorkspaceHookReviewIdentity {
  reviewFlowId: string;
  generation: number;
  interactionId: string;
}

/**
 * - no_current: no current authoritative candidate to take over;
 * - same_flow_advance: same flow, higher generation, accepted (supersede);
 * - same_flow_replay: same flow, same generation and same interactionId, idempotent replay, ignore;
 * - same_flow_conflict: same flow, same generation but different interactionId, violates the controller
 *   invariant and is ignored;
 * - same_flow_stale: same flow, lower generation, late event, ignore;
 * - cross_flow: different flow (new Runtime generation), generations across flows are not comparable; left to the caller's own
 *   epoch judgment (projection drop / prompt-turn defer / store accepts the new authority).
 */
export type WorkspaceHookReviewMonotonicityVerdict =
  | "no_current"
  | "same_flow_advance"
  | "same_flow_replay"
  | "same_flow_conflict"
  | "same_flow_stale"
  | "cross_flow";

export function verdictWorkspaceHookReviewRequest(
  current: WorkspaceHookReviewIdentity | undefined,
  candidate: WorkspaceHookReviewIdentity,
): WorkspaceHookReviewMonotonicityVerdict {
  if (!current) return "no_current";
  if (candidate.reviewFlowId !== current.reviewFlowId) return "cross_flow";
  if (candidate.generation > current.generation) return "same_flow_advance";
  if (candidate.generation < current.generation) return "same_flow_stale";
  return candidate.interactionId === current.interactionId
    ? "same_flow_replay"
    : "same_flow_conflict";
}
