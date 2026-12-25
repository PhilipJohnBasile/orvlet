import { z } from "zod";
import { toToolJsonSchema } from "./json-schema.js";

// WritePlanSummary (specs/plan-pr-summary.md): when the whole plan is done the agent records a summary in the
// form "## Summary / ## Changes / ## Testing"; Create pull request uses it as the description.

export { PLAN_SUMMARY_MAX_CHARS, PLAN_SUMMARY_TOOL_NAME } from "@orvlet/shared/plan-summary";

export const WritePlanSummaryInputSchema = z
  .object({ summary: z.string().min(1).max(20_000).describe('Markdown with exactly the headings "## Summary", "## Changes" and "## Testing", in that order. Testing lists the verification of each plan step as a list item.') })
  .strict();
export type WritePlanSummaryInput = z.infer<typeof WritePlanSummaryInputSchema>;
export const WritePlanSummaryInputJsonSchema = toToolJsonSchema(WritePlanSummaryInputSchema);

export const WritePlanSummaryOutputSchema = z
  .object({
    status: z.enum(["success", "failed"]),
    error: z.string().optional(),
    steps: z.number().int().nonnegative().optional(),
    testingItems: z.number().int().nonnegative().optional(),
    title: z.string().optional(),
  })
  .strict();
export type WritePlanSummaryOutput = z.infer<typeof WritePlanSummaryOutputSchema>;
export const WritePlanSummaryOutputJsonSchema = toToolJsonSchema(WritePlanSummaryOutputSchema);
