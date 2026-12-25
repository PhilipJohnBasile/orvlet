import { z } from "zod";
import { RUN_OUTPUT_TOOL_NAME } from "@orvlet/shared/run-output";
import type { JsonSchema } from "../model/protocol-identity.js";
import { TOOL_JSON_SCHEMA_VERSION } from "./json-schema.js";

/**
 * Tool name used by an agent to submit a turn's validated structured JSON output
 * when the turn carries a caller-supplied `outputSchema` (specs/typed-turn-outputs.md).
 */
export const SUBMIT_OUTPUT_TOOL_NAME = RUN_OUTPUT_TOOL_NAME;

export const SubmitOutputInputSchema = z
  .object({
    json: z
      .string()
      .describe(
        "JSON string matching the turn's requested JSON Schema (at most 200 KB UTF-8).",
      ),
  })
  .strict();

export type SubmitOutputInput = z.infer<typeof SubmitOutputInputSchema>;

export const SubmitOutputInputJsonSchema: JsonSchema = {
  $schema: TOOL_JSON_SCHEMA_VERSION,
  type: "object",
  properties: {
    json: {
      type: "string",
      description:
        "JSON string matching the turn's requested JSON Schema (at most 200 KB UTF-8).",
    },
  },
  required: ["json"],
  additionalProperties: false,
};

export const SubmitOutputOutputSchema = z.object({
  status: z.literal("accepted"),
  runId: z.string(),
});

export type SubmitOutputOutput = z.infer<typeof SubmitOutputOutputSchema>;

export const SubmitOutputOutputJsonSchema: JsonSchema = {
  $schema: TOOL_JSON_SCHEMA_VERSION,
  type: "object",
  properties: {
    status: {
      type: "string",
      enum: ["accepted"],
      description: "Whether the submitted JSON payload passed strict schema validation.",
    },
    runId: {
      type: "string",
      description: "Identifier of the turn run record that stored the structured output.",
    },
  },
  required: ["status", "runId"],
};

export type TurnOutputSubmitResult =
  | { readonly accepted: true; readonly runId: string; readonly value: unknown }
  | { readonly accepted: false; readonly reason: string };

/**
 * Runtime-owned port injected into tool execution context so `submit_output`
 * validates against the active turn's `outputSchema` and records the result on the run.
 */
export interface TurnOutputSubmitPort {
  submit(json: string, turnId?: string): Promise<TurnOutputSubmitResult> | TurnOutputSubmitResult;
}
