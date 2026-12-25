/**
 * Structured (JSON) captions for image models that take one instead of free text (rows 2653;
 * specs/orvlet-engine-images.md, "Structured JSON captions"). A model's catalog entry may report
 * `imageOptions.structuredCaption`: the JSON shape its prompt must have, written in the small
 * JSON-Schema subset below. Orvlet builds a form from that schema, validates the value against it
 * and sends the resulting JSON text as the prompt. Pure: nothing is inferred from a model name, and a
 * model that reports no schema (or one that does not parse) gets no form.
 */
import { z } from "zod";

export const STRUCTURED_CAPTION_MAX_DEPTH = 6;
export const STRUCTURED_CAPTION_MAX_PROPERTIES = 48;
export const STRUCTURED_CAPTION_MAX_ENUM = 64;

export type CaptionSchemaType = "object" | "array" | "string" | "number" | "integer" | "boolean";

/** The JSON-Schema subset Orvlet understands. Anything else in a model's schema is ignored. */
export interface CaptionSchema {
  type: CaptionSchemaType;
  title?: string | undefined;
  description?: string | undefined;
  properties?: Record<string, CaptionSchema> | undefined;
  required?: string[] | undefined;
  items?: CaptionSchema | undefined;
  minItems?: number | undefined;
  maxItems?: number | undefined;
  enum?: (string | number)[] | undefined;
  minLength?: number | undefined;
  maxLength?: number | undefined;
  minimum?: number | undefined;
  maximum?: number | undefined;
}

function captionSchemaOfDepth(depth: number): z.ZodType<CaptionSchema> {
  const base = {
    type: z.enum(["object", "array", "string", "number", "integer", "boolean"]),
    title: z.string().max(128).optional(),
    description: z.string().max(1024).optional(),
    required: z.array(z.string().min(1).max(64)).max(STRUCTURED_CAPTION_MAX_PROPERTIES).optional(),
    minItems: z.number().int().min(0).max(256).optional(),
    maxItems: z.number().int().min(0).max(256).optional(),
    enum: z.array(z.union([z.string().max(128), z.number()])).min(1).max(STRUCTURED_CAPTION_MAX_ENUM).optional(),
    minLength: z.number().int().min(0).max(4000).optional(),
    maxLength: z.number().int().min(0).max(4000).optional(),
    minimum: z.number().optional(),
    maximum: z.number().optional(),
  };
  if (depth <= 0) return z.object(base).passthrough() as unknown as z.ZodType<CaptionSchema>;
  const child = z.lazy(() => captionSchemaOfDepth(depth - 1));
  return z
    .object({
      ...base,
      properties: z.record(z.string().min(1).max(64), child).optional(),
      items: child.optional(),
    })
    .passthrough() as unknown as z.ZodType<CaptionSchema>;
}

export const captionSchemaSchema: z.ZodType<CaptionSchema> = captionSchemaOfDepth(STRUCTURED_CAPTION_MAX_DEPTH);

/** What a model reports in `imageOptions.structuredCaption`. */
export const structuredCaptionSchema = z
  .object({
    format: z.literal("json"),
    /** The root must be an object. */
    schema: captionSchemaSchema.refine((value) => value.type === "object", "The caption schema must describe an object."),
    /** Longest JSON text the model takes; at most the engine's prompt limit (4000). */
    maxCharacters: z.number().int().positive().max(4000).optional(),
  })
  .passthrough();
export type StructuredCaptionOptions = z.infer<typeof structuredCaptionSchema>;

export interface CaptionProblem {
  /** Dotted path with array positions, e.g. `objects[1].description`; empty for the root. */
  path: string;
  message: string;
}

function join(path: string, key: string | number): string {
  return typeof key === "number" ? `${path}[${key}]` : path ? `${path}.${key}` : key;
}

function label(schema: CaptionSchema, path: string): string {
  return schema.title ?? (path.split(".").at(-1) || "The caption");
}

/** Whether a (form) value carries nothing: an empty string, array or object, or no value at all. */
export function isEmptyCaptionValue(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value === "string") return value.trim() === "";
  if (Array.isArray(value)) return value.every(isEmptyCaptionValue);
  if (typeof value === "object") return Object.values(value as Record<string, unknown>).every(isEmptyCaptionValue);
  return false;
}

/**
 * The value to send: empty optional fields, empty array rows and empty objects are dropped, and
 * strings are trimmed. A required field stays even when empty so validation can name it.
 */
export function pruneCaption(schema: CaptionSchema, value: unknown): unknown {
  if (schema.type === "object" && schema.properties && value && typeof value === "object" && !Array.isArray(value)) {
    const required = new Set(schema.required ?? []);
    const source = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(schema.properties)) {
      const pruned = pruneCaption(child, source[key]);
      if (required.has(key) ? pruned !== undefined : !isEmptyCaptionValue(pruned)) out[key] = pruned;
    }
    return out;
  }
  if (schema.type === "array" && schema.items && Array.isArray(value)) {
    const items = value.filter((item) => !isEmptyCaptionValue(item)).map((item) => pruneCaption(schema.items!, item));
    return items;
  }
  if (typeof value === "string") return value.trim();
  return value;
}

/** Every way `value` does not fit `schema`, in document order. Empty when it fits. */
export function validateCaption(schema: CaptionSchema, value: unknown, path = ""): CaptionProblem[] {
  const name = label(schema, path);
  const problems: CaptionProblem[] = [];
  const add = (message: string) => problems.push({ path, message });
  if (value === undefined || value === null) {
    add(`${name} is required.`);
    return problems;
  }
  switch (schema.type) {
    case "object": {
      if (typeof value !== "object" || Array.isArray(value)) return [{ path, message: `${name} must be an object.` }];
      const record = value as Record<string, unknown>;
      const known = schema.properties ?? {};
      for (const key of Object.keys(record)) {
        if (!(key in known)) problems.push({ path: join(path, key), message: `"${key}" is not a field this model takes.` });
      }
      for (const key of schema.required ?? []) {
        if (isEmptyCaptionValue(record[key])) {
          const child = known[key];
          problems.push({ path: join(path, key), message: `${child?.title ?? key} is required.` });
        }
      }
      for (const [key, child] of Object.entries(known)) {
        if (record[key] === undefined || isEmptyCaptionValue(record[key])) continue;
        problems.push(...validateCaption(child, record[key], join(path, key)));
      }
      return problems;
    }
    case "array": {
      if (!Array.isArray(value)) return [{ path, message: `${name} must be a list.` }];
      if (schema.minItems !== undefined && value.length < schema.minItems) add(`${name} needs at least ${schema.minItems} ${schema.minItems === 1 ? "entry" : "entries"}.`);
      if (schema.maxItems !== undefined && value.length > schema.maxItems) add(`${name} takes at most ${schema.maxItems} ${schema.maxItems === 1 ? "entry" : "entries"}.`);
      if (schema.items) value.forEach((item, index) => problems.push(...validateCaption(schema.items!, item, join(path, index))));
      return problems;
    }
    case "string": {
      if (typeof value !== "string") return [{ path, message: `${name} must be text.` }];
      if (schema.enum && !schema.enum.includes(value)) add(`${name} must be one of: ${schema.enum.join(", ")}.`);
      if (schema.minLength !== undefined && value.length < schema.minLength) add(`${name} needs at least ${schema.minLength} characters.`);
      if (schema.maxLength !== undefined && value.length > schema.maxLength) add(`${name} takes at most ${schema.maxLength} characters.`);
      return problems;
    }
    case "number":
    case "integer": {
      if (typeof value !== "number" || !Number.isFinite(value)) return [{ path, message: `${name} must be a number.` }];
      if (schema.type === "integer" && !Number.isInteger(value)) add(`${name} must be a whole number.`);
      if (schema.enum && !schema.enum.includes(value)) add(`${name} must be one of: ${schema.enum.join(", ")}.`);
      if (schema.minimum !== undefined && value < schema.minimum) add(`${name} must be at least ${schema.minimum}.`);
      if (schema.maximum !== undefined && value > schema.maximum) add(`${name} must be at most ${schema.maximum}.`);
      return problems;
    }
    case "boolean":
      return typeof value === "boolean" ? [] : [{ path, message: `${name} must be true or false.` }];
  }
}

export type CaptionPromptResult =
  | { ok: true; prompt: string; value: unknown }
  | { ok: false; problems: CaptionProblem[] };

/** Prune, validate and serialize: the JSON text sent as the prompt, or the problems to show. */
export function buildCaptionPrompt(options: StructuredCaptionOptions, value: unknown): CaptionPromptResult {
  const pruned = pruneCaption(options.schema, value);
  const problems = validateCaption(options.schema, pruned);
  const prompt = JSON.stringify(pruned);
  const limit = options.maxCharacters ?? 4000;
  if (prompt.length > limit) problems.push({ path: "", message: `The caption is ${prompt.length} characters; this model takes at most ${limit}.` });
  return problems.length ? { ok: false, problems } : { ok: true, prompt, value: pruned };
}

/** The structured-caption description of a catalog entry's options, or undefined. */
export function readStructuredCaption(options: { structuredCaption?: unknown } | null | undefined): StructuredCaptionOptions | undefined {
  const parsed = structuredCaptionSchema.safeParse(options?.structuredCaption);
  return parsed.success ? parsed.data : undefined;
}
