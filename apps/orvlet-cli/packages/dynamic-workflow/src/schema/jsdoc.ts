import ts from "typescript";
import type { JsonSchema, JsonValue } from "./types.js";

/**
 * JSDoc Give the symbol ( interface Members, types of names, ask The document notes and supported
 * The label is restricted JSON Schema a piece.
 *
 * - The original document → `description`.
 * - The label collection → Restricted Keywords:`@minimum @maximum @exclusiveMinimum @exclusiveMaximum
 *   @minLength @maxLength @pattern @format @minItems @maxItems @default`.
 *
 * The labels outside the subset are silently ignored (not mistakes).
 */

/** The label of value → The corresponding number-type keyword name. */
const NUMERIC_TAGS: Record<string, keyof JsonSchema> = {
  exclusiveMaximum: "exclusiveMaximum",
  exclusiveMinimum: "exclusiveMinimum",
  maximum: "maximum",
  maxItems: "maxItems",
  maxLength: "maxLength",
  minimum: "minimum",
  minItems: "minItems",
  minLength: "minLength",
};

/** Take the label of the string → corresponding string-type keyword names. */
const STRING_TAGS: Record<string, keyof JsonSchema> = {
  format: "format",
  pattern: "pattern",
};

/**
 * Collected on a symbol description With the restricted tag, return one that contains only the relevant keywords schema a piece,
 * The synthesized side is combined to the symbol schema.
 */
export function harvestConstraints(symbol: ts.Symbol, checker: ts.TypeChecker): Partial<JsonSchema> {
  const out: Partial<JsonSchema> = {};

  const doc = ts.displayPartsToString(symbol.getDocumentationComment(checker)).trim();
  if (doc.length > 0) out.description = doc;

  for (const tag of symbol.getJsDocTags(checker)) applyTag(out, tag);
  return out;
}

function applyTag(out: Partial<JsonSchema>, tag: ts.JSDocTagInfo): void {
  const raw = ts.displayPartsToString(tag.text).trim();

  const numericKey = NUMERIC_TAGS[tag.name];
  if (numericKey !== undefined) {
    const value = Number(raw);
    if (Number.isFinite(value)) (out as Record<string, unknown>)[numericKey] = value;
    return;
  }

  const stringKey = STRING_TAGS[tag.name];
  if (stringKey !== undefined) {
    if (raw.length > 0) (out as Record<string, unknown>)[stringKey] = raw;
    return;
  }

  if (tag.name === "default") {
    out.default = parseDefault(raw);
  }
  // Out of the label: Ignoring.
}

/** `@default` first process the value according to JSON Analysis of numbers (number/by BUL/Objects/Number of groups/With a quote string), failure is considered a naked string. */
function parseDefault(raw: string): JsonValue {
  if (raw.length === 0) return "";
  try {
    return JSON.parse(raw) as JsonValue;
  } catch {
    return raw;
  }
}

/** The collection of the pieces has been made schema: Add the keyword to add, description Not covered is worthwhile. */
export function mergeConstraints(schema: JsonSchema, extra: Partial<JsonSchema>): JsonSchema {
  const merged: JsonSchema = { ...schema };
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) continue;
    if (key === "description" && merged.description !== undefined) continue;
    (merged as Record<string, unknown>)[key] = value;
  }
  return merged;
}
