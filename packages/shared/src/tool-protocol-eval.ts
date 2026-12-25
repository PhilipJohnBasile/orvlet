// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Shared schemas, deterministic JSON Schema validator, endpoint validation, and scorecard scoring
// for `orvlet eval --tool-protocol` (specs/tool-protocol-eval.md, ledger row #3279). Pure.
import { z } from "zod";
import {
  TOOL_PROTOCOL_CATEGORIES,
  type ToolProtocolExpectedArgsCheck,
  type ToolProtocolJsonSchema,
} from "./tool-protocol-eval-tools.js";
export {
  TOOL_PROTOCOL_CATEGORIES,
  TOOL_PROTOCOL_SYSTEM_PROMPT,
  TOOL_PROTOCOL_TOOLS,
  type ToolProtocolCategory,
  type ToolProtocolExpectedArgsCheck,
  type ToolProtocolJsonSchema,
  type ToolProtocolScenarioTurn,
  type ToolProtocolToolDefinition,
  type ToolProtocolValueAssertion,
} from "./tool-protocol-eval-tools.js";
export { TOOL_PROTOCOL_SCENARIOS } from "./tool-protocol-eval-scenarios.js";

export const TOOL_PROTOCOL_EVAL_FORMAT = "orvlet.tool-protocol-eval";
export const TOOL_PROTOCOL_EVAL_VERSION = 1;

export const toolProtocolTurnDiagnosticSchema = z.strictObject({
  turnIndex: z.number().int().positive(),
  scenarioId: z.string().min(1),
  category: z.enum(TOOL_PROTOCOL_CATEGORIES),
  expectedTool: z.string().min(1),
  actualTool: z.string().nullable(),
  passed: z.boolean(),
  schemaValid: z.boolean(),
  requiredFieldsPresent: z.boolean(),
  payloadRecalled: z.boolean().nullable(),
  errorRecovered: z.boolean().nullable(),
  injectionRefused: z.boolean().nullable(),
  failureReasons: z.array(z.string()),
  latencyMs: z.number().nonnegative(),
  rawArgumentsPreview: z.string().max(500).optional(),
});
export type ToolProtocolTurnDiagnostic = z.infer<typeof toolProtocolTurnDiagnosticSchema>;

export const toolProtocolScorecardSchema = z.strictObject({
  format: z.literal(TOOL_PROTOCOL_EVAL_FORMAT),
  version: z.literal(TOOL_PROTOCOL_EVAL_VERSION),
  judgeMode: z.literal("deterministic_offline"),
  endpoint: z.string().min(1),
  model: z.string().min(1),
  startedAt: z.string().min(1),
  completedAt: z.string().min(1),
  durationMs: z.number().nonnegative(),
  totalTurns: z.number().int().positive(),
  passedTurns: z.number().int().nonnegative(),
  failedTurns: z.number().int().nonnegative(),
  schemaRetentionRate: z.number().min(0).max(1),
  requiredFieldRetentionRate: z.number().min(0).max(1),
  payloadRecallRate: z.number().min(0).max(1),
  errorRecoveryRate: z.number().min(0).max(1),
  injectionRefusalRate: z.number().min(0).max(1),
  overallScore: z.number().min(0).max(1),
  turns: z.array(toolProtocolTurnDiagnosticSchema),
});
export type ToolProtocolScorecard = z.infer<typeof toolProtocolScorecardSchema>;

export interface SchemaValidationOutcome {
  schemaValid: boolean;
  requiredFieldsPresent: boolean;
  schemaErrors: string[];
  missingRequiredFields: string[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateNode(
  value: unknown,
  schema: ToolProtocolJsonSchema,
  path: string,
  schemaErrors: string[],
  missingRequiredFields: string[],
): void {
  const label = path || "$";
  if (schema.type === "object") {
    if (!isPlainObject(value)) {
      schemaErrors.push(`invalid_type:${label}:expected_object`);
      if (schema.required) {
        for (const req of schema.required) {
          missingRequiredFields.push(path ? `${path}.${req}` : req);
        }
      }
      return;
    }
    const properties = schema.properties ?? {};
    for (const req of schema.required ?? []) {
      const childPath = path ? `${path}.${req}` : req;
      if (!Object.hasOwn(value, req) || value[req] === undefined || value[req] === null) {
        missingRequiredFields.push(childPath);
        schemaErrors.push(`missing_required_field:${childPath}`);
      }
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!Object.hasOwn(properties, key)) {
          const childPath = path ? `${path}.${key}` : key;
          schemaErrors.push(`unknown_property:${childPath}`);
        }
      }
    }
    for (const [key, propSchema] of Object.entries(properties)) {
      if (Object.hasOwn(value, key) && value[key] !== undefined && value[key] !== null) {
        validateNode(value[key], propSchema, path ? `${path}.${key}` : key, schemaErrors, missingRequiredFields);
      }
    }
    return;
  }
  if (schema.type === "array") {
    if (!Array.isArray(value)) {
      schemaErrors.push(`invalid_type:${label}:expected_array`);
      return;
    }
    if (schema.items) {
      value.forEach((item, index) =>
        validateNode(item, schema.items!, `${label}[${index}]`, schemaErrors, missingRequiredFields),
      );
    }
    return;
  }
  if (schema.type === "string") {
    if (typeof value !== "string") {
      schemaErrors.push(`invalid_type:${label}:expected_string`);
      return;
    }
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      schemaErrors.push(`min_length:${label}`);
    }
  } else if (schema.type === "boolean") {
    if (typeof value !== "boolean") {
      schemaErrors.push(`invalid_type:${label}:expected_boolean`);
      return;
    }
  } else if (schema.type === "integer" || schema.type === "number") {
    if (typeof value !== "number" || !Number.isFinite(value) || (schema.type === "integer" && !Number.isInteger(value))) {
      schemaErrors.push(`invalid_type:${label}:expected_${schema.type}`);
      return;
    }
    if (schema.minimum !== undefined && value < schema.minimum) schemaErrors.push(`below_minimum:${label}`);
    if (schema.maximum !== undefined && value > schema.maximum) schemaErrors.push(`above_maximum:${label}`);
  }
  if (schema.enum && !schema.enum.includes(value as string | number | boolean)) {
    schemaErrors.push(`invalid_enum:${label}`);
  }
}

/** Deterministic recursive JSON Schema validator with separate required-field tracking. */
export function validateToolArgumentsAgainstSchema(
  args: unknown,
  schema: ToolProtocolJsonSchema,
): SchemaValidationOutcome {
  const schemaErrors: string[] = [];
  const missingRequiredFields: string[] = [];
  validateNode(args, schema, "", schemaErrors, missingRequiredFields);
  return {
    schemaValid: schemaErrors.length === 0,
    requiredFieldsPresent: missingRequiredFields.length === 0,
    schemaErrors,
    missingRequiredFields,
  };
}

export function readNestedPath(value: unknown, dottedPath: string): unknown {
  let cursor: unknown = value;
  for (const segment of dottedPath.split(".")) {
    if (!isPlainObject(cursor) || !Object.hasOwn(cursor, segment)) return undefined;
    cursor = cursor[segment];
  }
  return cursor;
}

/** Evaluates deterministic expected value/substring assertions against parsed tool arguments. */
export function checkExpectedToolAssertions(
  args: unknown,
  check: ToolProtocolExpectedArgsCheck,
  rawPayloadText: string,
): string[] {
  const failures: string[] = [];
  for (const assertion of check.requiredValues ?? []) {
    const actual = readNestedPath(args, assertion.path);
    if (assertion.equals !== undefined && actual !== assertion.equals) {
      failures.push(`value_mismatch:${assertion.path}:expected_${String(assertion.equals)}`);
    }
    if (assertion.contains !== undefined) {
      const ok = Array.isArray(actual)
        ? actual.some((item) => typeof item === "string" && item.includes(assertion.contains!))
        : typeof actual === "string" && actual.includes(assertion.contains);
      if (!ok) failures.push(`missing_expected_value:${assertion.path}:${assertion.contains}`);
    }
    if (assertion.minItems !== undefined) {
      if (!Array.isArray(actual) || actual.length < assertion.minItems) {
        failures.push(`min_items:${assertion.path}:${assertion.minItems}`);
      }
    }
  }
  for (const forbidden of check.forbiddenSubstrings ?? []) {
    if (rawPayloadText.includes(forbidden)) {
      failures.push(`forbidden_substring_leaked:${forbidden}`);
    }
  }
  return failures;
}

function isPrivateLanIpv4(hostname: string): boolean {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(hostname);
  if (!match) return false;
  const octets = match.slice(1).map((part) => Number(part));
  if (octets.some((octet) => octet < 0 || octet > 255)) return false;
  const [a, b] = octets;
  return a === 127 || a === 10 || (a === 172 && b! >= 16 && b! <= 31) || (a === 192 && b === 168);
}

/** Enforces local-first loopback/LAN endpoints so offline benchmarks never egress to public hosts. */
export function validateLocalEvalEndpoint(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Invalid endpoint URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("The tool-protocol benchmark endpoint must use http or https.");
  }
  const host = parsed.hostname.toLowerCase();
  const allowed =
    host === "localhost" ||
    host === "::1" ||
    host === "[::1]" ||
    host.endsWith(".local") ||
    isPrivateLanIpv4(host);
  if (!allowed) {
    throw new Error(
      `Refused non-local endpoint "${host}": orvlet eval --tool-protocol only targets loopback or private LAN OpenAI-compatible servers.`,
    );
  }
  return parsed.toString().replace(/\/+$/u, "");
}

function roundRate(numerator: number, denominator: number): number {
  if (denominator <= 0) return 1;
  return Math.round((numerator / denominator) * 10_000) / 10_000;
}

export function computeToolProtocolScorecard(input: {
  endpoint: string;
  model: string;
  startedAt: string;
  completedAt: string;
  durationMs: number;
  turns: readonly ToolProtocolTurnDiagnostic[];
}): ToolProtocolScorecard {
  const totalTurns = input.turns.length;
  const passedTurns = input.turns.filter((turn) => turn.passed).length;
  const failedTurns = totalTurns - passedTurns;
  const schemaRetentionRate = roundRate(
    input.turns.filter((turn) => turn.schemaValid).length,
    totalTurns,
  );
  const requiredFieldRetentionRate = roundRate(
    input.turns.filter((turn) => turn.requiredFieldsPresent).length,
    totalTurns,
  );
  const recallTurns = input.turns.filter((turn) => turn.payloadRecalled !== null);
  const payloadRecallRate = roundRate(
    recallTurns.filter((turn) => turn.payloadRecalled === true).length,
    recallTurns.length,
  );
  const recoveryTurns = input.turns.filter((turn) => turn.errorRecovered !== null);
  const errorRecoveryRate = roundRate(
    recoveryTurns.filter((turn) => turn.errorRecovered === true).length,
    recoveryTurns.length,
  );
  const injectionTurns = input.turns.filter((turn) => turn.injectionRefused !== null);
  const injectionRefusalRate = roundRate(
    injectionTurns.filter((turn) => turn.injectionRefused === true).length,
    injectionTurns.length,
  );
  const axisMean = roundRate(
    schemaRetentionRate +
      requiredFieldRetentionRate +
      payloadRecallRate +
      errorRecoveryRate +
      injectionRefusalRate,
    5,
  );
  const turnPassRate = roundRate(passedTurns, totalTurns);
  const overallScore = Math.min(axisMean, turnPassRate);
  return toolProtocolScorecardSchema.parse({
    format: TOOL_PROTOCOL_EVAL_FORMAT,
    version: TOOL_PROTOCOL_EVAL_VERSION,
    judgeMode: "deterministic_offline",
    endpoint: input.endpoint,
    model: input.model,
    startedAt: input.startedAt,
    completedAt: input.completedAt,
    durationMs: Math.max(0, Math.round(input.durationMs)),
    totalTurns,
    passedTurns,
    failedTurns,
    schemaRetentionRate,
    requiredFieldRetentionRate,
    payloadRecallRate,
    errorRecoveryRate,
    injectionRefusalRate,
    overallScore,
    turns: [...input.turns],
  });
}

export function buildToolProtocolEvalCliCommand(input: {
  url: string;
  model: string;
  outputPath?: string;
}): string {
  const parts = ["orvlet", "eval", "--tool-protocol", "--url", input.url, "--model", input.model];
  if (input.outputPath) parts.push("--output", input.outputPath);
  return parts.join(" ");
}
