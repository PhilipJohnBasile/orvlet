import type { JsonSchema } from "./types.js";

/**
 * Securities of Securities: Take schema The object key is submitted to order again JSON.stringify, Stable and stable with the launch
 * It is not the number of times. (enum/required/prefixItems/anyOf keep the original order unmoving —
 * Their order is meaningful (and by checker The properties/The membership order is determined).
 */

export function serializeSchema(schema: JsonSchema): string {
  return `${JSON.stringify(canonicalize(schema), null, 2)}\n`;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      sorted[key] = canonicalize((value as Record<string, unknown>)[key]);
    }
    return sorted;
  }
  return value;
}
