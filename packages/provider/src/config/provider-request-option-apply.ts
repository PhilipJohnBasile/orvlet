// Writes mapped provider request option fields into a JSON request body
// (specs/cloud-provider-credentials.md, "Request options"); moved out of provider-request-options.ts.

import { patchAnthropicCacheMarks } from "./provider-cache-retention.js";
import type { ProviderRequestOptionField } from "./provider-request-options.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** What happened to one mapped field in one request body. */
export type ProviderRequestOptionFieldOutcome =
  | { readonly field: ProviderRequestOptionField; readonly outcome: "applied" }
  /** The body already had the field (the model's own rules set it); its value was kept. */
  | { readonly field: ProviderRequestOptionField; readonly outcome: "kept"; readonly keptValue: string }
  /** The field's condition was not met (no reasoning object, no image part). */
  | { readonly field: ProviderRequestOptionField; readonly outcome: "skipped" };

/**
 * Writes the mapped fields into a JSON request body. A field the body already has (set by the
 * model's own rules) is kept; a field whose `onlyWhenPresent` object is absent is skipped.
 * Returns the same object when nothing changed.
 */
export function applyProviderRequestOptionFields(
  body: Record<string, unknown>,
  fields: readonly ProviderRequestOptionField[],
): Record<string, unknown> {
  return applyProviderRequestOptionFieldsWithOutcomes(body, fields).body;
}

/** {@link applyProviderRequestOptionFields} with what happened to each field. */
export function applyProviderRequestOptionFieldsWithOutcomes(
  body: Record<string, unknown>,
  fields: readonly ProviderRequestOptionField[],
): { readonly body: Record<string, unknown>; readonly outcomes: readonly ProviderRequestOptionFieldOutcome[] } {
  let result = body;
  const outcomes: ProviderRequestOptionFieldOutcome[] = [];
  for (const field of fields) {
    if (field.target === "anthropic-cache-marks") {
      const patched = patchAnthropicCacheMarks(result, field);
      if (patched.written > 0) outcomes.push({ field, outcome: "applied" });
      else if (patched.keptValue !== undefined) outcomes.push({ field, outcome: "kept", keptValue: patched.keptValue });
      else outcomes.push({ field, outcome: "skipped" });
      result = patched.body;
      continue;
    }
    if (field.target) {
      const patched = patchImageParts(result, field);
      if (patched.written > 0) outcomes.push({ field, outcome: "applied" });
      else if (patched.keptValue !== undefined) outcomes.push({ field, outcome: "kept", keptValue: patched.keptValue });
      else outcomes.push({ field, outcome: "skipped" });
      result = patched.body;
      continue;
    }
    if (field.onlyWhenPresent) {
      let cursor: unknown = result;
      for (const key of field.onlyWhenPresent) cursor = isRecord(cursor) ? cursor[key] : undefined;
      if (!isRecord(cursor)) {
        outcomes.push({ field, outcome: "skipped" });
        continue;
      }
    }
    const next = setIfAbsent(result, field.path, field.value);
    if (next !== result) {
      result = next;
      outcomes.push({ field, outcome: "applied" });
    } else {
      const existing = readPath(result, field.path);
      outcomes.push({
        field,
        outcome: "kept",
        keptValue: typeof existing === "string" ? existing : JSON.stringify(existing) ?? "",
      });
    }
  }
  return { body: result, outcomes };
}

function readPath(value: unknown, path: readonly string[]): unknown {
  let cursor = value;
  for (const key of path) cursor = isRecord(cursor) ? cursor[key] : undefined;
  return cursor;
}

/**
 * Writes an image detail into every image part of a Responses `input` or a Chat Completions
 * `messages` array that has none. Returns how many parts changed and a detail a part already had.
 */
function patchImageParts(
  body: Record<string, unknown>,
  field: ProviderRequestOptionField,
): { body: Record<string, unknown>; written: number; keptValue?: string } {
  const listKey = field.target === "responses-image-parts" ? "input" : "messages";
  const partType = field.target === "responses-image-parts" ? "input_image" : "image_url";
  const list = body[listKey];
  if (!Array.isArray(list)) return { body, written: 0 };
  let written = 0;
  let keptValue: string | undefined;
  const nextList = list.map((item) => {
    if (!isRecord(item) || !Array.isArray(item.content)) return item;
    let changed = false;
    const content = item.content.map((part) => {
      if (!isRecord(part) || part.type !== partType) return part;
      const next = setIfAbsent(part, field.path, field.value);
      if (next === part) {
        const existing = readPath(part, field.path);
        if (typeof existing === "string") keptValue ??= existing;
        return part;
      }
      written += 1;
      changed = true;
      return next;
    });
    return changed ? { ...item, content } : item;
  });
  return {
    body: written > 0 ? { ...body, [listKey]: nextList } : body,
    written,
    ...(keptValue === undefined ? {} : { keptValue }),
  };
}

function setIfAbsent(
  target: Record<string, unknown>,
  path: readonly string[],
  value: string,
): Record<string, unknown> {
  const [head, ...rest] = path;
  if (head === undefined) return target;
  const current = target[head];
  if (rest.length === 0) {
    return current === undefined ? { ...target, [head]: value } : target;
  }
  if (current !== undefined && !isRecord(current)) return target;
  const child = isRecord(current) ? current : {};
  const nextChild = setIfAbsent(child, rest, value);
  return nextChild === child && current !== undefined ? target : { ...target, [head]: nextChild };
}
