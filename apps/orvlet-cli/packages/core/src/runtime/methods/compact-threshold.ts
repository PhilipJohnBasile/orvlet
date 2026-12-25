import { getAutoCompactThreshold, type AutoCompactPolicyConfig, type Model } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { resolveNormalRequestMaxOutputTokens } from "./model-token-limits.js";

/**
 * The automatic compaction policy of this runtime for `model`: the model window, the task's
 * compaction settings (a subagent's runtime carries its agent's own threshold, specs/agent-profiles.md
 * "Automatic compaction"), the output reserve and the context budget strategy.
 */
export function autoCompactPolicyConfigFor(runtime: AgentRuntimeInternal, model: Model): AutoCompactPolicyConfig {
  return {
    contextWindow: model.properties.contextWindow,
    ...runtime.config.compact,
    maxOutputTokens: resolveNormalRequestMaxOutputTokens({
      modelMaxOutputTokens: model.optionSpecs?.maxOutputTokens?.max,
    }),
    modelContextBudgetStrategy: runtime.config.modelContextBudgetStrategy,
  };
}

/**
 * The prompt size in tokens at which automatic compaction starts for this runtime and model, for
 * the context meter (specs/model-context-compaction.md). Undefined when automatic compaction is off
 * or the model window is unknown.
 */
export function autoCompactThresholdTokensFor(runtime: AgentRuntimeInternal, model: Model): number | undefined {
  if (runtime.config.compact?.enabled === false) return undefined;
  const contextWindow = model.properties.contextWindow;
  if (typeof contextWindow !== "number" || !Number.isFinite(contextWindow) || contextWindow <= 0) return undefined;
  return getAutoCompactThreshold(autoCompactPolicyConfigFor(runtime, model));
}
