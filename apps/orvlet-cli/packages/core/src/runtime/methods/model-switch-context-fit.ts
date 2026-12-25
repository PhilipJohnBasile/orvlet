// Compacting with the previous model before a smaller-context model's first request
// (specs/model-context-compaction.md, "Switching to a smaller model"; ledger row 1648).
// A switch records the model the task's context was built with. When the new model's first
// regular turn starts and the context does not fit the new model, the conversation is summarized
// with the previous (larger) model first, so nothing is truncated silently and the summary comes
// from the model that read the whole history.
import {
  CompactPhase,
  CompactReason,
  CompactTrigger,
  traceContextToLogContext,
  type Model,
  type ModelSelection,
  type SessionEvent,
  type TraceContext,
} from "../deps.js";
import { getAutoCompactThreshold } from "../../compact/policy.js";
import { estimateRuntimeEntryTokens } from "../helpers/index.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { createTurnModel, sameModelSelection } from "./turn-model.js";

export type ModelSwitchContextFit =
  | { kind: "none" }
  | { kind: "fits"; tokens: number; limit: number }
  | { kind: "compacted"; before: number; after: number; limit: number; fits: boolean }
  | { kind: "not_compacted"; tokens: number; limit: number; reason: "no_larger_model" | "previous_model_unavailable" };

/**
 * Records that the task's model changed. The first switch since the last request wins: the
 * history was built with that model. Switching back to it clears the record.
 */
export function noteModelSwitchForContextFit(
  runtime: AgentRuntimeInternal,
  from: ModelSelection | undefined,
  to: ModelSelection,
): void {
  if (!from) return;
  const pending = runtime.pendingContextFitFrom ?? from;
  if (pending.providerId === to.providerId && pending.modelId === to.modelId) {
    runtime.pendingContextFitFrom = undefined;
    return;
  }
  runtime.pendingContextFitFrom = pending;
}

/** Input tokens the new model can hold before its own automatic compaction would start at 100%. */
export function contextFitLimit(model: Pick<Model, "properties" | "optionSpecs">): number | undefined {
  const contextWindow = model.properties.contextWindow;
  if (!contextWindow || contextWindow <= 0) return undefined;
  return getAutoCompactThreshold({
    contextWindow,
    maxOutputTokens: model.optionSpecs.maxOutputTokens.max,
  });
}

export async function fitContextAfterModelSwitch(
  runtime: AgentRuntimeInternal,
  input: {
    abortSignal?: AbortSignal;
    events: SessionEvent[];
    model: Model | undefined;
    traceContext: TraceContext;
  },
): Promise<ModelSwitchContextFit> {
  const from = runtime.pendingContextFitFrom;
  runtime.pendingContextFitFrom = undefined;
  const current = runtime.getSessionModelSelection();
  if (!from || !current || sameModelSelection(from, current)) return { kind: "none" };
  if (runtime.config.compact?.enabled === false) return { kind: "none" };
  const targetModel = input.model ?? createTurnModel(runtime);
  const limit = contextFitLimit(targetModel);
  if (limit === undefined) return { kind: "none" };
  const entries = runtime.messageHistory.borrowReadOnlyRuntimeEntries();
  const tokens = estimateRuntimeEntryTokens(entries);
  if (tokens <= limit) return { kind: "fits", tokens, limit };

  let previousModel: Model | undefined;
  try {
    previousModel = createTurnModel(runtime, { selection: from });
  } catch {
    previousModel = undefined;
  }
  const logContext = {
    ...traceContextToLogContext(input.traceContext),
    fromModel: `${from.providerId}/${from.modelId}`,
    limit,
    module: "core.runtime",
    toModel: `${current.providerId}/${current.modelId}`,
    tokens,
  };
  if (!previousModel) {
    runtime.logger?.warn("Previous model unavailable for compaction before a model switch", {
      ...logContext,
      event: "compact.model_downshift.previous_unavailable",
    });
    return { kind: "not_compacted", tokens, limit, reason: "previous_model_unavailable" };
  }
  const previousWindow = previousModel.properties.contextWindow;
  const targetWindow = targetModel.properties.contextWindow ?? 0;
  if (previousWindow !== undefined && previousWindow <= targetWindow) {
    // Not a switch to a smaller model: the task's normal automatic compaction handles it.
    return { kind: "not_compacted", tokens, limit, reason: "no_larger_model" };
  }
  runtime.logger?.info("Compacting with the previous model before a smaller-context model", {
    ...logContext,
    event: "compact.model_downshift.started",
  });
  try {
    await runtime.compactActiveConversation(undefined, input.traceContext, input.events, {
      ...(input.abortSignal ? { abortSignal: input.abortSignal } : {}),
      autoCompactThreshold: limit,
      compactContextTelemetry: {
        inputTokens: tokens,
        policyContextWindowTokens: targetWindow,
        thresholdTokens: limit,
        tokenSource: "estimate",
      },
      compactReason: CompactReason.ModelDownshift,
      model: previousModel,
      phase: CompactPhase.PreRequest,
      trigger: CompactTrigger.Auto,
    });
  } catch (error) {
    // Preserve the larger-model recovery route without replacing a subsequent switch.
    if (!runtime.pendingContextFitFrom && sameModelSelection(runtime.getSessionModelSelection(), current)) {
      runtime.pendingContextFitFrom = from;
    }
    throw error;
  }
  const after = estimateRuntimeEntryTokens(runtime.messageHistory.borrowReadOnlyRuntimeEntries());
  const fits = after <= limit;
  runtime.logger?.info("Compacted before a smaller-context model", {
    ...logContext,
    after,
    event: "compact.model_downshift.completed",
    fits,
  });
  return { kind: "compacted", before: tokens, after, limit, fits };
}
