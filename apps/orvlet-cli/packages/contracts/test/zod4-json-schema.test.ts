import assert from "node:assert/strict";
import test from "node:test";
import type { JsonSchema } from "../src/model/index.js";

function property(schema: JsonSchema, name: string): JsonSchema {
  return (schema.properties as Record<string, JsonSchema>)[name]!;
}
import { z } from "zod";
import * as tools from "../src/tools/index.js";
import { contractInteger } from "../src/schema-integer.js";
import { lazyJsonSchema, lazyToolJsonSchema, plainJsonSchema, toToolJsonSchema } from "../src/tools/json-schema.js";
import { validateJsonSchemaValue } from "../../core/src/tool/json-schema.js";

function containsReference(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(containsReference);
  if (value === null || typeof value !== "object") return false;
  return Object.entries(value).some(([key, child]) => ["$ref", "$defs", "definitions"].includes(key) || containsReference(child));
}

test("every built-in provider schema is JSON, bounded by an explicit type and has no unresolved references", () => {
  const entries = Object.entries(tools).filter(([name, value]) => name.endsWith("JsonSchema") && value && typeof value === "object");
  assert.equal(entries.length, 346);
  for (const [name, value] of entries) {
    const schema = value as Record<string, unknown>;
    assert.equal(schema.$schema, tools.TOOL_JSON_SCHEMA_VERSION, name);
    assert.equal(containsReference(schema), false, name);
    assert.ok(schema.type !== undefined || schema.oneOf !== undefined, name);
    assert.doesNotThrow(() => JSON.stringify(schema), name);
  }
});

test("native input conversion preserves strict, stripping, passthrough and catchall policies", () => {
  assert.equal(toToolJsonSchema(z.object({ a: z.string() })).additionalProperties, false);
  assert.equal(toToolJsonSchema(z.object({ a: z.string() }).strict()).additionalProperties, false);
  const passthrough = z.object({ a: z.string() }).passthrough();
  assert.deepEqual(toToolJsonSchema(passthrough).additionalProperties, {});
  assert.deepEqual(passthrough.parse({ a: "x", extra: 1 }), { a: "x", extra: 1 });
  assert.deepEqual(toToolJsonSchema(z.object({ a: z.string() }).catchall(z.number())).additionalProperties, { type: "number" });
  const transformed = z.object({ text: z.string().transform((value) => value.length) });
  assert.deepEqual(property(toToolJsonSchema(transformed), "text"), { type: "string" });
  assert.deepEqual(transformed.parse({ text: "abc" }), { text: 3 });
});

test("canonical preprocess types, defaults, bounds and integer nullable branches remain advertised", () => {
  assert.equal(property(tools.BashInputJsonSchema, "timeout").type, "number");
  assert.equal(property(tools.BashInputJsonSchema, "run_in_background").type, "boolean");
  assert.equal(property(tools.EditInputJsonSchema, "replace_all").default, false);
  assert.deepEqual(property(tools.ListWorkflowRunsInputJsonSchema, "limit"), {
    type: "integer", minimum: 1, maximum: 50, default: 20,
    description: "Maximum number of runs to return (1-50, default 20). Most recently updated runs come first.",
  });
  assert.deepEqual(property(tools.RemoteExecOutputJsonSchema, "exit_code"), { oneOf: [{ type: "integer" }, { type: "null" }] });
  const integer = contractInteger().min(-10).max(2 ** 54);
  assert.deepEqual(toToolJsonSchema(integer), { type: "integer", minimum: -10, maximum: 2 ** 54, $schema: tools.TOOL_JSON_SCHEMA_VERSION });
  assert.equal(integer.parse(2 ** 54), 2 ** 54);
});

test("unsupported JSON types and cycles fail conversion instead of weakening the boundary", () => {
  for (const schema of [z.date(), z.map(z.string(), z.string()), z.function(), z.preprocess((value) => value, z.date())]) {
    assert.throws(() => toToolJsonSchema(schema));
  }
  const recursive: z.ZodType = z.lazy(() => z.object({ next: recursive.optional() }));
  assert.throws(() => toToolJsonSchema(recursive));
});


test("public union projection preserves overlapping branches and compact duplicate alternatives", () => {
  const overlap = toToolJsonSchema(z.union([z.number(), contractInteger()]));
  assert.deepEqual(overlap.oneOf, [{ type: "number" }, { type: "integer" }]);
  assert.equal(validateJsonSchemaValue(1, overlap).valid, false);
  assert.equal(validateJsonSchemaValue(0.5, overlap).valid, true);
  const mixed = toToolJsonSchema(z.union([z.number(), contractInteger(), z.string()]));
  assert.equal(validateJsonSchemaValue(1, mixed).valid, false);
  assert.equal(validateJsonSchemaValue("one", mixed).valid, true);
  assert.equal(validateJsonSchemaValue(1, toToolJsonSchema(z.union([z.number(), z.number()]))).valid, true);
  assert.deepEqual(toToolJsonSchema(z.union([z.number(), z.string()])).type, ["number", "string"]);
  const duplicateLiteral = toToolJsonSchema(z.union([z.literal("a"), z.literal("a")]));
  assert.deepEqual(duplicateLiteral.enum, ["a"]);
  assert.equal(validateJsonSchemaValue("a", duplicateLiteral).valid, true);
  const duplicateEnums = toToolJsonSchema(z.union([z.enum(["a", "b"]), z.enum(["b", "c"])]));
  assert.deepEqual(duplicateEnums.enum, ["a", "b", "c"]);
  assert.equal(validateJsonSchemaValue("b", duplicateEnums).valid, true);
  const optional = toToolJsonSchema(z.union([z.number().optional(), z.number()]));
  assert.deepEqual(optional.oneOf, [{ oneOf: [{ not: {} }, { type: "number" }] }, { type: "number" }]);
  assert.equal(validateJsonSchemaValue(1, optional).valid, true);
});

test("lazy provider schemas build once on first use and behave as the eager projection", () => {
  const runtime = z.object({ path: z.string().describe("File path"), limit: contractInteger().min(1).optional() });
  const eager = toToolJsonSchema(runtime);
  let builds = 0;
  const lazy = lazyJsonSchema(() => {
    builds += 1;
    return toToolJsonSchema(runtime);
  });
  assert.equal(builds, 0);
  assert.equal(JSON.stringify(lazy), JSON.stringify(eager));
  assert.deepEqual({ ...lazy }, eager);
  assert.deepEqual(Object.keys(lazy), Object.keys(eager));
  assert.equal("properties" in lazy, true);
  assert.equal(builds, 1);
  lazy.description = "changed";
  assert.equal(lazy.description, "changed");
  assert.equal(JSON.stringify(lazyToolJsonSchema(runtime)), JSON.stringify(eager));
  let attempts = 0;
  const failing = lazyJsonSchema(() => {
    attempts += 1;
    if (attempts === 1) throw new Error("first projection fails");
    return { type: "object" };
  });
  assert.throws(() => failing.type, /first projection fails/);
  assert.equal(failing.type, "object");
  const frozen = Object.freeze(lazyToolJsonSchema(runtime));
  assert.equal(Object.isFrozen(frozen), true);
  assert.equal(JSON.stringify(frozen), JSON.stringify(eager));
  // The plain object behind a lazy schema is what may be cloned (model requests carry it).
  const listed = lazyToolJsonSchema(runtime);
  const plain = plainJsonSchema(listed);
  assert.equal(JSON.stringify(structuredClone(plain)), JSON.stringify(eager));
  assert.throws(() => structuredClone(listed));
  assert.equal(plainJsonSchema(eager), eager);
  assert.equal(plainJsonSchema(undefined), undefined);
  listed.title = "shared";
  assert.equal(plain.title, "shared");
  // Unrepresentable schemas still fail, at first use instead of module load.
  const deferred = lazyToolJsonSchema(z.date());
  assert.throws(() => JSON.stringify(deferred));
});
