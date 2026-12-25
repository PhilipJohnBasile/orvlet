// ============================================================
// Anthropic strict tool schema: qualification judging + child overwhelm
// ============================================================
// Anthropic `strict: true` uses constrained decoding to guarantee that tool_use.input really satisfies input_schema,
// Only accepts a subset of JSON Schema (API docs » "JSON Schema Limitations"):
//   supported by: object/array/string/integer/number/boolean/null, enum/const/anyOf/allOf,
//         a group of string formats, and `additionalProperties: false` (all objects must be filled).
//   Not supported: numeric limits (minimum/maximum/multipleOf), string length limits, complex number groups, transferred $ref,
//         `additionalProperties` with any value other than false.
// This module turns a regular schema into a strict subset schema: a broken limit **to enter description** (the model is still read
// The engine-side scanner is still mandatory); the unbreakable shape returns undefined (calls to send, not to bring strict).
// The first user is dwf mono. The child agent typed `submit_result`.

import type { JsonSchema } from "@orvlet/contracts";

/** For a strict model this is a known string format; the rest is the input-description format. */
const STRICT_STRING_FORMATS = new Set([
  "date-time",
  "time",
  "date",
  "duration",
  "email",
  "hostname",
  "uri",
  "ipv4",
  "ipv6",
  "uuid",
]);

/** Keywords for the input description and their values. */
const FOLDED_KEYWORDS: Record<string, (value: unknown) => string> = {
  minimum: (v) => `minimum ${String(v)}`,
  maximum: (v) => `maximum ${String(v)}`,
  exclusiveMinimum: (v) => `greater than ${String(v)}`,
  exclusiveMaximum: (v) => `less than ${String(v)}`,
  multipleOf: (v) => `multiple of ${String(v)}`,
  minLength: (v) => `at least ${String(v)} characters`,
  maxLength: (v) => `at most ${String(v)} characters`,
  pattern: (v) => `must match /${String(v)}/`,
  minItems: (v) => `at least ${String(v)} items`,
  maxItems: (v) => `at most ${String(v)} items`,
  default: (v) => `default ${JSON.stringify(v)}`,
};

/**
 * judgment modelId Is it for Anthropic The first line line model (nude) `claude-` the pre-sign;`anthropic/claude-…` Wait
 * The network is ID Not counting. Only the first model goes strict. Compatible gateways may reject unrecognized tool fields, so
 * Qualifications and provider Capacity boundaries must be kept separate; not confirmed at the time of qualification schema The behavior.
 */
export function isAnthropicFirstPartyModelId(modelId: string | undefined): boolean {
  return typeof modelId === "string" && modelId.startsWith("claude-");
}

/**
 * the schema transformed strict Equivalent in the subset; the shape is not expressed when returning undefined.
 *
 * cannot be represented = `$ref`/`$defs`(to be delivered),`additionalProperties` is schema (Record<string, T>),
 * empty schema `{}`(`unknown`, none type can be restricted, tuple (`prefixItems`). can be overwhelmed = FOLDED_KEYWORDS
 * and strict outside of `format`. object Lack of Supplements `additionalProperties: false`(The synthesized side is launching it.)
 */
export function toStrictToolSchema(schema: JsonSchema): JsonSchema | undefined {
  const out = strictNode(schema);
  return out === INELIGIBLE ? undefined : out;
}

const INELIGIBLE = Symbol("ineligible");
type StrictNode = JsonSchema | typeof INELIGIBLE;

function strictNode(node: JsonSchema): StrictNode {
  if ("$ref" in node || "$defs" in node || "prefixItems" in node) return INELIGIBLE;

  const notes: string[] = [];
  const out: JsonSchema = {};
  for (const [key, value] of Object.entries(node)) {
    const fold = FOLDED_KEYWORDS[key];
    if (fold !== undefined) {
      notes.push(fold(value));
      continue;
    }
    if (key === "format" && typeof value === "string" && !STRICT_STRING_FORMATS.has(value)) {
      notes.push(`format ${value}`);
      continue;
    }
    out[key] = value;
  }

  // to be delivered: properties / items / anyOf / allOf / additionalProperties.
  if (isRecord(out.properties)) {
    const properties: Record<string, JsonSchema> = {};
    for (const [name, child] of Object.entries(out.properties)) {
      if (!isRecord(child)) return INELIGIBLE;
      const strictChild = strictNode(child);
      if (strictChild === INELIGIBLE) return INELIGIBLE;
      properties[name] = strictChild;
    }
    out.properties = properties;
  }
  if (isRecord(out.items)) {
    const items = strictNode(out.items);
    if (items === INELIGIBLE) return INELIGIBLE;
    out.items = items;
  }
  for (const combinator of ["anyOf", "allOf"] as const) {
    const branches = out[combinator];
    if (!Array.isArray(branches)) continue;
    const strictBranches: JsonSchema[] = [];
    for (const branch of branches) {
      if (!isRecord(branch)) return INELIGIBLE;
      const strictBranch = strictNode(branch);
      if (strictBranch === INELIGIBLE) return INELIGIBLE;
      strictBranches.push(strictBranch);
    }
    out[combinator] = strictBranches;
  }

  const types = Array.isArray(out.type) ? out.type : out.type === undefined ? [] : [out.type];
  if (types.includes("object")) {
    // Record<string, T>: additionalProperties is schema → Strictly not expressed.
    if (isRecord(out.additionalProperties)) return INELIGIBLE;
    if (out.additionalProperties !== false) out.additionalProperties = false;
    if (!isRecord(out.properties)) out.properties = {};
  }
  // empty schema (unknown): There is nothing to be restricted, strict not to accept.
  if (Object.keys(out).length === 0 && notes.length === 0) return INELIGIBLE;

  if (notes.length > 0) {
    const existing = typeof out.description === "string" ? out.description.trim() : "";
    const folded = notes.join("; ");
    out.description = existing.length > 0 ? `${existing} (${folded})` : folded;
  }
  return out;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
