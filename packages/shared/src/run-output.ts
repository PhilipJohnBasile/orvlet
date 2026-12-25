import {
  isPlainJsonObject,
  validateSchemaNode,
  validateValueAgainstSchema,
  type OutputValidationError,
} from "./run-output-validator.js";

export type { OutputValidationError };

/** Maximum UTF-8 byte length of a serialized caller-supplied output JSON Schema (32 KB). */
export const RUN_OUTPUT_MAX_SCHEMA_BYTES = 32 * 1024;

/** Maximum UTF-8 byte length of a JSON payload submitted via `submit_output` (200 KB). */
export const RUN_OUTPUT_MAX_PAYLOAD_BYTES = 200 * 1024;

/** Built-in tool name used by agents to submit a turn's structured JSON output. */
export const RUN_OUTPUT_TOOL_NAME = "submit_output";

export type JsonSchemaObject = Record<string, unknown>;

export type OutputCheckResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly problem: string; readonly errors: readonly OutputValidationError[] };

const UTF8_ENCODER = new TextEncoder();

const CONTROL_COMMAND_PREFIXES = [
  "/compact",
  "/rewind",
  "/reload",
  "/reset-cache",
  "/cd",
  "/decide",
  "/classify",
  "/logout",
  "/goal",
] as const;

export function utf8ByteLength(text: string): number {
  return UTF8_ENCODER.encode(text).byteLength;
}

/**
 * Validates that a caller-supplied value is a usable JSON Schema (Draft 7 / 2020-12) object
 * within the 32 KB serialized UTF-8 cap. Returns `null` when valid, or an actionable error message.
 */
export function outputSchemaProblem(schema: unknown): string | null {
  if (!isPlainJsonObject(schema)) {
    return "outputSchema must be a JSON object (a JSON Schema).";
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(schema);
  } catch (error) {
    return `outputSchema could not be serialized as JSON: ${error instanceof Error ? error.message : String(error)}`;
  }
  if (typeof serialized !== "string") {
    return "outputSchema must be a serializable JSON object.";
  }
  const bytes = utf8ByteLength(serialized);
  if (bytes > RUN_OUTPUT_MAX_SCHEMA_BYTES) {
    return `outputSchema is ${bytes.toLocaleString("en-US")} bytes, which exceeds the ${RUN_OUTPUT_MAX_SCHEMA_BYTES.toLocaleString("en-US")}-byte (32 KB) limit.`;
  }
  const structureProblem = validateSchemaNode(schema, schema, "$", 0);
  if (structureProblem) {
    return `outputSchema is not a valid JSON Schema: ${structureProblem}`;
  }
  return null;
}

/** Returns true when a prompt targets a local/provider control command rather than a model turn. */
export function isOutputControlCommand(message: string, attachmentCount = 0): boolean {
  const trimmed = message.trim();
  if (!trimmed) return attachmentCount === 0;
  if (trimmed.startsWith("!!")) return true;
  if (trimmed.startsWith("!") && !trimmed.startsWith("! ") && attachmentCount === 0) {
    // Only treat standalone shell commands as control if there is no prompt text after a newline.
    if (!trimmed.includes("\n")) return true;
  }
  const firstToken = trimmed.split(/\s+/u, 1)[0]?.toLowerCase() ?? "";
  return CONTROL_COMMAND_PREFIXES.includes(firstToken as (typeof CONTROL_COMMAND_PREFIXES)[number]);
}

/**
 * Validates an `outputSchema` together with the turn's prompt text before starting or admitting a turn.
 */
export function outputRequestProblem(
  schema: unknown,
  message: string,
  attachmentCount = 0,
): string | null {
  const schemaProblem = outputSchemaProblem(schema);
  if (schemaProblem) return schemaProblem;
  const trimmed = message.trim();
  if (!trimmed && attachmentCount === 0) {
    return "outputSchema cannot be attached to an empty message.";
  }
  if (isOutputControlCommand(message, attachmentCount)) {
    return "outputSchema cannot be attached to a control command; send a regular prompt instead.";
  }
  return null;
}

/** Builds the per-turn instruction injected into the agent's prompt context. */
export function buildOutputInstructions(
  schema: JsonSchemaObject,
  toolName: string = RUN_OUTPUT_TOOL_NAME,
): string {
  const serialized = JSON.stringify(schema, null, 2);
  return [
    `A program reads the structured result of this turn. Before you finish, call \`${toolName}\` with \`json\` set to a JSON string matching this JSON Schema:`,
    "",
    "```json",
    serialized,
    "```",
    "",
    `If \`${toolName}\` rejects your payload, the error lists each failing JSON path and reason. Fix every reported issue and call \`${toolName}\` again before finishing.`,
  ].join("\n");
}

export const outputInstructions = buildOutputInstructions;

/**
 * Strictly validates a JSON string payload submitted via `submit_output` against `schema`.
 * Enforces the 200 KB UTF-8 payload cap and returns exact path-qualified diagnostics on failure.
 */
export function checkOutput(schema: JsonSchemaObject, json: string): OutputCheckResult {
  if (typeof json !== "string") {
    const errors: OutputValidationError[] = [{ path: "$", message: "json argument must be a string" }];
    return { ok: false, problem: formatValidationErrors(errors), errors };
  }
  const bytes = utf8ByteLength(json);
  if (bytes > RUN_OUTPUT_MAX_PAYLOAD_BYTES) {
    const message = `output payload is ${bytes.toLocaleString("en-US")} bytes, which exceeds the ${RUN_OUTPUT_MAX_PAYLOAD_BYTES.toLocaleString("en-US")}-byte (200 KB) limit`;
    const errors: OutputValidationError[] = [{ path: "$", message }];
    return { ok: false, problem: `Output rejected: ${message}.`, errors };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (error) {
    const message = `invalid JSON: ${error instanceof Error ? error.message : String(error)}`;
    const errors: OutputValidationError[] = [{ path: "$", message }];
    return { ok: false, problem: `Output rejected: ${message}.`, errors };
  }
  const errors: OutputValidationError[] = [];
  validateValueAgainstSchema(parsed, schema, schema, "$", errors, 0);
  if (errors.length > 0) {
    return {
      ok: false,
      problem: formatValidationErrors(errors),
      errors,
    };
  }
  return { ok: true, value: parsed };
}

export const validateTurnOutput = checkOutput;

function formatValidationErrors(errors: readonly OutputValidationError[]): string {
  const lines = errors.map((entry) => `- ${entry.path}: ${entry.message}`);
  return [
    `Output does not match the required JSON Schema (${errors.length} ${errors.length === 1 ? "error" : "errors"}):`,
    ...lines,
    "Fix every issue listed above and call submit_output again.",
  ].join("\n");
}

/**
 * Checks whether a persisted/relayed structured output value fits within the 200 KB UTF-8 cap.
 */
export function outputValueExceedsCap(value: unknown): boolean {
  try {
    const serialized = JSON.stringify(value);
    return typeof serialized === "string" && utf8ByteLength(serialized) > RUN_OUTPUT_MAX_PAYLOAD_BYTES;
  } catch {
    return true;
  }
}
