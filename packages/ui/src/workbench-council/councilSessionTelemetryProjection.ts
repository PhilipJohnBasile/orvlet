// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Pure session-to-council projection helpers deriving PromptCacheTimelineSummary (#3407) and
 * CodingAgentTurnTelemetry[] (#3428) from SessionDebugSnapshot rounds and persisted session messages.
 */
import type {
  OrvletMessageWithParts,
  SessionDebugNetworkEntry,
  SessionDebugRound,
} from "@orvlet/shared";
import type {
  PromptCacheBreakCause,
  PromptCacheBreakReport,
  PromptCacheInspectionOptions,
  PromptCacheTimelineSummary,
  PromptSegmentKind,
} from "@orvlet/shared/workbench/prompt-cache-inspector";
import type {
  CodingAgentTurnTelemetry,
  HarnessToolSurfacePresetId,
  RefusalOutcome,
  ToolCallEventRecord,
} from "@orvlet/shared/cli-and-ops/harness-presets-and-telemetry";

const DEFAULT_PREFILL_TOK_PER_SEC = 1_200;
const DEFAULT_KV_BYTES_PER_TOKEN = 131_072;
const SUBAGENT_TOOL_NAMES = new Set(["Agent", "Task", "TeamDispatch", "SendMessage"]);

interface NormalizedTurnRound {
  readonly turnId: string;
  readonly inputTokens: number;
  readonly cachedInputTokens: number | undefined;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly hitRate: number | null;
  readonly cacheMissCause?: SessionDebugRound["cacheMissCause"];
  readonly prefillDurationMs?: number;
  readonly modelId?: string;
}

function nonNegativeInt(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

function roundMs(value: number): number {
  return Math.round(value * 100) / 100;
}

function formatModelLabel(model: { providerId?: string; modelId?: string } | undefined): string {
  if (!model?.modelId) return "";
  return model.providerId ? `${model.providerId}/${model.modelId}` : model.modelId;
}

function normalizeRoundsForCacheInspector(
  rounds: readonly SessionDebugRound[],
  messages: readonly OrvletMessageWithParts[],
): NormalizedTurnRound[] {
  if (rounds.length >= 2) {
    return rounds.map((round) => {
      const firstContent = round.timing?.firstContentMs;
      const firstEvent = round.timing?.firstEventMs ?? 0;
      const prefillDurationMs =
        firstContent !== undefined && Number.isFinite(firstContent) && firstContent > firstEvent
          ? firstContent - firstEvent
          : undefined;
      return {
        turnId: round.turnId?.trim() || `round-${round.requestIndex + 1}`,
        inputTokens: nonNegativeInt(round.usage.inputTokens),
        cachedInputTokens:
          round.usage.cachedInputTokens !== undefined
            ? nonNegativeInt(round.usage.cachedInputTokens)
            : undefined,
        outputTokens: nonNegativeInt(round.usage.outputTokens),
        reasoningTokens: nonNegativeInt(round.usage.reasoningTokens),
        hitRate: round.hitRate,
        cacheMissCause: round.cacheMissCause,
        prefillDurationMs,
      };
    });
  }

  const assistants = messages.filter(
    (entry): entry is OrvletMessageWithParts & { info: Extract<OrvletMessageWithParts["info"], { role: "assistant" }> } =>
      entry.info.role === "assistant" &&
      (entry.info.tokens.input > 0 || entry.info.tokens.output > 0 || entry.info.time.completed !== undefined),
  );
  if (assistants.length < 2) return [];

  let prevModelKey = "";
  return assistants.map((entry, index) => {
    const modelKey = formatModelLabel(entry.info.model);
    const modelChanged = prevModelKey !== "" && modelKey !== "" && modelKey !== prevModelKey;
    if (modelKey) prevModelKey = modelKey;
    const input = nonNegativeInt(entry.info.tokens.input);
    const cached = nonNegativeInt(entry.info.tokens.cache.read);
    return {
      turnId: `turn-${index + 1}`,
      inputTokens: input,
      cachedInputTokens: cached,
      outputTokens: nonNegativeInt(entry.info.tokens.output),
      reasoningTokens: nonNegativeInt(entry.info.tokens.reasoning),
      hitRate: input > 0 ? Math.min(1, cached / input) : null,
      cacheMissCause: modelChanged ? "model_changed" : undefined,
      modelId: modelKey || undefined,
    };
  });
}

function classifyLiveCacheBreak(
  prev: NormalizedTurnRound,
  curr: NormalizedTurnRound,
  reusedPrefixTokens: number,
  wastedReprefillTokens: number,
): { readonly cause: PromptCacheBreakCause; readonly detail: string; readonly segmentKind: PromptSegmentKind | null } {
  if (curr.cacheMissCause === "system_or_tools_changed") {
    return {
      cause: "tools_schema_mutation",
      detail: `System instructions or tool schemas changed around token ${reusedPrefixTokens}, re-prefilling ${wastedReprefillTokens} cached tokens.`,
      segmentKind: "tools",
    };
  }
  if (curr.cacheMissCause === "likely_expired") {
    return {
      cause: "timestamp_or_nonce_drift",
      detail: `Prompt cache expired or drifted before token ${reusedPrefixTokens}, re-prefilling ${wastedReprefillTokens} tokens.`,
      segmentKind: "system",
    };
  }
  if (curr.cacheMissCause === "model_changed") {
    return {
      cause: "prefix_mismatch",
      detail: `Active model or provider changed between turns, re-prefilling ${wastedReprefillTokens} tokens.`,
      segmentKind: "system",
    };
  }
  if (curr.inputTokens < prev.inputTokens) {
    return {
      cause: "history_compaction",
      detail: `Prompt shrank from ${prev.inputTokens} to ${curr.inputTokens} tokens (history compaction or truncation at token ${reusedPrefixTokens}).`,
      segmentKind: "history",
    };
  }
  if (prev.reasoningTokens > 0 && curr.reasoningTokens === 0) {
    return {
      cause: "dropped_reasoning_content",
      detail: `Prior turn reasoning tokens were dropped at token ${reusedPrefixTokens}, re-prefilling ${wastedReprefillTokens} tokens.`,
      segmentKind: "reasoning",
    };
  }
  return {
    cause: "prefix_mismatch",
    detail: `Prompt prefix diverged after ${reusedPrefixTokens} reused tokens (${wastedReprefillTokens} tokens re-prefilled).`,
    segmentKind: "history",
  };
}

/**
 * Builds a PromptCacheTimelineSummary (#3407) from real session debug rounds or persisted
 * assistant turn token counts. Returns undefined when fewer than two completed turns exist.
 */
export function buildPromptCacheSummaryFromSessionData(input: {
  readonly rounds: readonly SessionDebugRound[];
  readonly messages: readonly OrvletMessageWithParts[];
  readonly options?: PromptCacheInspectionOptions;
}): PromptCacheTimelineSummary | undefined {
  const normalized = normalizeRoundsForCacheInspector(input.rounds, input.messages);
  if (normalized.length < 2) return undefined;

  const fallbackPrefillRate = Math.max(1, input.options?.prefillTokPerSec ?? DEFAULT_PREFILL_TOK_PER_SEC);
  const kvBytesPerToken = Math.max(0, input.options?.kvBytesPerToken ?? DEFAULT_KV_BYTES_PER_TOKEN);

  const reports: PromptCacheBreakReport[] = [];
  const breakCountByCause: Record<PromptCacheBreakCause, number> = {
    static_hit: 0,
    tools_schema_mutation: 0,
    system_prompt_mutation: 0,
    dropped_reasoning_content: 0,
    timestamp_or_nonce_drift: 0,
    history_compaction: 0,
    prefix_mismatch: 0,
  };
  let totalWastedReprefillTokens = 0;
  let totalWastedPrefillMs = 0;
  let totalExtraKvBytes = 0;
  let hitRatioSum = 0;

  for (let index = 1; index < normalized.length; index += 1) {
    const prev = normalized[index - 1]!;
    const curr = normalized[index]!;
    const prevLen = prev.inputTokens;
    const currLen = curr.inputTokens;
    const reusedPrefixTokens =
      curr.cachedInputTokens !== undefined
        ? Math.min(currLen, curr.cachedInputTokens)
        : curr.hitRate !== null && Number.isFinite(curr.hitRate)
          ? Math.min(currLen, Math.max(0, Math.round(currLen * Math.max(0, Math.min(1, curr.hitRate)))))
          : 0;
    const wastedReprefillTokens = Math.max(0, prevLen - reusedPrefixTokens);
    const freshlyPrefilledTokens = Math.max(0, currLen - reusedPrefixTokens);
    const isExactHit = prevLen === 0 || wastedReprefillTokens === 0;
    const firstDivergenceIndex = isExactHit ? null : reusedPrefixTokens;
    const cacheHitRatio = currLen === 0 ? 1 : reusedPrefixTokens / currLen;
    const previousPrefixRetentionRatio = prevLen === 0 ? 1 : Math.min(1, reusedPrefixTokens / prevLen);

    const effectivePrefillRate =
      curr.prefillDurationMs && curr.prefillDurationMs > 0 && freshlyPrefilledTokens > 0
        ? Math.max(1, (freshlyPrefilledTokens / curr.prefillDurationMs) * 1000)
        : fallbackPrefillRate;
    const wastedPrefillMs = isExactHit ? 0 : roundMs((wastedReprefillTokens / effectivePrefillRate) * 1000);
    const totalPrefillMs =
      curr.prefillDurationMs !== undefined
        ? roundMs(curr.prefillDurationMs)
        : roundMs((freshlyPrefilledTokens / effectivePrefillRate) * 1000);
    const extraKvBytes = isExactHit ? 0 : wastedReprefillTokens * kvBytesPerToken;

    const classification = isExactHit
      ? {
          cause: "static_hit" as const,
          detail: `Exact prefix hit across all ${reusedPrefixTokens} cached tokens.`,
          segmentKind: null,
        }
      : classifyLiveCacheBreak(prev, curr, reusedPrefixTokens, wastedReprefillTokens);

    const report: PromptCacheBreakReport = {
      previousTurnId: prev.turnId,
      currentTurnId: curr.turnId,
      previousTokenCount: prevLen,
      currentTokenCount: currLen,
      firstDivergenceIndex,
      reusedPrefixTokens,
      wastedReprefillTokens,
      freshlyPrefilledTokens,
      cacheHitRatio,
      previousPrefixRetentionRatio,
      wastedPrefillMs,
      totalPrefillMs,
      extraKvBytes,
      cause: classification.cause,
      causeDetail: classification.detail,
      divergentSegmentKind: classification.segmentKind,
      divergentSnippet: null,
    };
    reports.push(report);
    breakCountByCause[report.cause] += 1;
    totalWastedReprefillTokens += report.wastedReprefillTokens;
    totalWastedPrefillMs = roundMs(totalWastedPrefillMs + report.wastedPrefillMs);
    totalExtraKvBytes += report.extraKvBytes;
    hitRatioSum += report.cacheHitRatio;
  }

  return {
    reports,
    totalWastedReprefillTokens,
    totalWastedPrefillMs,
    totalExtraKvBytes,
    averageCacheHitRatio: reports.length === 0 ? 1 : hitRatioSum / reports.length,
    breakCountByCause,
  };
}

function classifyRefusalOutcome(
  errorRecord: Record<string, unknown> | undefined,
  requestedModel: string,
  servedModel: string,
): RefusalOutcome {
  if (requestedModel && servedModel && requestedModel !== servedModel) return "silent_fallback";
  if (!errorRecord) return "none";
  const text = `${String(errorRecord.code ?? "")} ${String(errorRecord.message ?? "")}`.toLowerCase();
  return /refus|policy|safety|blocked|content_filter|hookblocked/u.test(text) ? "blocked" : "none";
}

function extractToolCallsFromMessage(message: OrvletMessageWithParts): ToolCallEventRecord[] {
  const calls: ToolCallEventRecord[] = [];
  for (const part of message.parts) {
    if (part.type === "tool") {
      const meta = part.metadata;
      const isSubagent =
        SUBAGENT_TOOL_NAMES.has(part.tool) ||
        Boolean(meta && (meta.subagent === true || meta.agentId || meta.childSessionId));
      calls.push({ toolName: part.tool, scope: isSubagent ? "subagent" : "main" });
    } else if (part.type === "subagent") {
      calls.push({ toolName: part.agent, scope: "subagent" });
    }
  }
  return calls;
}

/**
 * Builds CodingAgentTurnTelemetry[] (#3428) from active session assistant messages and/or
 * SessionDebugSnapshot rounds and network entries.
 */
export function buildHarnessTelemetryTurnsFromSessionData(input: {
  readonly rounds: readonly SessionDebugRound[];
  readonly networkEntries: readonly SessionDebugNetworkEntry[];
  readonly messages: readonly OrvletMessageWithParts[];
  readonly presetId: HarnessToolSurfacePresetId;
  readonly fallbackModelId?: string;
}): CodingAgentTurnTelemetry[] {
  const networkByRequestId = new Map<string, SessionDebugNetworkEntry>();
  for (const entry of input.networkEntries) {
    if (entry.requestId) networkByRequestId.set(entry.requestId, entry);
  }

  const assistants = input.messages.filter(
    (entry): entry is OrvletMessageWithParts & { info: Extract<OrvletMessageWithParts["info"], { role: "assistant" }> } =>
      entry.info.role === "assistant" &&
      (entry.info.tokens.input > 0 ||
        entry.info.tokens.output > 0 ||
        entry.info.time.completed !== undefined ||
        entry.parts.some((part) => part.type === "tool" || part.type === "subagent")),
  );

  if (assistants.length > 0) {
    return assistants.map((entry, index) => {
      const matchedRound = input.rounds[index];
      const matchedNetwork = matchedRound ? networkByRequestId.get(matchedRound.requestId) : undefined;
      const requestedModel =
        formatModelLabel(entry.info.model) || matchedNetwork?.modelId || input.fallbackModelId || "";
      const servedModel = matchedNetwork?.modelId
        ? entry.info.model?.providerId && !matchedNetwork.modelId.includes("/")
          ? `${entry.info.model.providerId}/${matchedNetwork.modelId}`
          : matchedNetwork.modelId
        : requestedModel;
      const totalDuration =
        entry.info.time.completed !== undefined && entry.info.time.completed >= entry.info.time.created
          ? entry.info.time.completed - entry.info.time.created
          : undefined;
      const agentDuration = matchedRound?.timing?.durationMs ?? matchedRound?.generationDurationMs ?? totalDuration;
      return {
        taskId: entry.info.messageId,
        presetId: input.presetId,
        passed: !entry.info.error && entry.info.finish !== "error",
        inputTokens: nonNegativeInt(entry.info.tokens.input || matchedRound?.usage.inputTokens),
        cachedInputTokens: nonNegativeInt(entry.info.tokens.cache.read || matchedRound?.usage.cachedInputTokens),
        outputTokens: nonNegativeInt(entry.info.tokens.output || matchedRound?.usage.outputTokens),
        agentWallMs: agentDuration !== undefined && Number.isFinite(agentDuration) ? Math.max(0, agentDuration) : 0,
        ...(agentDuration === undefined ? { agentWallMsMissing: true as const } : {}),
        totalTaskWallMs: totalDuration !== undefined && Number.isFinite(totalDuration) ? Math.max(0, totalDuration) : 0,
        ...(totalDuration === undefined ? { totalTaskWallMsMissing: true as const } : {}),
        toolCalls: extractToolCallsFromMessage(entry),
        refusalOutcome: classifyRefusalOutcome(entry.info.error, requestedModel, servedModel),
        requestedModel,
        servedModel,
      };
    });
  }

  return input.rounds.map((round) => {
    const net = networkByRequestId.get(round.requestId);
    const model = net?.modelId || input.fallbackModelId || "";
    const duration = round.timing?.durationMs ?? round.generationDurationMs ?? undefined;
    const failed = net?.statusType === "model_request_failed";
    return {
      taskId: round.turnId?.trim() || round.requestId,
      presetId: input.presetId,
      passed: !failed,
      inputTokens: nonNegativeInt(round.usage.inputTokens),
      cachedInputTokens: nonNegativeInt(round.usage.cachedInputTokens),
      outputTokens: nonNegativeInt(round.usage.outputTokens),
      agentWallMs: duration !== undefined && Number.isFinite(duration) ? Math.max(0, duration) : 0,
      ...(duration === undefined ? { agentWallMsMissing: true as const } : {}),
      totalTaskWallMs: duration !== undefined && Number.isFinite(duration) ? Math.max(0, duration) : 0,
      ...(duration === undefined ? { totalTaskWallMsMissing: true as const } : {}),
      toolCalls: [],
      refusalOutcome: failed && /refus|policy|safety|blocked/iu.test(net?.message ?? "") ? "blocked" : "none",
      requestedModel: model,
      servedModel: model,
    };
  });
}

export function resolveLatestSessionModelId(
  messages: readonly OrvletMessageWithParts[],
  networkEntries: readonly SessionDebugNetworkEntry[],
): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const info = messages[index]?.info;
    if (info?.model?.modelId) return formatModelLabel(info.model);
  }
  for (let index = networkEntries.length - 1; index >= 0; index -= 1) {
    const entry = networkEntries[index];
    if (entry?.modelId?.trim()) return entry.modelId.trim();
  }
  return undefined;
}
