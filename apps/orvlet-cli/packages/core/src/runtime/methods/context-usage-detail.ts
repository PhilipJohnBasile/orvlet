// Named context contributors and the auto-compact threshold of a main-session request, for the
// Session info pane (specs/session-info-panel.md "Runtime measurement"). Measurement only: the
// request is unchanged, and every figure is the runtime's own estimate or policy value.
import type { ContextUsageDetail, ContextUsageDetailItem, ModelToolContract } from "@orvlet/contracts";
import { getAutoCompactThreshold, type AutoCompactPolicyConfig } from "../../compact/policy.js";
import type { ContextSection } from "../../context/types.js";
import { estimateToolSchemaTokens } from "../../tool/deferred-tools.js";
import { parseMcpToolName } from "../helpers/index.js";

/** Longest list the detail carries per kind. */
export const CONTEXT_USAGE_DETAIL_MAX_ITEMS = 200;

export interface ContextUsageDetailInput {
  /** The tools sent with the request (after tool search). */
  tools: readonly ModelToolContract[];
  /** Deferrable tools ToolSearch can load for this step. */
  deferrableTools: readonly ModelToolContract[];
  /** The latest context build sections. */
  sections: readonly ContextSection[];
  /** Estimated tool schema tokens per offered tool name, as the context usage snapshot measured them. */
  toolTokens: ReadonlyMap<string, number>;
  /** Nested AGENTS.md reminders in the conversation, if any. */
  nestedAgentsMd?: { count: number; tokens: number };
  /** Auto-compact policy config built like the auto-compact decision; undefined skips the threshold. */
  compactConfig?: AutoCompactPolicyConfig;
  /** Skills selected for on-demand loading, with the tokens their instructions would cost. */
  onDemandSkills?: ReadonlyArray<{ name: string; path: string; tokens: number }>;
}

export function resolveContextUsageAutoCompactThreshold(
  config: AutoCompactPolicyConfig | undefined,
): number | null {
  if (!config || config.enabled === false) return null;
  const contextWindow = config.contextWindow;
  if (typeof contextWindow !== "number" || !Number.isFinite(contextWindow) || contextWindow <= 0) {
    return null;
  }
  return getAutoCompactThreshold(config);
}

function sortAndCap(items: ContextUsageDetailItem[]): ContextUsageDetailItem[] {
  return items
    .filter((item) => item.tokens > 0)
    .sort((left, right) => right.tokens - left.tokens || left.name.localeCompare(right.name))
    .slice(0, CONTEXT_USAGE_DETAIL_MAX_ITEMS);
}

export function buildContextUsageDetail(input: ContextUsageDetailInput): ContextUsageDetail {
  const offeredNames = new Set<string>();
  const mcpTools: ContextUsageDetailItem[] = [];
  for (const tool of input.tools) {
    if (tool.deferLoading) continue;
    offeredNames.add(tool.name);
    const mcp = parseMcpToolName(tool.name);
    if (!mcp) continue;
    mcpTools.push({
      name: mcp.toolName,
      serverName: mcp.serverName,
      tokens: input.toolTokens.get(tool.name) ?? estimateToolSchemaTokens(tool),
    });
  }
  const deferredTools: ContextUsageDetailItem[] = [];
  const seenDeferred = new Set<string>();
  const addDeferred = (tool: ModelToolContract) => {
    if (offeredNames.has(tool.name) || seenDeferred.has(tool.name)) return;
    seenDeferred.add(tool.name);
    const mcp = parseMcpToolName(tool.name);
    deferredTools.push({
      name: mcp?.toolName ?? tool.name,
      ...(mcp ? { serverName: mcp.serverName } : {}),
      tokens: estimateToolSchemaTokens(tool),
    });
  };
  for (const tool of input.tools) if (tool.deferLoading) addDeferred(tool);
  for (const tool of input.deferrableTools) addDeferred(tool);

  const memoryFiles: ContextUsageDetailItem[] = [];
  for (const section of input.sections) {
    for (const file of section.files ?? []) {
      memoryFiles.push({ name: fileName(file.path), path: file.path, tokens: file.tokens });
    }
  }
  if (input.nestedAgentsMd && input.nestedAgentsMd.count > 0) {
    const count = input.nestedAgentsMd.count;
    memoryFiles.push({
      name: `Nested AGENTS.md (${count} ${count === 1 ? "file" : "files"})`,
      tokens: input.nestedAgentsMd.tokens,
    });
  }

  return {
    autoCompactThresholdTokens: resolveContextUsageAutoCompactThreshold(input.compactConfig),
    mcpTools: sortAndCap(mcpTools),
    deferredTools: sortAndCap(deferredTools),
    memoryFiles: sortAndCap(memoryFiles),
    ...(input.onDemandSkills && input.onDemandSkills.length > 0
      ? { onDemandSkills: sortAndCap(input.onDemandSkills.map((skill) => ({ name: skill.name, path: skill.path, tokens: skill.tokens }))) }
      : {}),
  };
}

function fileName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.at(-1) ?? path;
}
