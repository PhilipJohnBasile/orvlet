import {
  CompactPhase,
  SessionEventType,
  buildDefaultMicrocompactThreshold,
  getAutoCompactThreshold,
  traceContextToLogContext,
} from "../deps.js";
import type {
  AutoCompactPolicyConfig,
  LocalMicrocompactPolicyConfig,
  Model,
  SessionEvent,
  TraceContext,
} from "../deps.js";
import {
  buildRuntimeProviderRequestMessages,
  maybeLocalMicrocompactRuntimeEntries,
  throwIfTurnAborted,
} from "../helpers/index.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { buildProviderUsageTokenOverride } from "./compact-token-override.js";
import { resolveNormalRequestMaxOutputTokens } from "./model-token-limits.js";
import type { TurnRequestState } from "./turn-loop-state.js";
import {
  filterTurnLocalRequestEntries,
  preserveCanonicalContextPrefix,
} from "./turn-output-token-continuation.js";

export async function microcompactIfNeeded(
  this: AgentRuntimeInternal,
  turnTraceContext: TraceContext,
  events: SessionEvent[],
  abortSignal: AbortSignal | undefined,
  context: {
    model: Model;
    modelStepIndex: number;
    phase: CompactPhase;
    turnRequestState: TurnRequestState;
  },
): Promise<void> {
  if (this.config.compact?.enabled === false) return;
  throwIfTurnAborted(abortSignal);

  const autoConfig: AutoCompactPolicyConfig = {
    contextWindow: context.model.properties.contextWindow,
    ...this.config.compact,
    maxOutputTokens: resolveNormalRequestMaxOutputTokens({
      modelMaxOutputTokens: context.model.optionSpecs.maxOutputTokens.max,
    }),
    modelContextBudgetStrategy: this.config.modelContextBudgetStrategy,
  };
  const microcompactConfig = resolveLocalMicrocompactConfig(autoConfig);
  const useMidConversationSystem =
    this.config.midConversationSystem?.mode === "force" ||
    context.model.properties.supportsMidConversationSystem;
  const activeProjection = buildRuntimeProviderRequestMessages(this, {
    entries: context.turnRequestState.entries,
    applyCacheControl: false,
    model: context.model,
  });
  const tokenOverride = buildProviderUsageTokenOverride(
    activeProjection.messages,
    activeProjection.sourceEntries,
  );
  const result = maybeLocalMicrocompactRuntimeEntries({
    config: microcompactConfig,
    ...(tokenOverride ? { currentTokenCount: tokenOverride.tokenCount } : {}),
    entries: context.turnRequestState.entries,
    lastAssistantCompletedAtMs: this.lastAssistantCompletedAtMs,
    readFileState: this.readFileState,
    workingDirectory: this.config.workingDirectory,
    useMidConversationSystem,
  });

  if (!result.payload) {
    this.logger?.debug("Microcompact skipped", {
      ...traceContextToLogContext(turnTraceContext),
      event: "compact.micro.skipped",
      estimatedTokenCount: result.decision.estimatedTokenCount,
      modelStepIndex: context.modelStepIndex,
      module: "core.runtime",
      phase: context.phase,
      reason: result.decision.reason,
      thresholdTokens: result.decision.thresholdTokens,
      trigger: result.decision.trigger,
    });
    return;
  }

  const recordableEntries = filterTurnLocalRequestEntries(result.entries);
  this.messageHistory.replaceMessages(
    preserveCanonicalContextPrefix(
      this.messageHistory.borrowReadOnlyRuntimeEntries(),
      recordableEntries,
    ),
  );
  context.turnRequestState.entries = result.entries;

  const payload = {
    ...result.payload,
    traceId: turnTraceContext.traceId,
    turnId: turnTraceContext.turnId,
  };
  const event = this.createEvent(SessionEventType.MicrocompactBoundary, payload, turnTraceContext);
  await this.appendEvent(event, turnTraceContext);
  events.push(event);

  this.logger?.info("Microcompact applied", {
    ...traceContextToLogContext(turnTraceContext),
    clearedMessageCount: payload.clearedMessageCount,
    ...(payload.elision
      ? {
          elisionChars: payload.elision.charsSaved,
          elisionRepeated: payload.elision.repeatedCount,
          elisionSuperseded: payload.elision.supersededCount,
          elisionTrimmed: payload.elision.trimmedCount,
        }
      : {}),
    event: "compact.micro.applied",
    modelStepIndex: context.modelStepIndex,
    module: "core.runtime",
    phase: context.phase,
    postMicrocompactTokenCount: payload.postMicrocompactTokenCount,
    preMicrocompactTokenCount: payload.preMicrocompactTokenCount,
    tokensSaved: payload.tokensSaved,
    trigger: payload.trigger,
  });
}

function resolveLocalMicrocompactConfig(
  config: AutoCompactPolicyConfig,
): LocalMicrocompactPolicyConfig {
  const fullCompactThreshold = getAutoCompactThreshold(config);
  const isSmallWindow =
    config.contextWindow !== undefined &&
    Number.isFinite(config.contextWindow) &&
    config.contextWindow > 0 &&
    config.contextWindow <= 16_384;
  const autoSmallWindowEnabled =
    isSmallWindow &&
    config.microcompact?.enabled !== false &&
    (config.strategy === undefined ||
      config.strategy === "summarize" ||
      config.strategy === "clear-tool-results");
  if (autoSmallWindowEnabled) {
    return {
      ...config.microcompact,
      enabled: true,
      keepRecentToolResults: config.microcompact?.keepRecentToolResults ?? 2,
      clearErrorResults: config.microcompact?.clearErrorResults ?? true,
      minTokenSavings: config.microcompact?.minTokenSavings ?? 64,
      thresholdTokens:
        config.microcompact?.thresholdTokens ?? Math.floor(fullCompactThreshold * 0.65),
      elision: {
        maxOutputChars: 1_400,
        keepEdgeChars: 350,
        ...config.microcompact?.elision,
      },
    };
  }
  return {
    ...config.microcompact,
    // On by configuration or with the "clear old tool results first" strategy (specs/model-context-compaction.md).
    enabled: config.microcompact?.enabled === true || config.strategy === "clear-tool-results",
    thresholdTokens:
      config.microcompact?.thresholdTokens ??
      buildDefaultMicrocompactThreshold(fullCompactThreshold),
  };
}
