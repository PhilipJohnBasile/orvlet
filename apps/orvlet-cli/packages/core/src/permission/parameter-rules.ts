// Permission rules that match a tool call's input fields (specs/approval-controls.md, "Rules on
// input fields"): `Tool(field:value)`, where value may use `*` for any characters. For example
// `Agent(model:opus*)` denies or asks about subagents that request an Opus model.

import type { PermissionRuleValue } from "@orvlet/contracts";
import { wildcardToRegExp } from "./rule-matching.js";

const PARAMETER_RULE = /^([A-Za-z_][A-Za-z0-9_]{0,63}):([\s\S]+)$/u;

/**
 * Tools whose rule patterns already use `word:` forms of their own (`Bash(npm:*)` is a command
 * prefix, `WebFetch(domain:host)` a host) or name a subject that is not an input field. A pattern
 * for them is a field rule only when the field exists in the call's input.
 */
const OWN_COLON_SYNTAX = new Set([
  "Bash",
  "RemoteExec",
  "TerminalStart",
  "TerminalWrite",
  "WebFetch",
  "ExternalDirectory",
  "SecretRead",
  "NetworkAccess",
  "AppControl",
]);

export interface ParameterRule {
  field: string;
  value: string;
}

export function parseParameterRuleContent(content: string | undefined): ParameterRule | undefined {
  const match = content ? PARAMETER_RULE.exec(content.trim()) : null;
  return match ? { field: match[1]!, value: match[2]! } : undefined;
}

function record(input: unknown): Record<string, unknown> | undefined {
  return input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : undefined;
}

/** The rule is a field rule for this call: its pattern names a field present in the input. */
export function isParameterRuleFor(rule: PermissionRuleValue, input: unknown): boolean {
  const parsed = parseParameterRuleContent(rule.ruleContent);
  if (!parsed) return false;
  const fields = record(input);
  return fields !== undefined && Object.prototype.hasOwnProperty.call(fields, parsed.field);
}

/** Whether the field rule matches the call's value (strings, numbers and booleans; `*` wildcards). */
export function parameterRuleMatches(rule: PermissionRuleValue, input: unknown): boolean {
  const parsed = parseParameterRuleContent(rule.ruleContent);
  const value = parsed ? record(input)?.[parsed.field] : undefined;
  if (!parsed || value === undefined || value === null) return false;
  if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") return false;
  return wildcardToRegExp(parsed.value).test(String(value));
}

/** The input field names a tool's JSON schema declares (`properties`), or undefined when unknown. */
export function inputSchemaFieldNames(schema: unknown): string[] | undefined {
  const properties = record(record(schema)?.properties);
  return properties ? Object.keys(properties) : undefined;
}

/**
 * Why a rule pattern cannot be saved, or undefined. Only a `field:value` pattern for a tool whose
 * fields are known (a built-in tool) and that has no colon syntax of its own is checked: the field
 * must be one of the tool's input fields.
 */
export function parameterRuleProblem(
  toolName: string,
  ruleContent: string | undefined,
  fieldsOf: (toolName: string) => readonly string[] | undefined,
): string | undefined {
  const parsed = parseParameterRuleContent(ruleContent);
  if (!parsed || OWN_COLON_SYNTAX.has(toolName)) return undefined;
  const fields = fieldsOf(toolName);
  if (!fields || fields.includes(parsed.field)) return undefined;
  return `${toolName} has no input field “${parsed.field}”. Its fields are: ${fields.join(", ")}.`;
}
