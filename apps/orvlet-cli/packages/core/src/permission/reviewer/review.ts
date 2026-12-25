// One approval review (specs/approval-reviewer.md): hard limits first, then one model request with
// a time limit, then strict verdict validation. Every failure escalates to the user. The outcome
// only says what the reviewer concluded; resolving a request is the interaction registry's job.

import type {
  ApprovalReviewerActiveMode,
  ApprovalReviewerEscalationCause,
  ApprovalReviewerHardLimitCategory,
  ApprovalReviewerState,
  ApprovalReviewerVerdict,
} from "@orvlet/shared/approval-reviewer";
import {
  classifyApprovalReviewerHardLimit,
  type ApprovalReviewerRequestFacts,
} from "./hard-limits.js";
import { parseApprovalReviewerVerdict } from "./verdict.js";

export class ApprovalReviewContextUnavailable extends Error {
  constructor() { super("No user request or task goal is available for Auto-review."); }
}

export function requireApprovalReviewContext(mode: ApprovalReviewerActiveMode, goal?: string, lastUserMessage?: string): void {
  if (mode === "auto_review" && !goal?.trim() && !lastUserMessage?.trim()) throw new ApprovalReviewContextUnavailable();
}

export type ApprovalReviewOutcome =
  /** Auto mode only: an approve/low verdict outside the hard limits. */
  | { readonly kind: "approve"; readonly verdict: ApprovalReviewerVerdict }
  | { readonly kind: "deny"; readonly verdict: ApprovalReviewerVerdict }
  /** A valid verdict the user decides on. */
  | { readonly kind: "recommend"; readonly verdict: ApprovalReviewerVerdict }
  | {
      readonly kind: "escalate";
      readonly cause: ApprovalReviewerEscalationCause;
      readonly category?: ApprovalReviewerHardLimitCategory;
      readonly verdict?: ApprovalReviewerVerdict;
      /** Diagnostic for the local log; never contains the tool input. */
      readonly detail?: string;
    }
  /** The review was cancelled (user answered, turn cancelled, reviewer paused). Nothing to show. */
  | { readonly kind: "aborted" };

/** Decides what a reply means. Pure: the same facts and reply always give the same outcome. */
export function decideApprovalReview(
  mode: ApprovalReviewerActiveMode,
  facts: ApprovalReviewerRequestFacts,
  reply: string,
): ApprovalReviewOutcome {
  const hardLimit = classifyApprovalReviewerHardLimit(facts);
  if (hardLimit.limited) {
    return { kind: "escalate", cause: "hard_limit", category: hardLimit.category };
  }
  const parsed = parseApprovalReviewerVerdict(reply);
  if (!parsed.ok) return { kind: "escalate", cause: "invalid_response", detail: parsed.error };
  const verdict = parsed.verdict;
  if (verdict.decision === "deny" && verdict.risk === "low") {
    return { kind: "escalate", cause: "disagreement", verdict };
  }
  // A verdict that contradicts itself (approve at medium or high risk) is not an approval.
  if (verdict.decision === "approve" && verdict.risk !== "low") {
    return { kind: "escalate", cause: "disagreement", verdict };
  }
  if (verdict.decision === "approve" && facts.riskLevel === "critical") {
    return { kind: "escalate", cause: "disagreement", verdict };
  }
  if (mode !== "suggest" && verdict.decision === "approve" && verdict.risk === "low") {
    return { kind: "approve", verdict };
  }
  if (mode === "auto_review" && verdict.decision === "deny") {
    return { kind: "deny", verdict };
  }
  return { kind: "recommend", verdict };
}

export interface RunApprovalReviewInput {
  readonly mode: ApprovalReviewerActiveMode;
  readonly facts: ApprovalReviewerRequestFacts;
  readonly timeoutMs: number;
  /** Aborted when the user answers, the turn is cancelled or the reviewer is paused. */
  readonly signal?: AbortSignal;
  /** Runs the reviewer model and returns its text reply. Must honour the signal. */
  readonly generate: (signal: AbortSignal) => Promise<string>;
}

/** Runs one review. Never throws: every failure is an escalation or an abort. */
export async function runApprovalReview(
  input: RunApprovalReviewInput,
): Promise<ApprovalReviewOutcome> {
  const hardLimit = classifyApprovalReviewerHardLimit(input.facts);
  if (hardLimit.limited) {
    // No model is asked for a request the reviewer could never approve.
    return { kind: "escalate", cause: "hard_limit", category: hardLimit.category };
  }
  if (input.signal?.aborted) return { kind: "aborted" };

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(
    () => {
      timedOut = true;
      controller.abort(new Error("Approval review timed out"));
    },
    Math.max(1, input.timeoutMs),
  );
  const onOuterAbort = () => controller.abort(input.signal?.reason);
  input.signal?.addEventListener("abort", onOuterAbort, { once: true });

  try {
    const reply = await Promise.race([
      input.generate(controller.signal),
      new Promise<never>((_resolve, reject) => {
        controller.signal.addEventListener(
          "abort",
          () => reject(controller.signal.reason ?? new Error("aborted")),
          { once: true },
        );
      }),
    ]);
    if (input.signal?.aborted) return { kind: "aborted" };
    if (timedOut) return { kind: "escalate", cause: "timeout" };
    return decideApprovalReview(input.mode, input.facts, reply);
  } catch (error) {
    if (timedOut) return { kind: "escalate", cause: "timeout" };
    if (input.signal?.aborted) return { kind: "aborted" };
    if (error instanceof ApprovalReviewContextUnavailable) return { kind: "escalate", cause: "missing_context" };
    return {
      kind: "escalate",
      cause: "model_error",
      detail: error instanceof Error ? error.message : String(error),
    };
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener("abort", onOuterAbort);
  }
}

/** The state shown on the pending request for an outcome (undefined: publish nothing). */
export function approvalReviewOutcomeState(
  mode: ApprovalReviewerActiveMode,
  outcome: ApprovalReviewOutcome,
): ApprovalReviewerState | undefined {
  switch (outcome.kind) {
    case "approve":
    case "deny":
    case "recommend":
      return { status: "recommendation", mode, verdict: outcome.verdict };
    case "escalate":
      return {
        status: "escalated",
        mode,
        cause: outcome.cause,
        ...(outcome.category ? { category: outcome.category } : {}),
        ...(outcome.verdict ? { verdict: outcome.verdict } : {}),
      };
    case "aborted":
      return undefined;
  }
}
