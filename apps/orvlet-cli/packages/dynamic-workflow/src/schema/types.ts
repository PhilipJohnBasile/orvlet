/**
 * Shared vocabulary for the schema subsystem: the subset of JSON Schema types we emit, plus the scanner
 * violation model. The {@link JsonSchema} here is not general JSON Schema—it is
 * exactly the set of keywords that {@link synthesizeAskSchemas} produces, and the scanner understands only this subset.
 */

/** Any valid JSON value. All values appearing in const/enum/default are represented by it. */
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

/** The basic type labels we emit for JSON Schema. `integer` is supported by the scanner but not initially produced by the synthesis side. */
export type JsonSchemaType =
  | "string"
  | "number"
  | "integer"
  | "boolean"
  | "null"
  | "array"
  | "object";

/**
 * The JSON Schema fields we emit are an optional keyword combination: a given schema will only use
 * some of the forms relevant to it (for example, an object schema uses properties/required/additionalProperties,
 * while a union uses enum or anyOf). The scanner only handles the keywords that appear here.
 */
export interface JsonSchema {
  // The structure
  type?: JsonSchemaType | JsonSchemaType[];
  const?: JsonValue;
  enum?: JsonValue[];
  anyOf?: JsonSchema[];
  // object
  properties?: Record<string, JsonSchema>;
  required?: string[];
  additionalProperties?: boolean | JsonSchema;
  // array / tuple
  items?: JsonSchema;
  prefixItems?: JsonSchema[];
  minItems?: number;
  maxItems?: number;
  // string restrictions
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  format?: string;
  // number restrictions
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
  // Notes
  description?: string;
  default?: JsonValue;
  // Reference types: reference and definition tables
  $ref?: string;
  $defs?: Record<string, JsonSchema>;
}

/**
 * The scanner produces a single-line violation designed to be directly consumed when repairing tool_result: one line containing
 * the JSON path, the expectation (expected), and the actual value (got).
 */
export interface Violation {
  /** The JSON path of the violation, e.g. `$`, `$.foo`, `$.items[0]`. */
  path: string;
  /** A brief description of the expected value. */
  expected: string;
  /** A brief description of the value actually received. */
  got: string;
}

/** Synthetic side-diagnostic code. 9001 is already taken by the facade-siting occupation rules (see analysis/sites.ts). */
export const SCHEMA_DIAGNOSTIC_CODE = 9002;

/**
 * Maximum number of union members. Above that is considered a "pathological width" union and diagnosed at the ask site.
 *
 * take 100: it can contain a reasonable count (state code, state code and other common values are much lower than this), and it can block
 * clearly uncontrolled type situations. At the same time, it applies to the number of members of literal unions (→ enum) and general unions (→ anyOf).
 *
 * The reality triggering it is usually not a handwritten giant union, but checker type forms (template
 * literal type) instantiations — for example `` `${Dir}-${Size}` `` will be made up of all combinations
 * in a literal-number union; crossing several dimensions will explode.
 */
export const MAX_UNION_MEMBERS = 100;
