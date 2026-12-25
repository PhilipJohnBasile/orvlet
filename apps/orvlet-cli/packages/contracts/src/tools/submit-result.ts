// ============================================================
// submit_result Tool - actor terminal structured-result submission
// ============================================================
// The workflow actor (the child AgentRuntime) submits the structured result for this request. The declared input is generic
// arbitrary JSON (the single `result` string) — each request's specific schema is not in the tool declaration, but in the request
// The instruction trailer stays frozen per actor. The tool cache remains unchanged.

import { z } from "zod";
import { TOOL_JSON_SCHEMA_VERSION, lazyToolJsonSchema } from "./json-schema.js";

export const SUBMIT_RESULT_TOOL_NAME = "submit_result";

export const SubmitResultInputSchema = z
  .object({
    // Intentionally generic: no restriction on the result's form. The specific per-ask schema is in the ask's instruction trailer, provided by
    // the engine's WorkflowSubmitPort; this tool declaration can be passed through the ask cold path prompt and cache.
    result: z
      .unknown()
      .optional()
      .describe(
        "The structured result for this ask, matching the JSON schema given in the ask instructions.",
      ),
  })
  .strict();

export type SubmitResultInput = z.infer<typeof SubmitResultInputSchema>;

export const SubmitResultInputJsonSchema = lazyToolJsonSchema(SubmitResultInputSchema);

/**
 * mono The child agent typed the tool declaration: `result`'s child schema should be the actor's only ask result schema. At runtime the zod check is the
 * generic `SubmitResultInputSchema` — per-ask forms are validated by the engine's WorkflowSubmitPort, and the tool declaration only
 * lets the provider see (and optionally constrain when supported) it. External objects are similar to the generic declaration: a single `result` must be filled, extra keys are prohibited.
 */
export function typedSubmitResultInputSchema(
  resultSchema: Record<string, unknown>,
): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      result: {
        description: "The structured result for this ask.",
        ...resultSchema,
      },
    },
    required: ["result"],
    additionalProperties: false,
    $schema: TOOL_JSON_SCHEMA_VERSION,
  };
}

export const SubmitResultOutputSchema = z
  .object({
    status: z.literal("accepted"),
  })
  .strict();

export type SubmitResultOutput = z.infer<typeof SubmitResultOutputSchema>;

export const SubmitResultOutputJsonSchema = lazyToolJsonSchema(SubmitResultOutputSchema);
