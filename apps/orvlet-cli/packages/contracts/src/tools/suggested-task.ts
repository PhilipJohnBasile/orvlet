import { z } from "zod";
import { lazyToolJsonSchema } from "./json-schema.js";

// SuggestTask / DismissSuggestedTask (specs/suggested-tasks.md): the agent proposes a separate
// follow-up task. The owning Host stores the suggestion with this task and the desktop shows it as
// a chip. Nothing starts unless the user presses Start task.

export const SUGGEST_TASK_TOOL_NAME = "SuggestTask";
export const DISMISS_SUGGESTED_TASK_TOOL_NAME = "DismissSuggestedTask";
export const SUGGESTED_TASK_TITLE_MAX_CHARS = 80;
export const SUGGESTED_TASK_PROMPT_MAX_CHARS = 8_000;
export const SUGGESTED_TASK_REASON_MAX_CHARS = 300;
/** Suggestions one task may hold that are still open (neither started nor dismissed). */
export const SUGGESTED_TASK_OPEN_LIMIT = 5;

export const SuggestTaskInputSchema = z
  .object({
    title: z
      .string()
      .trim()
      .min(1)
      .max(SUGGESTED_TASK_TITLE_MAX_CHARS)
      .describe('Imperative title, e.g. "Remove the unused cache flag".'),
    prompt: z
      .string()
      .trim()
      .min(1)
      .max(SUGGESTED_TASK_PROMPT_MAX_CHARS)
      .describe(
        "The complete first message of the new task. It must stand alone: include file paths and context, because the new task cannot see this conversation.",
      ),
    reason: z
      .string()
      .trim()
      .min(1)
      .max(SUGGESTED_TASK_REASON_MAX_CHARS)
      .describe("One or two sentences for the user: what you noticed and why it is worth a separate task."),
  })
  .strict();

export type SuggestTaskInput = z.infer<typeof SuggestTaskInputSchema>;

export const SuggestTaskInputJsonSchema = lazyToolJsonSchema(SuggestTaskInputSchema);

export const SuggestTaskOutputSchema = z
  .object({
    status: z.enum(["suggested", "unavailable", "failed"]),
    suggestionId: z.string().optional(),
    title: z.string(),
    error: z.string().optional(),
  })
  .strict();

export type SuggestTaskOutput = z.infer<typeof SuggestTaskOutputSchema>;

export const SuggestTaskOutputJsonSchema = lazyToolJsonSchema(SuggestTaskOutputSchema);

export const DismissSuggestedTaskInputSchema = z
  .object({
    suggestionId: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .describe("The suggestionId SuggestTask returned."),
    reason: z
      .string()
      .trim()
      .max(SUGGESTED_TASK_REASON_MAX_CHARS)
      .optional()
      .describe("Optional short reason, e.g. that the issue was fixed in this task."),
  })
  .strict();

export type DismissSuggestedTaskInput = z.infer<typeof DismissSuggestedTaskInputSchema>;

export const DismissSuggestedTaskInputJsonSchema = lazyToolJsonSchema(DismissSuggestedTaskInputSchema);

export const DismissSuggestedTaskOutputSchema = z
  .object({
    status: z.enum(["dismissed", "already_closed", "not_found", "unavailable", "failed"]),
    suggestionId: z.string(),
    error: z.string().optional(),
  })
  .strict();

export type DismissSuggestedTaskOutput = z.infer<typeof DismissSuggestedTaskOutputSchema>;

export const DismissSuggestedTaskOutputJsonSchema = lazyToolJsonSchema(
  DismissSuggestedTaskOutputSchema,
);
