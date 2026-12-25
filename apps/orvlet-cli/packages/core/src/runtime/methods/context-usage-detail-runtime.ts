// Runtime side of the Session info pane's context detail (specs/session-info-panel.md): gathers the
// runtime state buildContextUsageDetail needs. The auto-compact config is built exactly like
// autoCompactIfNeeded builds it, so the reported threshold is the one the decision uses.
import type { ContextUsageDetail } from "@orvlet/contracts";
import type { AutoCompactPolicyConfig } from "../../compact/policy.js";
import { getRuntimeDeferredTools } from "../helpers/tool-search.js";
import type { RunModelTextRequestOptions } from "../types.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { buildContextUsageDetail } from "./context-usage-detail.js";
import { autoCompactPolicyConfigFor } from "./compact-threshold.js";
import { measureNestedAgentsMd } from "./nested-agents-md-usage.js";

function snapshotToolTokens(snapshot: Record<string, unknown>): Map<string, number> {
  const tokens = new Map<string, number>();
  for (const key of ["mcpTools", "systemTools"] as const) {
    const list = snapshot[key];
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (typeof entry !== "object" || entry === null) continue;
      const { name, tokens: value } = entry as { name?: unknown; tokens?: unknown };
      if (typeof name === "string" && typeof value === "number" && Number.isFinite(value)) {
        tokens.set(name, value);
      }
    }
  }
  return tokens;
}

export function buildRuntimeContextUsageDetail(
  runtime: AgentRuntimeInternal,
  options: RunModelTextRequestOptions,
  snapshot: Record<string, unknown>,
): ContextUsageDetail {
  const model = options.model;
  // The same policy as the auto-compact decision (compact-threshold.ts).
  const compactConfig: AutoCompactPolicyConfig = autoCompactPolicyConfigFor(runtime, model);
  const nested = measureNestedAgentsMd(runtime.messageHistory?.borrowReadOnlyRuntimeEntries() ?? []);
  return buildContextUsageDetail({
    tools: options.tools,
    deferrableTools: getRuntimeDeferredTools(runtime),
    sections: runtime.latestContextBuildResult?.sections ?? [],
    toolTokens: snapshotToolTokens(snapshot),
    ...(nested ? { nestedAgentsMd: { count: nested.count, tokens: nested.tokens } } : {}),
    compactConfig,
    ...(runtime.skillLoadingPlan?.selected.length ? { onDemandSkills: runtime.skillLoadingPlan.selected } : {}),
  });
}
