// ============================================================
// ResolveWorkflowQuestion Tool - The main agent answers the actor's blocking question
// ============================================================
// See the port `DynamicWorkflowRunPort.resolveQuestion`
// (interfaces/dynamic-workflow-run.port.ts).
//
// Receives only qid, not `(run_id, question_id)`: qid is unique (one run only); even with multiple runs, it can be given to the model in time.
// Matching on your own is a breeding ground for mistakes. Failures go to ToolHandlerFailure (core side), so this output only represents a success case.

import { z } from "zod";
import { lazyToolJsonSchema } from "./json-schema.js";

export const RESOLVE_WORKFLOW_QUESTION_TOOL_NAME = "ResolveWorkflowQuestion";

export const ResolveWorkflowQuestionInputSchema = z
  .object({
    // The snake_case form of run_id in GetWorkflowRun / ResumeWorkflowRun: in the model's eyes, this is
    // the same family's opaque identification key.
    question_id: z
      .string()
      .min(1)
      .describe(
        "The question ID from the escalation notification, or from GetWorkflowRun's pending questions (looks like `dwfq-...`)",
      ),
    answer: z
      .string()
      .min(1)
      .describe("The answer text, delivered verbatim to the subagent that asked"),
  })
  .strict();

export type ResolveWorkflowQuestionInput = z.infer<typeof ResolveWorkflowQuestionInputSchema>;

export const ResolveWorkflowQuestionInputJsonSchema = lazyToolJsonSchema(
  ResolveWorkflowQuestionInputSchema,
);

export const ResolveWorkflowQuestionOutputSchema = z
  .object({
    ok: z.literal(true),
    qid: z.string().min(1),
    /** Confirmation document to the model (disclosure is not a contract field; only schema is guaranteed). */
    response: z.string(),
  })
  .strict();

export type ResolveWorkflowQuestionOutput = z.infer<typeof ResolveWorkflowQuestionOutputSchema>;

export const ResolveWorkflowQuestionOutputJsonSchema = lazyToolJsonSchema(
  ResolveWorkflowQuestionOutputSchema,
);
