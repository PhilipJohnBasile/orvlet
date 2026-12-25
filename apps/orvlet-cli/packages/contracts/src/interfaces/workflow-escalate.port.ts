// ============================================================
// Workflow Escalate Port - actor upgrades to the main agent to block the issue
// ============================================================
// and {@link WorkflowSubmitPort} are complete and deliberately separated:
// submit's conclusion is **the result of this request** (decided by the engine); escalate's conclusion is **one question** (answered by the main agent,
// The two ends have different life cycles and failure modes; merging them into a single port only makes the two timing orders uninterpretable.

import type { TraceContext } from "../tracing/tracer.js";
import type { ToolCallId } from "./shared.js";

export interface EscalateQuestionRequest {
  /** Tool call id of the `escalate` call initiated by the actor in the subsession. */
  toolCallId: ToolCallId | string;
  /** The blocking point itself: a focused question that can be answered in one word. */
  question: string;
  /** Optional add-on to the following (actor: what it is, what it wants, and what it can do). */
  context?: string;
  trace: TraceContext;
}

/**
 * The end of an escalation. **Both are normal results**, not errors: an exhausted budget is the
 * normal result of escalation itself, rather than an error (an error would make the model treat it as a failed retry and repeatedly hit the same wall).
 *
 * It is not text; the core tool processor decides how to render it as
 * tool_result (house rule: use an error code rather than error text for process decisions).
 */
export type WorkflowEscalateOutcome =
  | {
      kind: "answered";
      /** The answer text provided by the main agent via `ResolveWorkflowQuestion` is the tool result. */
      answer: string;
      /** Unique id for this question (for logs and humans; the model does not need to read it). */
      qid: string;
    }
  | {
      kind: "refused";
      /**
       * `budget_exhausted`: This ask has used up its escalation count (the per-ask limit and the nudge family budget).
       * `no_active_ask`: This session has no active ask right now, so there is nowhere to stop the problem (should not happen, but must never hang).
       */
      reason: "budget_exhausted" | "no_active_ask";
      /** A model-facing document that states the current situation and the next step. */
      message: string;
    };

export interface WorkflowEscalatePort {
  /**
   * Escalate a blocking problem and **block**, waiting for the manager to answer.
   *
   * Same discipline as {@link WorkflowSubmitPort.respond}: `resolve` may take a long time (by design it cannot
   * time out — "deciding a timeout on its own" would just reintroduce the behavior this feature removes, eliminating the model's attempts to game it).
   * The driver's `cancelAsk` rejects the pending escalations together, so the run cancellation
   * behavior is exactly the same as today.
   *
   * Router identity (run/actor/session/instance) is bound by the port closure; the model cannot override it.
   */
  escalate(request: EscalateQuestionRequest): Promise<WorkflowEscalateOutcome>;
}
