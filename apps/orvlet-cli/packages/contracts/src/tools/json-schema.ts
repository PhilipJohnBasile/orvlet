// ============================================================
// Zod -> provider-neutral JSON Schema for tool contracts
// ============================================================

import { z } from "zod";
import type { JsonSchema } from "../model/index.js";

const projectionOptions: z.core.ToJSONSchemaParams = {
  target: "draft-07",
  io: "input",
  cycles: "throw",
  reused: "inline",
  unrepresentable: "throw",
  override: ({ zodSchema, jsonSchema }) => {
    if (zodSchema instanceof z.ZodUnion) preserveUnionProjection(zodSchema, jsonSchema);
    if (zodSchema instanceof z.ZodDefault) {
      // Preserve explicitly declared provider defaults through native preprocessing projection.
      const metadata = zodSchema.meta();
      if (metadata && "default" in metadata) jsonSchema.default = metadata.default;
    }
    if (zodSchema instanceof z.ZodNullable && z.globalRegistry.get(zodSchema.unwrap())?.type === "integer") {
      // Keep the existing integer/null branches consumed by the core's exactly-one validator.
      jsonSchema.oneOf = jsonSchema.anyOf;
      delete jsonSchema.anyOf;
    }
    if (zodSchema instanceof z.ZodObject && jsonSchema.additionalProperties === undefined) {
      // Strip objects have always advertised a closed provider shape, while runtime strips extras.
      jsonSchema.additionalProperties = false;
    }
  },
};

/** Preserve the established provider union policy before native anyOf compaction. */
function preserveUnionProjection(schema: z.ZodUnion, jsonSchema: Record<string, unknown>): void {
  const options = schema.options;
  const primitives = options.map((option) => {
    const primitive = option instanceof z.ZodString ? { type: "string", schema: option }
      : option instanceof z.ZodNumber ? { type: "number", schema: option }
      : option instanceof z.ZodBoolean ? { type: "boolean", schema: option }
      : option instanceof z.ZodNull ? { type: "null", schema: option }
      : undefined;
    return primitive && !primitive.schema.def.checks?.length ? primitive.type : undefined;
  });
  if (primitives.every((type) => type !== undefined)) {
    const types = [...new Set(primitives)];
    jsonSchema.type = types.length === 1 ? types[0] : types;
    delete jsonSchema.anyOf;
    return;
  }
  if (options.every((option) => option instanceof z.ZodLiteral && !option.description && option.values.size === 1)) {
    const values = [...new Set(options.flatMap((option) => option instanceof z.ZodLiteral ? [...option.values] : []))];
    const types = [...new Set(values.map((value) => value === null ? "null" : typeof value))];
    if (types.every((type) => ["string", "number", "boolean", "null"].includes(type))) {
      jsonSchema.type = types.length === 1 ? types[0] : types;
      jsonSchema.enum = values;
      delete jsonSchema.anyOf;
      return;
    }
  }
  if (options.every((option) => option instanceof z.ZodEnum && Object.values(option.enum).every((value) => typeof value === "string"))) {
    jsonSchema.type = "string";
    jsonSchema.enum = [...new Set(options.flatMap((option) => option instanceof z.ZodEnum ? Object.values(option.enum) : []))];
    delete jsonSchema.anyOf;
    return;
  }
  if (Array.isArray(jsonSchema.anyOf)) {
    jsonSchema.oneOf = jsonSchema.anyOf.map((branch, index) => options[index] instanceof z.ZodOptional
      ? { oneOf: [{ not: {} }, branch] }
      : branch);
    delete jsonSchema.anyOf;
  }
}

const STRIPPED_SCHEMA_KEYS = new Set([
  "$schema",
  "$id",
  "$ref",
  "$defs",
  "definitions",
]);
export const TOOL_JSON_SCHEMA_VERSION = "https://json-schema.org/draft/2020-12/schema";

/**
 * Convert a Zod runtime schema into the JSON Schema subset exposed to model
 * providers. Keep all built-in tool schemas on this path so runtime validation
 * and provider-facing function parameters cannot drift.
 */
export function toToolJsonSchema(schema: z.ZodType): JsonSchema {
  const jsonSchema = z.toJSONSchema(schema, projectionOptions) as JsonSchema;

  normalizeToolJsonSchema(jsonSchema);
  jsonSchema.$schema = TOOL_JSON_SCHEMA_VERSION;
  return jsonSchema;
}

/**
 * The same projection as `toToolJsonSchema`, built on first use instead of at module load
 * (specs/cli-startup-performance.md). Built-in tool contracts declare hundreds of provider schemas
 * at module scope, and most processes (`--version`, `doctor`, light commands) never read one.
 *
 * The returned object behaves as the projected plain object: the first read, key listing, write or
 * descriptor query builds it once and copies its properties onto the returned object's own target,
 * so JSON serialization, spreading, equality checks and later mutation all see the same values and
 * identity stays stable. A projection error surfaces at that first use; the built-in catalog
 * regression materializes every exported schema.
 *
 * The returned object is a proxy, which `structuredClone` and worker messages reject. Code that hands
 * a schema to something that may clone it passes `plainJsonSchema(schema)` instead; the tool registry
 * does so whenever it lists tools for a model request.
 */
export function lazyToolJsonSchema(schema: z.ZodType): JsonSchema {
  return lazyJsonSchema(() => toToolJsonSchema(schema));
}

const lazySchemaTargets = new WeakMap<object, () => JsonSchema>();

/** A JSON schema object whose contents `build` produces on first use (see `lazyToolJsonSchema`). */
export function lazyJsonSchema(build: () => JsonSchema): JsonSchema {
  const target: JsonSchema = {};
  let pending: (() => JsonSchema) | undefined = build;
  const ready = (): JsonSchema => {
    if (pending) {
      const produce = pending;
      pending = undefined;
      try {
        Object.assign(target, produce());
      } catch (error) {
        pending = produce;
        throw error;
      }
    }
    return target;
  };
  const lazy = new Proxy(target, {
    get: (_target, key, receiver) => Reflect.get(ready(), key, receiver),
    set: (_target, key, value, receiver) => Reflect.set(ready(), key, value, receiver),
    has: (_target, key) => Reflect.has(ready(), key),
    deleteProperty: (_target, key) => Reflect.deleteProperty(ready(), key),
    ownKeys: () => Reflect.ownKeys(ready()),
    getOwnPropertyDescriptor: (_target, key) => Reflect.getOwnPropertyDescriptor(ready(), key),
    defineProperty: (_target, key, descriptor) => Reflect.defineProperty(ready(), key, descriptor),
    preventExtensions: () => Reflect.preventExtensions(ready()),
    isExtensible: () => Reflect.isExtensible(ready()),
  });
  lazySchemaTargets.set(lazy, ready);
  return lazy;
}

/**
 * The plain object behind a `lazyJsonSchema`/`lazyToolJsonSchema` value, built if needed (the same
 * object the lazy value reads and writes), or the value itself when it is not lazy.
 */
export function plainJsonSchema<T>(schema: T): T {
  if (typeof schema !== "object" || schema === null) return schema;
  const ready = lazySchemaTargets.get(schema);
  return ready ? (ready() as T) : schema;
}

export function normalizeToolJsonSchema(schema: JsonSchema): JsonSchema {
  normalizeSchemaNode(schema);
  return schema;
}

function normalizeSchemaNode(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) {
      normalizeSchemaNode(item);
    }
    return;
  }

  if (!isRecord(value)) return;

  for (const key of STRIPPED_SCHEMA_KEYS) {
    delete value[key];
  }

  if (isRecord(value.properties)) {
    for (const child of Object.values(value.properties)) {
      normalizeSchemaNode(child);
    }
  }

  normalizeSchemaNode(value.items);
  normalizeSchemaNode(value.additionalProperties);
  normalizeSchemaNode(value.oneOf);
  normalizeSchemaNode(value.anyOf);
  normalizeSchemaNode(value.allOf);

  if (Array.isArray(value.anyOf) && value.oneOf === undefined) {
    value.oneOf = value.anyOf;
    delete value.anyOf;
  }

  if (value.type === undefined) {
    const inferredType = inferSchemaType(value);
    if (inferredType) {
      value.type = inferredType;
    }
  }

  const typeValues = Array.isArray(value.type) ? value.type : [value.type];
  if (
    typeValues.includes("object") &&
    !isRecord(value.properties) &&
    isRecord(value.additionalProperties) &&
    value.propertyNames === undefined
  ) {
    value.propertyNames = { type: "string" };
  }
  if (
    typeValues.includes("object") &&
    !isRecord(value.properties) &&
    value.additionalProperties === undefined
  ) {
    value.properties = {};
  }
  if (typeValues.includes("array") && value.items === undefined) {
    value.items = {};
  }
}

function inferSchemaType(schema: Record<string, unknown>): string | undefined {
  if (isRecord(schema.properties) || Array.isArray(schema.required)) {
    return "object";
  }
  if (schema.items !== undefined || typeof schema.minItems === "number" || typeof schema.maxItems === "number") {
    return "array";
  }
  if (Array.isArray(schema.enum)) {
    return inferTypeFromValues(schema.enum);
  }
  if ("const" in schema) {
    return inferTypeFromValues([schema.const]);
  }
  if (typeof schema.minLength === "number" || typeof schema.maxLength === "number") {
    return "string";
  }
  if (typeof schema.minimum === "number" || typeof schema.maximum === "number") {
    return "number";
  }
  return undefined;
}

function inferTypeFromValues(values: unknown[]): string | undefined {
  if (values.length === 0) return undefined;
  if (values.every((value) => typeof value === "string")) return "string";
  if (values.every((value) => typeof value === "boolean")) return "boolean";
  if (values.every((value) => Number.isInteger(value))) return "integer";
  if (values.every((value) => typeof value === "number")) return "number";
  if (values.every((value) => value === null)) return "null";
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
