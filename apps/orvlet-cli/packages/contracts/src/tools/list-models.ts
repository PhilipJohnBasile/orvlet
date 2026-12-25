// ============================================================
// ListModels Tool - List the hosted models
// ============================================================
//
// Read-only, no side effects, one purpose: the main agent invokes it once per workflow run to choose the Agent Model
// (`subagent_model` of `CreateWorkflow` / `AmendWorkflow`). It is not a selection switch—this tool cannot change it.
// Session is its own model, the main agent stays on the user’s chosen one.
//
// The analyzer has **two complementary paths**: first, by the user's name; the tool returns candidates when the name cannot be resolved.
// This tool is an entry point ("What models are available?"). The two read paths refer to the same directory.
// ({@link import("../interfaces/model-catalog.port.js").ModelCatalogPort}).

import { z } from "zod";
import { lazyToolJsonSchema } from "./json-schema.js";

export const LIST_MODELS_TOOL_NAME = "ListModels";

export const ListModelsInputSchema = z
  .object({})
  // and ListSavedWorkflows share the same limitation: no entries, filters, subpages, or obscure queries are provided—the catalogue is
  // A table of dozens of lines, more than one scroll button, and more than one place that makes the model think "no full list".
  .strict();

export type ListModelsInput = z.infer<typeof ListModelsInputSchema>;

export const ListModelsInputJsonSchema = lazyToolJsonSchema(ListModelsInputSchema);

/** One line in the catalogue. `id` can be filled into `subagent_model` **verbatim** as the standard form. */
export const ListModelsEntrySchema = z
  .object({
    /** The standard form is `providerId/modelId` (not a file; build the file path yourself using `$level`). */
    id: z.string(),
    providerId: z.string(),
    modelId: z.string(),
    /** Human-readable provider; it is absent if not provided by the registry. */
    providerLabel: z.string().optional(),
    /** Valid `$level` models without archives have empty numbers—read the side to know that using `$` is wrong. */
    reasoningLevels: z.array(z.string()),
    /** not accepted `$level` The file will be used;`reasoningLevels` The absence of time. */
    defaultReasoningLevel: z.string().optional(),
    contextWindow: z.number().optional(),
    /** There is no option reason; there is no option (not a empty string). */
    disabledReason: z.string().optional(),
  })
  .strict();

export type ListModelsEntry = z.infer<typeof ListModelsEntrySchema>;

export const ListModelsOutputSchema = z
  .object({
    /**
     * Models used for the session at this time (standard form).**Coordinates, not recommendations**: The agent is missing `subagent_model` Running time
     * That is it, so"Create a sub-agent to this"There is nothing to do.The directory is not in the absence.
     */
    current: z.string().optional(),
    models: z.array(ListModelsEntrySchema),
  })
  .strict();

export type ListModelsOutput = z.infer<typeof ListModelsOutputSchema>;

export const ListModelsOutputJsonSchema = lazyToolJsonSchema(ListModelsOutputSchema);
