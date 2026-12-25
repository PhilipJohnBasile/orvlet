import { z } from "zod";
import { contractInteger } from "../schema-integer.js";
import { lazyToolJsonSchema } from "./json-schema.js";

// AskAdvisor (specs/advisor-model.md): the working model consults the task's advisor model. The
// advisor gets a runtime-built summary of the task, has no tools and returns advice only.

export const ASK_ADVISOR_TOOL_NAME = "AskAdvisor";
export const ASK_ADVISOR_QUERY_SOURCE = "advisor";
export const ASK_ADVISOR_QUESTION_MAX_CHARS = 4_000;
export const ASK_ADVISOR_CONTEXT_MAX_CHARS = 8_000;

export const AskAdvisorInputSchema = z
  .object({
    question: z
      .string()
      .trim()
      .min(1)
      .max(ASK_ADVISOR_QUESTION_MAX_CHARS)
      .describe("The question for the advisor: what you are unsure about and what you want advice on."),
    context: z
      .string()
      .trim()
      .max(ASK_ADVISOR_CONTEXT_MAX_CHARS)
      .optional()
      .describe(
        "Facts the advisor needs that the task summary may lack: the plan, the options you are weighing, an error message.",
      ),
  })
  .strict();

export type AskAdvisorInput = z.infer<typeof AskAdvisorInputSchema>;

export const AskAdvisorInputJsonSchema = lazyToolJsonSchema(AskAdvisorInputSchema);

export const AskAdvisorOutputSchema = z
  .object({
    status: z.enum(["success", "failed"]),
    advice: z.string().optional(),
    error: z.string().optional(),
    model: z.object({ providerId: z.string(), modelId: z.string() }).strict().optional(),
    usage: z
      .object({
        inputTokens: contractInteger().nonnegative(),
        outputTokens: contractInteger().nonnegative(),
      })
      .strict()
      .optional(),
    costUsd: z.number().nonnegative().optional(),
  })
  .strict();

export type AskAdvisorOutput = z.infer<typeof AskAdvisorOutputSchema>;

export const AskAdvisorOutputJsonSchema = lazyToolJsonSchema(AskAdvisorOutputSchema);

/** What the runtime asks the advisor port to do for one tool call. */
export interface AskAdvisorPortRequest {
  question: string;
  context?: string;
  abortSignal: AbortSignal;
}

/** Runtime seam behind AskAdvisor: builds the summary and calls the advisor model. Never throws for a failed model call. */
export interface AskAdvisorPort {
  consult(request: AskAdvisorPortRequest): Promise<AskAdvisorOutput>;
}
