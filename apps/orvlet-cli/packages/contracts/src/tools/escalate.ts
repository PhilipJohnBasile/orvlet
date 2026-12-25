// ============================================================
// escalate Tool - Escalate a blocking problem to the main agent
// ============================================================
// and `submit_result` is injected entirely into the actor session
// (The port is registered as `tools:"none"`, remaining a core-level supplement below), but the two calculations are different things:
// submit settles **this request's result**; escalate settles **one question**.
//
// The output shape is a flat object with a differing status, not a flat object union: both are a normal tool result (not an error),
// The model reads only one piece of text; the difference lies only in the `status` projected into service logs and results.

import { z } from "zod";
import { lazyToolJsonSchema } from "./json-schema.js";

export const ESCALATE_TOOL_NAME = "escalate";

export const EscalateInputSchema = z
  .object({
    question: z
      .string()
      .min(1)
      .describe(
        "The single focused question that unblocks you. One question per call, answerable in a sentence.",
      ),
    context: z
      .string()
      .optional()
      .describe(
        "What you already tried and where exactly you are stuck — the evidence the answerer needs.",
      ),
  })
  .strict();

export type EscalateInput = z.infer<typeof EscalateInputSchema>;

export const EscalateInputJsonSchema = lazyToolJsonSchema(EscalateInputSchema);

/**
 * The outcome of an escalation.
 *
 * - `answered`: `message` is the answer originally given by the master's agent; `qid` is the id of that single question.
 * - `refused`: `message` is the current explanation and the next-step instruction (budget exhausted / not allowed to ask), `reason` is
 *   the key point. **This is not an error** — an "budget exhausted" error tool_result lets the model retry
 *   the failure, repeatedly colliding with the same wall, which is exactly the behavior this feature is meant to prevent.
 */
export const EscalateOutputSchema = z
  .object({
    status: z.enum(["answered", "refused"]),
    message: z.string(),
    /** `answered` Just present. */
    qid: z.string().optional(),
    /** `refused` Just present. */
    reason: z.enum(["budget_exhausted", "no_active_ask"]).optional(),
  })
  .strict();

export type EscalateOutput = z.infer<typeof EscalateOutputSchema>;

export const EscalateOutputJsonSchema = lazyToolJsonSchema(EscalateOutputSchema);
