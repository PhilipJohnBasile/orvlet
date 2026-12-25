import { estimateTokens, type ModelToolContract } from "../deps.js";
import type { ContextUsageBreakdownItem } from "@orvlet/contracts";
import { stringifyForEstimation, parseMcpToolName } from "../helpers/index.js";
import { skillLoadState } from "./skill-loading.js";
import type {
  RunModelTextRequestOptions,
  ContextUsageConfidence,
  ContextUsageMetric,
  ContextUsageCategory,
  ContextUsageToolDetail,
  ContextUsageSkillDetail,
  ContextUsageMessageRoleBreakdown,
} from "../types.js";
import type { AgentRuntimeInternal } from "../internal.js";

type ContextUsageBreakdownSource = ContextUsageCategory["source"];

const CONTEXT_USAGE_BREAKDOWN_SOURCES = new Set<ContextUsageBreakdownSource>([
  "system_prompt",
  "meta_user_context",
  "skills",
  "tool_prompt",
  "system_tool_schemas",
  "mcp_tool_schemas",
  "messages",
  "instructions",
  "memory",
]);

/** Sections that are instructions (AGENTS.md and the like) for `/context` (specs/context-and-doctor.md). */

export function buildContextUsageBreakdownFromSnapshot(
  snapshot: Record<string, unknown>,
): ContextUsageBreakdownItem[] {
  const categories = Array.isArray(snapshot.categories) ? snapshot.categories : [];
  const breakdown: ContextUsageBreakdownItem[] = [];

  for (const category of categories) {
    if (!isRecord(category)) {
      continue;
    }
    const source = contextUsageBreakdownSource(category.source);
    const chars = nonNegativeInteger(category.chars);
    if (!source || chars === undefined || chars <= 0) {
      continue;
    }
    breakdown.push({ source, chars });
  }

  return breakdown;
}

export function buildContextUsageCategory(
  this: AgentRuntimeInternal,
  name: ContextUsageCategory["name"],
  source: ContextUsageCategory["source"],
  metric: ContextUsageMetric,
): ContextUsageCategory {
  return {
    name,
    source,
    ...metric,
    percentTokens: 0,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function contextUsageBreakdownSource(value: unknown): ContextUsageBreakdownSource | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  return CONTEXT_USAGE_BREAKDOWN_SOURCES.has(value as ContextUsageBreakdownSource)
    ? (value as ContextUsageBreakdownSource)
    : undefined;
}

function nonNegativeInteger(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return Math.trunc(value);
}

export function buildToolUsageDetail(
  this: AgentRuntimeInternal,
  tool: ModelToolContract,
): ContextUsageToolDetail {
  // Measure only the wire-sent tool contract fields (`name`, `description`, `inputSchema`);
  // internal metadata like `outputSchema`, `permission`, and `resultBudget` are never sent to the
  // model and previously skewed `system_tool_schemas` 4-5x upward in context breakdowns.
  const content = stringifyForEstimation({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
  });
  const mcp = parseMcpToolName(tool.name);
  return {
    name: tool.name,
    source: mcp ? "mcp_tool" : "system_tool",
    serverName: mcp?.serverName,
    readOnly: tool.readOnly,
    sideEffectScope: tool.sideEffectScope,
    ...this.estimatedMetric(content, "low"),
  };
}

export function buildSkillUsageDetails(this: AgentRuntimeInternal): ContextUsageSkillDetail[] {
  return (this.skillLoadOutcome?.skills ?? []).map((skill) => {
    const content = [
      skill.name,
      skill.description,
      skill.whenToUse,
      skill.source,
      skill.scope,
      skill.path,
    ]
      .filter((value): value is string => typeof value === "string" && value.length > 0)
      .join("\n");
    return {
      name: skill.name,
      source: skill.source,
      scope: skill.scope,
      path: skill.path,
      ...skillLoadState(this, skill),
      ...this.estimatedMetric(content, "medium"),
    };
  });
}

export function buildMessageRoleBreakdown(
  this: AgentRuntimeInternal,
  messages: RunModelTextRequestOptions["messages"],
): ContextUsageMessageRoleBreakdown[] {
  const byRole = new Map<string, { chars: number; count: number; tokens: number }>();
  for (const message of messages) {
    const content = stringifyForEstimation({
      role: message.role,
      content: message.content,
      toolCalls: message.toolCalls,
      toolCallId: message.toolCallId,
      toolName: message.toolName,
    });
    const current = byRole.get(message.role) ?? { chars: 0, count: 0, tokens: 0 };
    current.chars += content.length;
    current.count += 1;
    current.tokens += estimateTokens(content);
    byRole.set(message.role, current);
  }

  return [...byRole.entries()].map(([role, value]) => ({
    role,
    count: value.count,
    ...this.estimatedMetricFromKnown(value.chars, value.tokens, "medium"),
  }));
}

export function estimatedMetric(
  this: AgentRuntimeInternal,
  content: string,
  confidence: ContextUsageConfidence,
): ContextUsageMetric {
  return this.estimatedMetricFromKnown(content.length, estimateTokens(content), confidence);
}

export function estimatedMetricFromKnown(
  this: AgentRuntimeInternal,
  chars: number,
  tokens: number,
  confidence: ContextUsageConfidence,
): ContextUsageMetric {
  return {
    chars,
    tokens,
    tokenMethod: "estimated",
    confidence,
    tokenizer: "orvlet.estimateTokens.v1",
  };
}

export function sumMetrics(
  this: AgentRuntimeInternal,
  values: Array<Pick<ContextUsageMetric, "chars" | "tokens">>,
  confidence: ContextUsageConfidence,
): ContextUsageMetric {
  return {
    chars: values.reduce((sum, value) => sum + value.chars, 0),
    tokens: values.reduce((sum, value) => sum + value.tokens, 0),
    tokenMethod: "estimated",
    confidence,
    tokenizer: "orvlet.estimateTokens.v1",
  };
}
