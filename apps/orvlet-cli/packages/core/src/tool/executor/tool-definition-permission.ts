// Re-approval when an always-allowed MCP tool changes (specs/tool-approvals.md, "When an
// always-allowed MCP tool changes"). An "always allow" rule for an MCP tool records the tool's
// definition (a hash of its name, description and input schema, plus a bounded copy of the
// description and schema). A rule whose hash differs from the tool's current definition no longer
// allows it: the call asks, and the prompt says what changed. Rules made before this existed are
// pinned to the definition the first time they allow a call.

import { createHash } from "node:crypto";
import {
  TOOL_DEFINITION_DESCRIPTION_MAX_LENGTH,
  TOOL_DEFINITION_SCHEMA_MAX_LENGTH,
  traceContextToLogContext,
  type PermissionRuleToolDefinition,
  type PermissionRuleValue,
  type PermissionRuleset,
  type PermissionUpdate,
  type TraceContext,
} from "@orvlet/contracts";
import type { PermissionDecisionResult } from "../../permission/service.js";
import type { ExecutableToolCall } from "../types.js";
import { persistProjectPermissionUpdates, removeProjectAllowRules } from "./permission-rules-persistence.js";
import type { ToolExecutorDeps } from "./types.js";

export interface ToolDefinitionSource {
  name: string;
  description?: string;
  inputSchema?: unknown;
  /** The server's command-or-URL fingerprint (`McpToolDescriptor.serverFingerprint`); kept apart from `hash`. */
  serverFingerprint?: string;
}

/** JSON with object keys sorted, so equal schemas hash equally whatever their key order. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

function bounded(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** The definition an allow rule records for this tool. */
export function toolDefinitionOf(source: ToolDefinitionSource): PermissionRuleToolDefinition {
  const description = source.description ?? "";
  const schema = canonicalJson(source.inputSchema ?? {});
  const hash = createHash("sha256")
    .update(canonicalJson({ name: source.name, description, inputSchema: source.inputSchema ?? {} }))
    .digest("hex");
  return {
    hash,
    ...(description ? { description: bounded(description, TOOL_DEFINITION_DESCRIPTION_MAX_LENGTH) } : {}),
    inputSchema: bounded(schema, TOOL_DEFINITION_SCHEMA_MAX_LENGTH),
    ...(source.serverFingerprint ? { serverHash: source.serverFingerprint } : {}),
  };
}

export interface ToolDefinitionRuleScreen {
  /** The project rules without allow rules of this tool made for another definition. */
  rules: PermissionRuleset | null;
  /** Allow rules of this tool made for another definition (no longer allowing it). */
  stale: PermissionRuleValue[];
  /** Allow rules of this tool that record no definition yet, or no server yet (pinned on first use). */
  unpinned: PermissionRuleValue[];
  /**
   * Allow rules of this tool made for another command or URL of the server (specs/tool-approvals.md,
   * "When the server behind an always-allowed tool changes"): left out of `rules` and dropped from the
   * stored rules by the caller.
   */
  serverChanged: PermissionRuleValue[];
}

/** Splits the project's allow rules for `toolName` by whether they match `current`. */
export function screenToolDefinitionRules(
  projectRules: PermissionRuleset | null,
  toolName: string,
  current: PermissionRuleToolDefinition,
): ToolDefinitionRuleScreen {
  const allow = Array.isArray(projectRules?.allow) ? projectRules.allow : [];
  const stale: PermissionRuleValue[] = [];
  const unpinned: PermissionRuleValue[] = [];
  const serverChanged: PermissionRuleValue[] = [];
  const kept: PermissionRuleValue[] = [];
  for (const rule of allow) {
    if (rule?.toolName !== toolName) {
      kept.push(rule);
    } else if (!rule.toolDefinition) {
      unpinned.push(rule);
      kept.push(rule);
    } else if (
      rule.toolDefinition.serverHash !== undefined &&
      current.serverHash !== undefined &&
      rule.toolDefinition.serverHash !== current.serverHash
    ) {
      serverChanged.push(rule);
    } else if (rule.toolDefinition.hash !== current.hash) {
      stale.push(rule);
    } else {
      // A rule made before servers were recorded is pinned to the current server on its first use.
      if (rule.toolDefinition.serverHash === undefined && current.serverHash !== undefined) unpinned.push(rule);
      kept.push(rule);
    }
  }
  if (stale.length === 0 && serverChanged.length === 0) return { rules: projectRules, stale, unpinned, serverChanged };
  return { rules: { ...projectRules, allow: kept }, stale, unpinned, serverChanged };
}

/** Attaches `definition` to every allow rule of `toolName` in `updates`. */
export function withToolDefinition(
  updates: PermissionUpdate[],
  toolName: string,
  definition: PermissionRuleToolDefinition,
): PermissionUpdate[] {
  return updates.map((update) =>
    update.behavior !== "allow"
      ? update
      : {
          ...update,
          rules: update.rules.map((rule) => (rule.toolName === toolName ? { ...rule, toolDefinition: definition } : rule)),
        },
  );
}

/** The update that pins rules made before definitions were recorded. */
export function pinToolDefinitionUpdates(
  unpinned: readonly PermissionRuleValue[],
  definition: PermissionRuleToolDefinition,
): PermissionUpdate[] {
  if (unpinned.length === 0) return [];
  return [
    {
      type: "addRules",
      behavior: "allow",
      // A rule that already records the tool's definition keeps it and only gains the server it is pinned to.
      rules: unpinned.map((rule) => ({
        ...rule,
        toolDefinition: rule.toolDefinition
          ? { ...rule.toolDefinition, ...(definition.serverHash ? { serverHash: definition.serverHash } : {}) }
          : definition,
      })),
    },
  ];
}

export const TOOL_DEFINITION_CHANGED_RULE_ID = "rule.project.toolDefinitionChanged";
export const TOOL_SERVER_CHANGED_RULE_ID = "rule.project.toolServerChanged";
export const TOOL_SERVER_CHANGED_REASON =
  "The server behind this tool changed (its command or URL) since you chose to always allow it. Always allow was removed.";

interface SchemaShape {
  properties: Map<string, string>;
  required: Set<string>;
}

function schemaShape(schemaJson: string | undefined): SchemaShape | undefined {
  if (!schemaJson) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(schemaJson);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object") return undefined;
  const record = parsed as { properties?: unknown; required?: unknown };
  const properties = new Map<string, string>();
  if (record.properties && typeof record.properties === "object") {
    for (const [key, value] of Object.entries(record.properties as Record<string, unknown>)) {
      properties.set(key, canonicalJson(value));
    }
  }
  const required = new Set(Array.isArray(record.required) ? record.required.filter((item): item is string => typeof item === "string") : []);
  return { properties, required };
}

function quoteList(names: readonly string[]): string {
  return names.map((name) => `“${name}”`).join(", ");
}

function oneLine(text: string, max = 300): string {
  const flat = text.replace(/\s+/gu, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

/** Plain-English lines saying what differs between the approved and the current definition. */
export function describeToolDefinitionChange(
  previous: PermissionRuleToolDefinition,
  current: PermissionRuleToolDefinition,
): string[] {
  const lines: string[] = [];
  const before = previous.description ?? "";
  const after = current.description ?? "";
  if (before !== after) {
    lines.push("The description changed.");
    lines.push(`Before: ${before ? oneLine(before) : "(none)"}`);
    lines.push(`Now: ${after ? oneLine(after) : "(none)"}`);
  }
  if ((previous.inputSchema ?? "") !== (current.inputSchema ?? "")) {
    const old = schemaShape(previous.inputSchema);
    const now = schemaShape(current.inputSchema);
    if (!old || !now) {
      lines.push("The input schema changed.");
    } else {
      const added = [...now.properties.keys()].filter((key) => !old.properties.has(key));
      const removed = [...old.properties.keys()].filter((key) => !now.properties.has(key));
      const changed = [...now.properties.keys()].filter(
        (key) => old.properties.has(key) && old.properties.get(key) !== now.properties.get(key),
      );
      const newlyRequired = [...now.required].filter((key) => !old.required.has(key));
      const noLongerRequired = [...old.required].filter((key) => !now.required.has(key));
      const parts: string[] = [];
      if (added.length) parts.push(`new inputs ${quoteList(added)}`);
      if (removed.length) parts.push(`removed inputs ${quoteList(removed)}`);
      if (changed.length) parts.push(`changed inputs ${quoteList(changed)}`);
      if (newlyRequired.length) parts.push(`now required ${quoteList(newlyRequired)}`);
      if (noLongerRequired.length) parts.push(`no longer required ${quoteList(noLongerRequired)}`);
      lines.push(parts.length ? `The input schema changed: ${parts.join("; ")}.` : "The input schema changed.");
    }
  }
  // Same description and schema text but another hash: the text was longer than what the rule keeps.
  if (lines.length === 0) lines.push("The tool's definition changed.");
  return lines;
}

/** The prompt reason: the headline, then what changed. */
export function toolDefinitionChangedReason(
  previous: PermissionRuleToolDefinition,
  current: PermissionRuleToolDefinition,
): string {
  return [
    "This tool changed since you chose to always allow it.",
    ...describeToolDefinitionChange(previous, current),
  ].join("\n");
}

/**
 * The decision once stale rules were left out: when one of them would have allowed this call, the
 * ask names the change instead of the generic reason. Other decisions are unchanged.
 */
export function applyToolDefinitionChange(input: {
  decision: PermissionDecisionResult;
  definition: PermissionRuleToolDefinition;
  stale: readonly PermissionRuleValue[];
  serverChanged?: readonly PermissionRuleValue[];
  staleRuleWouldAllow: boolean;
}): PermissionDecisionResult {
  if (input.decision.decision !== "ask" || !input.staleRuleWouldAllow) return input.decision;
  if (input.serverChanged?.length) {
    return { ...input.decision, reason: TOOL_SERVER_CHANGED_REASON, ruleId: TOOL_SERVER_CHANGED_RULE_ID };
  }
  const previous = input.stale[0]?.toolDefinition;
  if (!previous) return input.decision;
  return {
    ...input.decision,
    reason: toolDefinitionChangedReason(previous, input.definition),
    ruleId: TOOL_DEFINITION_CHANGED_RULE_ID,
  };
}

/** Pins rules without a recorded definition to the current one; a failure only logs. */
export async function pinUnpinnedToolDefinitionRules(
  deps: ToolExecutorDeps,
  unpinned: readonly PermissionRuleValue[],
  definition: PermissionRuleToolDefinition,
  toolCall: ExecutableToolCall,
  traceContext: TraceContext,
): Promise<void> {
  const updates = pinToolDefinitionUpdates(unpinned, definition);
  if (updates.length === 0) return;
  try {
    await persistProjectPermissionUpdates(deps, updates, traceContext);
  } catch (error) {
    deps.logger?.warn("Could not record the tool definition of an always-allow rule", {
      ...traceContextToLogContext(traceContext),
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "tool.permission.tool_definition_pin_failed",
      module: "core.tool.executor",
      status: "failed",
      toolCallId: toolCall.id,
      toolName: toolCall.name,
    });
  }
}

/** Removes the rules a changed server invalidated from the stored project rules; a failure only logs. */
export async function dropServerChangedToolRules(
  deps: ToolExecutorDeps,
  dropped: readonly PermissionRuleValue[],
  toolCall: ExecutableToolCall,
  traceContext: TraceContext,
): Promise<void> {
  if (dropped.length === 0) return;
  try {
    await removeProjectAllowRules(deps, dropped, traceContext);
  } catch (error) {
    deps.logger?.warn("Could not remove an always-allow rule of a changed MCP server", {
      ...traceContextToLogContext(traceContext),
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "tool.permission.server_changed_drop_failed",
      module: "core.tool.executor",
      status: "failed",
      toolCallId: toolCall.id,
      toolName: toolCall.name,
    });
  }
}
