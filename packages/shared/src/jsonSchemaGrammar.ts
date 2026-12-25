// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// JSON Schema compilation and validation for candidate model outputs
// (specs/json-schema-grammars.md, ledger row 1096). Token-level constrained decoding is
// owned by the Orvlet Engine; this pure module judges finished or still-arriving JSON text
// against a schema and reports exact character offsets. A schema keyword this module cannot
// honor exactly is refused by name at compile time, never silently ignored.

import { parseJson, ParseFailure } from "./jsonValueParser.js";
import type { JsonValue, ValueNode } from "./jsonValueParser.js";

export interface JsonSchemaIssue {
  /** JSON path of the offending value, for example `$.a[0]`. */
  path: string;
  /** Character offset of the offending value in the validated text. */
  offset: number;
  message: string;
}

export interface JsonTextValidation {
  valid: boolean;
  issues: JsonSchemaIssue[];
}

const SUPPORTED_KEYWORDS = new Set([
  "type",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "minItems",
  "maxItems",
  "minLength",
  "maxLength",
  "pattern",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "enum",
  "const",
  "anyOf",
  "oneOf",
  "allOf",
  "$defs",
  "definitions",
  "$ref",
  "title",
  "description",
  "default",
  "examples",
]);

const SCHEMA_TYPES = new Set(["object", "array", "string", "number", "integer", "boolean", "null"]);

/** A schema checked by `compileJsonSchema`; pass it to `validateJsonText`. */
export interface CompiledJsonSchema {
  readonly root: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function compileError(message: string): Error {
  return new Error(`jsonSchemaGrammar: ${message}`);
}

function checkSchema(schema: unknown, where: string): void {
  if (schema === true || schema === false) return;
  if (!isRecord(schema)) throw compileError(`${where} must be a schema object or a boolean.`);
  for (const key of Object.keys(schema)) {
    if (!SUPPORTED_KEYWORDS.has(key)) {
      throw compileError(
        `the keyword '${key}' at ${where} is not supported; it is refused rather than ignored.`,
      );
    }
  }
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (types.length === 0 || types.some((t) => typeof t !== "string" || !SCHEMA_TYPES.has(t))) {
      throw compileError(`${where}.type must name JSON types (${[...SCHEMA_TYPES].join(", ")}).`);
    }
  }
  if (schema.$ref !== undefined) {
    if (typeof schema.$ref !== "string" || !schema.$ref.startsWith("#")) {
      throw compileError(
        `${where}.$ref must be a local reference ('#', '#/$defs/…' or '#/definitions/…').`,
      );
    }
  }
  if (schema.pattern !== undefined) {
    if (typeof schema.pattern !== "string")
      throw compileError(`${where}.pattern must be a string.`);
    try {
      new RegExp(schema.pattern);
    } catch {
      throw compileError(`${where}.pattern is not a valid regular expression.`);
    }
  }
  for (const key of ["minLength", "maxLength", "minItems", "maxItems"]) {
    const value = schema[key];
    if (value !== undefined && (!Number.isInteger(value) || (value as number) < 0)) {
      throw compileError(`${where}.${key} must be a non-negative integer.`);
    }
  }
  for (const key of ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf"]) {
    const value = schema[key];
    if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value))) {
      throw compileError(`${where}.${key} must be a finite number.`);
    }
  }
  if (schema.multipleOf !== undefined && (schema.multipleOf as number) <= 0) {
    throw compileError(`${where}.multipleOf must be greater than zero.`);
  }
  if (
    schema.required !== undefined &&
    (!Array.isArray(schema.required) || schema.required.some((v) => typeof v !== "string"))
  ) {
    throw compileError(`${where}.required must be a list of property names.`);
  }
  if (schema.enum !== undefined && (!Array.isArray(schema.enum) || schema.enum.length === 0)) {
    throw compileError(`${where}.enum must be a non-empty list.`);
  }
  if (schema.items !== undefined && Array.isArray(schema.items)) {
    throw compileError(
      `${where}.items as a list (tuple form) is not supported; use one schema for every item.`,
    );
  }
  if (isRecord(schema.properties)) {
    for (const [name, sub] of Object.entries(schema.properties))
      checkSchema(sub, `${where}.properties.${name}`);
  } else if (schema.properties !== undefined) {
    throw compileError(`${where}.properties must be an object of schemas.`);
  }
  if (
    schema.additionalProperties !== undefined &&
    typeof schema.additionalProperties !== "boolean"
  ) {
    checkSchema(schema.additionalProperties, `${where}.additionalProperties`);
  }
  if (schema.items !== undefined) checkSchema(schema.items, `${where}.items`);
  for (const key of ["anyOf", "oneOf", "allOf"]) {
    const list = schema[key];
    if (list !== undefined) {
      if (!Array.isArray(list) || list.length === 0)
        throw compileError(`${where}.${key} must be a non-empty list of schemas.`);
      list.forEach((sub, i) => checkSchema(sub, `${where}.${key}[${i}]`));
    }
  }
  for (const key of ["$defs", "definitions"]) {
    const defs = schema[key];
    if (defs !== undefined) {
      if (!isRecord(defs)) throw compileError(`${where}.${key} must be an object of schemas.`);
      for (const [name, sub] of Object.entries(defs)) checkSchema(sub, `${where}.${key}.${name}`);
    }
  }
}

/** Check a JSON Schema and return it ready for `validateJsonText`. Throws naming any problem. */
export function compileJsonSchema(schema: unknown): CompiledJsonSchema {
  checkSchema(schema, "schema");
  return { root: schema };
}

// MARK: Schema validation over the parsed tree

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((v, idx) => deepEqual(v, b[idx]))
    );
  }
  const keys = Object.keys(a as Record<string, unknown>);
  return (
    keys.length === Object.keys(b as Record<string, unknown>).length &&
    keys.every((k) =>
      deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]),
    )
  );
}

function typeOf(value: JsonValue): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}

function resolveRef(root: unknown, ref: string): unknown {
  if (ref === "#") return root;
  const parts = ref
    .slice(2)
    .split("/")
    .map((p) => p.replace(/~1/g, "/").replace(/~0/g, "~"));
  let current: unknown = root;
  for (const part of parts) {
    if (!isRecord(current) || !(part in current))
      throw compileError(`the local reference '${ref}' does not resolve.`);
    current = current[part];
  }
  return current;
}

function validateNode(
  schema: unknown,
  node: ValueNode,
  path: string,
  root: unknown,
  issues: JsonSchemaIssue[],
  active: Set<string>,
): void {
  if (schema === true) return;
  if (schema === false) {
    issues.push({
      path,
      offset: node.start,
      message: "no value is allowed here (the schema is false)",
    });
    return;
  }
  if (!isRecord(schema)) return;
  if (typeof schema.$ref === "string") {
    const target = resolveRef(root, schema.$ref);
    const key = `${node.start}:${schema.$ref}`;
    if (active.has(key)) {
      issues.push({
        path,
        offset: node.start,
        message: `the reference '${schema.$ref}' does not descend into the value`,
      });
      return;
    }
    active.add(key);
    validateNode(target, node, path, root, issues, active);
    active.delete(key);
    return;
  }
  const value = node.value;
  const complain = (message: string, offset = node.start, at = path): void => {
    issues.push({ path: at, offset, message });
  };
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const actual = typeOf(value);
    if (!types.some((t) => t === actual || (t === "number" && actual === "integer"))) {
      complain(`expected ${types.join(" or ")}, got ${actual}`);
      return;
    }
  }
  if (schema.const !== undefined && !deepEqual(value, schema.const))
    complain("the value differs from the schema's const");
  if (Array.isArray(schema.enum) && !schema.enum.some((v) => deepEqual(value, v)))
    complain("the value is not one of the schema's enum values");
  if (typeof value === "string") {
    const length = [...value].length;
    if (typeof schema.minLength === "number" && length < schema.minLength)
      complain(`the string is shorter than minLength ${schema.minLength}`);
    if (typeof schema.maxLength === "number" && length > schema.maxLength)
      complain(`the string is longer than maxLength ${schema.maxLength}`);
    if (typeof schema.pattern === "string" && !new RegExp(schema.pattern).test(value))
      complain(`the string does not match the pattern ${schema.pattern}`);
  }
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum)
      complain(`the number is below the minimum ${schema.minimum}`);
    if (typeof schema.maximum === "number" && value > schema.maximum)
      complain(`the number is above the maximum ${schema.maximum}`);
    if (typeof schema.exclusiveMinimum === "number" && value <= schema.exclusiveMinimum)
      complain(`the number is not above the exclusive minimum ${schema.exclusiveMinimum}`);
    if (typeof schema.exclusiveMaximum === "number" && value >= schema.exclusiveMaximum)
      complain(`the number is not below the exclusive maximum ${schema.exclusiveMaximum}`);
    if (typeof schema.multipleOf === "number") {
      const quotient = value / schema.multipleOf;
      if (Math.abs(quotient - Math.round(quotient)) > 1e-9 * Math.max(1, Math.abs(quotient)))
        complain(`the number is not a multiple of ${schema.multipleOf}`);
    }
  }
  if (Array.isArray(value) && node.items) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems)
      complain(`the array has fewer than minItems ${schema.minItems} items`);
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems)
      complain(`the array has more than maxItems ${schema.maxItems} items`);
    if (schema.items !== undefined) {
      node.items.forEach((item, idx) =>
        validateNode(schema.items, item, `${path}[${idx}]`, root, issues, active),
      );
    }
  }
  if (isRecord(value) && node.entries) {
    const properties = isRecord(schema.properties) ? schema.properties : {};
    if (Array.isArray(schema.required)) {
      for (const name of schema.required) {
        if (typeof name === "string" && !(name in value))
          complain(`the required property '${name}' is missing`);
      }
    }
    for (const entry of node.entries) {
      const childPath = `${path}.${entry.key}`;
      if (entry.key in properties)
        validateNode(properties[entry.key], entry.node, childPath, root, issues, active);
      else if (schema.additionalProperties === false)
        complain(`the property '${entry.key}' is not allowed here`, entry.keyStart, childPath);
      else if (schema.additionalProperties !== undefined && schema.additionalProperties !== true) {
        validateNode(schema.additionalProperties, entry.node, childPath, root, issues, active);
      }
    }
  }
  const matches = (sub: unknown): boolean => {
    const inner: JsonSchemaIssue[] = [];
    validateNode(sub, node, path, root, inner, new Set(active));
    return inner.length === 0;
  };
  if (Array.isArray(schema.allOf))
    schema.allOf.forEach((sub) => validateNode(sub, node, path, root, issues, active));
  if (Array.isArray(schema.anyOf) && !schema.anyOf.some(matches))
    complain("the value matches none of the schema's anyOf alternatives");
  if (Array.isArray(schema.oneOf)) {
    const count = schema.oneOf.filter(matches).length;
    if (count !== 1)
      complain(
        `the value must match exactly one of the schema's oneOf alternatives (it matches ${count})`,
      );
  }
}

/** Validate a complete JSON document against a compiled schema. */
export function validateJsonText(compiled: CompiledJsonSchema, text: string): JsonTextValidation {
  let root: ValueNode;
  try {
    root = parseJson(text);
  } catch (error) {
    if (error instanceof ParseFailure) {
      return {
        valid: false,
        issues: [
          { path: "$", offset: error.offset, message: `not JSON: expected ${error.expected}` },
        ],
      };
    }
    throw error;
  }
  const issues: JsonSchemaIssue[] = [];
  validateNode(compiled.root, root, "$", compiled.root, issues, new Set());
  return { valid: issues.length === 0, issues };
}

export { checkJsonPrefix } from "./jsonTextPrefix.js";
export type { JsonPrefixCheck } from "./jsonTextPrefix.js";
