import type { UsageAttributionKind, UsageStorePort } from "@orvlet/contracts";
import type { AgentRuntimeInternal } from "../internal.js";
import type { TraceContext } from "../deps.js";

/** One attribution fact derived from a tool call (specs/model-cost-and-budgets.md "Usage attribution"). */
export interface DerivedAttribution {
  kind: UsageAttributionKind;
  name: string;
}

const MCP_PREFIX = "mcp__";

/**
 * Skill, plugin and MCP server attributions of one tool call. A `Skill` call names the skill (and the
 * plugin when the name is `plugin:skill`); `mcp__<server>__<tool>` names the MCP server.
 */
export function deriveToolAttributions(toolName: string, input: Record<string, unknown> | undefined): DerivedAttribution[] {
  if (toolName === "Skill") {
    const raw = input?.skill ?? input?.name;
    const skill = typeof raw === "string" ? raw.trim() : "";
    if (!skill) return [];
    const derived: DerivedAttribution[] = [{ kind: "skill", name: skill }];
    const separator = skill.indexOf(":");
    if (separator > 0) derived.push({ kind: "plugin", name: skill.slice(0, separator) });
    return derived;
  }
  if (toolName.startsWith(MCP_PREFIX)) {
    const server = toolName.slice(MCP_PREFIX.length).split("__")[0]?.trim();
    return server ? [{ kind: "mcp", name: server }] : [];
  }
  return [];
}

function attributionStore(runtime: AgentRuntimeInternal): UsageStorePort | undefined {
  // Temporary chats leave no usage history (specs/temporary-chat.md).
  if (runtime.config.ephemeral === true) return undefined;
  const candidate = runtime.sessionStore as Partial<UsageStorePort> | undefined;
  return candidate?.recordUsageAttribution ? (candidate as UsageStorePort) : undefined;
}

/** Records facts; a failure is logged and never fails the turn. */
export async function recordUsageAttributions(
  runtime: AgentRuntimeInternal,
  traceContext: TraceContext,
  facts: ReadonlyArray<DerivedAttribution & { key: string; startedAt: number; outputBytes?: number; estimatedTokens?: number }>,
): Promise<void> {
  const store = attributionStore(runtime);
  if (!store?.recordUsageAttribution || facts.length === 0) return;
  for (const fact of facts) {
    try {
      await store.recordUsageAttribution({
        id: `usage_attr_${runtime.sessionId}_${fact.kind}_${fact.key}`,
        sessionID: runtime.sessionId,
        turnID: traceContext.turnId,
        kind: fact.kind,
        name: fact.name,
        startedAt: fact.startedAt,
        outputBytes: fact.outputBytes,
        estimatedTokens: fact.estimatedTokens,
      });
    } catch (error) {
      runtime.logger?.warn("Usage attribution write failed", {
        errorMessage: error instanceof Error ? error.message : String(error),
        event: "usage.attribution.write.failed",
        module: "core.runtime",
        status: "failed",
      });
    }
  }
}
