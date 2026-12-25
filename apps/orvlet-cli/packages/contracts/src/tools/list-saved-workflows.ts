// ============================================================
// ListSavedWorkflows Tool - Lists the dwf definitions saved in this project
// ============================================================
//
// and ListWorkflowRuns are **two different things**: that list is of running runs (history), whereas this list can be used to run
// Definitions (list) - the names are deliberately "Runs" / "SavedWorkflows"; they are easy to mix up, because the most common mistake is to
// "What workflows are available" asks "which workflows have gone through?"

import { z } from "zod";
import { lazyToolJsonSchema } from "./json-schema.js";
import { SavedWorkflowEntrySchema, SavedWorkflowInvalidEntrySchema } from "./saved-workflow.js";

export const LIST_SAVED_WORKFLOWS_TOOL_NAME = "ListSavedWorkflows";

export const ListSavedWorkflowsInputSchema = z
  .object({})
  // and ListWorkflowRuns share the same limitation: intentionally no `cwd` input; the tool keeps scanning the working directory of the current session.
  // The model has no permission to scan the whole project, and this is also what makes `sideEffectScope: "none"` hold.
  .strict();

export type ListSavedWorkflowsInput = z.infer<typeof ListSavedWorkflowsInputSchema>;

export const ListSavedWorkflowsInputJsonSchema = lazyToolJsonSchema(ListSavedWorkflowsInputSchema);

export const ListSavedWorkflowsOutputSchema = z
  .object({
    workflows: z.array(SavedWorkflowEntrySchema),
    /** Does not read documents; absent when idle — an empty array would make every call carry a noise field. */
    invalid: z.array(SavedWorkflowInvalidEntrySchema).optional(),
  })
  .strict();

export type ListSavedWorkflowsOutput = z.infer<typeof ListSavedWorkflowsOutputSchema>;

export const ListSavedWorkflowsOutputJsonSchema = lazyToolJsonSchema(ListSavedWorkflowsOutputSchema);
