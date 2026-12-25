import {
  MicrocompactStrategy,
  MicrocompactTrigger,
  modelMessageContentToText,
  type MicrocompactBoundaryPayload,
  type ModelMessageContent,
  type ToolCallId,
} from "@orvlet/contracts";
import type { CompactModelMessage } from "./manual.js";
import { estimateMessageTokens } from "./manual.js";
import { elideToolOutputs, elisionTouched, type ElisionConfig, type ElisionStats } from "./elision.js";
import { shedStaleAssistantReasoning } from "./reasoning-shedding.js";

export const MICROCOMPACT_CLEARED_TOOL_RESULT_PREFIX = "[Old tool result content cleared]";
export const MICROCOMPACT_CLEARED_TOOL_RESULT_MESSAGE = "[Old tool result content cleared]";
export const DEFAULT_MICROCOMPACT_KEEP_RECENT_TOOL_RESULTS = 5;
const DEFAULT_MICROCOMPACT_IDLE_THRESHOLD_MINUTES = 60;
export const DEFAULT_MICROCOMPACT_MIN_TOKEN_SAVINGS = 256;
export const DEFAULT_MICROCOMPACT_THRESHOLD_RATIO = 0.9;
export const DEFAULT_MICROCOMPACT_THRESHOLD_BUFFER_TOKENS = 2_000;
export const DEFAULT_MICROCOMPACT_COMPACTABLE_TOOLS = [
  "Read",
  "Bash",
  "Grep",
  "Glob",
  "WebFetch",
  "WebSearch",
  "Edit",
  "Write",
  "NotebookEdit",
  "ApplyPatch",
  "HashlineEdit",
] as const;

export interface LocalMicrocompactPolicyConfig {
  enabled?: boolean;
  thresholdTokens?: number;
  idleThresholdMinutes?: number;
  keepRecentToolResults?: number;
  compactableToolNames?: readonly string[];
  clearErrorResults?: boolean;
  minTokenSavings?: number;
  /** Rule-based elision that runs before clearing (row 1977); on unless `enabled` is false. */
  elision?: ElisionConfig;
}

export interface LocalMicrocompactMessage extends CompactModelMessage {
  isError?: boolean;
  toolCalls?: Array<{ id: string; input: unknown; name: string }>;
  toolCallId?: string;
  toolName?: string;
}

export type LocalMicrocompactBoundaryPayload = Omit<
  MicrocompactBoundaryPayload,
  "traceId" | "turnId"
>;

export interface LocalMicrocompactDecision {
  estimatedTokenCount: number;
  reason:
    | "disabled"
    | "not_triggered"
    | "no_candidates"
    | "nothing_to_clear"
    | "below_min_savings"
    | "applied";
  thresholdTokens?: number;
  trigger?: MicrocompactTrigger;
}

export interface LocalMicrocompactResult<T extends LocalMicrocompactMessage> {
  decision: LocalMicrocompactDecision;
  messages: T[];
  payload?: LocalMicrocompactBoundaryPayload;
}

interface ToolResultCandidate {
  index: number;
  toolCallId: string;
}

export function buildDefaultMicrocompactThreshold(autoCompactThreshold: number): number {
  const ratioThreshold = Math.floor(autoCompactThreshold * DEFAULT_MICROCOMPACT_THRESHOLD_RATIO);
  const bufferThreshold = autoCompactThreshold - DEFAULT_MICROCOMPACT_THRESHOLD_BUFFER_TOKENS;
  return Math.max(0, Math.min(ratioThreshold, bufferThreshold));
}

export function maybeLocalMicrocompactMessages<T extends LocalMicrocompactMessage>(input: {
  config?: LocalMicrocompactPolicyConfig;
  /** Total prompt token count including tool definitions (e.g. provider usage); defaults to message estimate. */
  currentTokenCount?: number;
  lastAssistantCompletedAtMs?: number;
  memoryPressureTriggered?: boolean;
  messages: readonly T[];
  nowMs?: number;
}): LocalMicrocompactResult<T> {
  const config = input.config ?? {};
  const messages = input.messages.map(cloneLocalMicrocompactMessage);
  const messageTokenCount = estimateMessageTokens(messages);
  const estimatedTokenCount =
    input.currentTokenCount !== undefined &&
    Number.isFinite(input.currentTokenCount) &&
    input.currentTokenCount > 0
      ? Math.max(messageTokenCount, Math.floor(input.currentTokenCount))
      : messageTokenCount;
  const overheadTokenCount = Math.max(0, estimatedTokenCount - messageTokenCount);
  const thresholdTokens = positiveInt(config.thresholdTokens);

  if (config.enabled === false) {
    return { decision: { estimatedTokenCount, reason: "disabled", thresholdTokens }, messages };
  }
  const trigger = resolveMicrocompactTrigger({
    config,
    estimatedTokenCount,
    lastAssistantCompletedAtMs: input.lastAssistantCompletedAtMs,
    memoryPressureTriggered: input.memoryPressureTriggered,
    nowMs: input.nowMs,
    thresholdTokens,
  });
  if (!trigger) {
    return { decision: { estimatedTokenCount, reason: "not_triggered", thresholdTokens }, messages };
  }

  const minSavings = positiveInt(config.minTokenSavings) ?? DEFAULT_MICROCOMPACT_MIN_TOKEN_SAVINGS;
  // Stage-1 progressive shedding (specs/dec-2026-audit-council-upgrades.md): drop stale reasoning
  // blocks on older completed assistant turns before clearing verbatim code/tool results.
  let shed: ReturnType<typeof shedStaleAssistantReasoning> | undefined;
  if (trigger === MicrocompactTrigger.TokenPressure) {
    shed = shedStaleAssistantReasoning(messages, {
      protectedFromIndex: opaqueReasoningTurnStart(messages),
      targetTokens: thresholdTokens,
      overheadTokenCount,
    });
    if (shed.blocksDropped > 0 && thresholdTokens !== undefined && shed.tokensSaved >= minSavings) {
      const afterTotal = estimateMessageTokens(messages) + overheadTokenCount;
      if (afterTotal < thresholdTokens) {
        return {
          decision: { estimatedTokenCount, reason: "applied", thresholdTokens, trigger },
          messages,
          payload: {
            clearedMessageCount: shed.messagesTouched,
            clearedToolCallIds: [],
            keptToolCallIds: [],
            postMicrocompactTokenCount: afterTotal,
            preMicrocompactTokenCount: estimatedTokenCount,
            strategy: MicrocompactStrategy.LocalToolResultClear,
            tokensSaved: shed.tokensSaved,
            trigger,
          },
        };
      }
    }
  }

  const candidateGroups = collectCompactableToolResultGroups(messages, config);
  const shedApplied = Boolean(shed && shed.blocksDropped > 0 && shed.tokensSaved >= minSavings);
  const reasoningOnlyResult = (keptIds: ToolCallId[]): LocalMicrocompactResult<T> => ({
    decision: { estimatedTokenCount, reason: "applied", thresholdTokens, trigger },
    messages,
    payload: {
      clearedMessageCount: shed!.messagesTouched,
      clearedToolCallIds: [],
      keptToolCallIds: keptIds,
      postMicrocompactTokenCount: estimateMessageTokens(messages) + overheadTokenCount,
      preMicrocompactTokenCount: estimatedTokenCount,
      strategy: MicrocompactStrategy.LocalToolResultClear,
      tokensSaved: shed!.tokensSaved,
      trigger,
    },
  });
  if (candidateGroups.length === 0) {
    if (shedApplied) return reasoningOnlyResult([]);
    return { decision: { estimatedTokenCount, reason: "no_candidates", thresholdTokens, trigger }, messages };
  }
  const keepCount = positiveInt(config.keepRecentToolResults) ?? DEFAULT_MICROCOMPACT_KEEP_RECENT_TOOL_RESULTS;
  const clearGroupCount = Math.max(0, candidateGroups.length - Math.max(1, keepCount));
  if (clearGroupCount === 0) {
    if (shedApplied) {
      return reasoningOnlyResult(
        candidateGroups.flat().map((candidate) => candidate.toolCallId as ToolCallId),
      );
    }
    return { decision: { estimatedTokenCount, reason: "nothing_to_clear", thresholdTokens, trigger }, messages };
  }
  const toClear = candidateGroups.slice(0, clearGroupCount).flat();
  const toKeep = candidateGroups.slice(clearGroupCount).flat();
  const elided = elideToolOutputs(messages, toClear, config.elision);
  if (elisionTouched(elided) > 0) {
    const elidedMessageTokenCount = estimateMessageTokens(messages);
    const elidedTokenCount = elidedMessageTokenCount + overheadTokenCount;
    const saved = Math.max(0, messageTokenCount - elidedMessageTokenCount);
    if (
      trigger === MicrocompactTrigger.TokenPressure &&
      thresholdTokens !== undefined &&
      elidedTokenCount < thresholdTokens &&
      saved >= minSavings
    ) {
      const ids = [...elided.supersededToolCallIds, ...elided.repeatedToolCallIds, ...elided.trimmedToolCallIds];
      return {
        decision: { estimatedTokenCount, reason: "applied", thresholdTokens, trigger },
        messages,
        payload: {
          clearedMessageCount: ids.length + (shed?.messagesTouched ?? 0),
          clearedToolCallIds: ids as ToolCallId[],
          keptToolCallIds: [...toClear, ...toKeep]
            .map((candidate) => candidate.toolCallId)
            .filter((id) => !ids.includes(id)) as ToolCallId[],
          elision: elisionPayload(elided),
          postMicrocompactTokenCount: elidedTokenCount,
          preMicrocompactTokenCount: estimatedTokenCount,
          strategy: MicrocompactStrategy.LocalToolResultClear,
          tokensSaved: saved,
          trigger,
        },
      };
    }
  }
  for (const candidate of toClear) {
    const message = messages[candidate.index];
    if (!message) continue;
    messages[candidate.index] = {
      ...message,
      content: buildClearedToolResultContent(),
    };
  }

  const postMessageTokenCount = estimateMessageTokens(messages);
  const postTokenCount = postMessageTokenCount + overheadTokenCount;
  const tokensSaved = Math.max(0, messageTokenCount - postMessageTokenCount);
  if (tokensSaved < minSavings) {
    return {
      decision: { estimatedTokenCount, reason: "below_min_savings", thresholdTokens, trigger },
      messages: input.messages.map(cloneLocalMicrocompactMessage),
    };
  }

  return {
    decision: { estimatedTokenCount, reason: "applied", thresholdTokens, trigger },
    messages,
    payload: {
      clearedMessageCount: toClear.length + (shed?.messagesTouched ?? 0),
      clearedToolCallIds: toClear.map((candidate) => candidate.toolCallId as ToolCallId),
      ...(elisionTouched(elided) > 0 ? { elision: elisionPayload(elided) } : {}),
      keptToolCallIds: toKeep.map((candidate) => candidate.toolCallId as ToolCallId),
      postMicrocompactTokenCount: postTokenCount,
      preMicrocompactTokenCount: estimatedTokenCount,
      strategy: MicrocompactStrategy.LocalToolResultClear,
      tokensSaved,
      trigger,
    },
  };
}

function elisionPayload(stats: ElisionStats): NonNullable<LocalMicrocompactBoundaryPayload["elision"]> {
  return {
    supersededCount: stats.supersededToolCallIds.length,
    repeatedCount: stats.repeatedToolCallIds.length,
    trimmedCount: stats.trimmedToolCallIds.length,
    charsSaved: stats.charsSaved,
  };
}

function resolveMicrocompactTrigger(input: {
  config: LocalMicrocompactPolicyConfig;
  estimatedTokenCount: number;
  lastAssistantCompletedAtMs?: number;
  memoryPressureTriggered?: boolean;
  nowMs?: number;
  thresholdTokens?: number;
}): MicrocompactTrigger | undefined {
  if (input.memoryPressureTriggered === true) {
    return MicrocompactTrigger.TokenPressure;
  }
  const idleThresholdMinutes =
    positiveInt(input.config.idleThresholdMinutes) ?? DEFAULT_MICROCOMPACT_IDLE_THRESHOLD_MINUTES;
  if (
    input.lastAssistantCompletedAtMs !== undefined &&
    Number.isFinite(input.lastAssistantCompletedAtMs)
  ) {
    const elapsedMs = (input.nowMs ?? Date.now()) - input.lastAssistantCompletedAtMs;
    if (elapsedMs > idleThresholdMinutes * 60_000) {
      return MicrocompactTrigger.TimeBased;
    }
  }

  if (input.thresholdTokens !== undefined && input.estimatedTokenCount >= input.thresholdTokens) {
    return MicrocompactTrigger.TokenPressure;
  }

  return undefined;
}

function collectCompactableToolResultGroups<T extends LocalMicrocompactMessage>(
  messages: readonly T[],
  config: LocalMicrocompactPolicyConfig,
): ToolResultCandidate[][] {
  const compactableTools = new Set(
    config.compactableToolNames ?? DEFAULT_MICROCOMPACT_COMPACTABLE_TOOLS,
  );
  const clearErrorResults = config.clearErrorResults === true;
  const groups: ToolResultCandidate[][] = [];
  let currentGroup: ToolResultCandidate[] | undefined;
  // The items after the last user message of a turn with opaque provider reasoning stay untouched
  // (specs/openai-responses-stateless-reasoning.md, "Context management").
  const protectedFrom = opaqueReasoningTurnStart(messages);

  const flushCurrentGroup = (): void => {
    if (currentGroup && currentGroup.length > 0) {
      groups.push(currentGroup);
    }
    currentGroup = undefined;
  };

  messages.forEach((message, index) => {
    if (message.role === "assistant" && message.toolCalls && message.toolCalls.length > 0) {
      flushCurrentGroup();
      currentGroup = [];
      return;
    }

    if (message.role !== "tool") return;
    if (protectedFrom !== undefined && index > protectedFrom) return;
    if (!message.toolCallId || !message.toolName) return;
    if (!compactableTools.has(message.toolName)) return;
    if (message.isError && !clearErrorResults) return;
    if (isMicrocompactClearedToolResultContent(message.content)) return;
    if (isPersistedOutputStub(message.content)) return;
    if (hasMediaToolResultContent(message.content)) return;

    if (!currentGroup) {
      groups.push([{ index, toolCallId: message.toolCallId }]);
      return;
    }

    currentGroup.push({ index, toolCallId: message.toolCallId });
  });

  flushCurrentGroup();
  return groups;
}

/** Index of the last user message when an assistant step after it carries opaque provider reasoning. */
function opaqueReasoningTurnStart(messages: readonly LocalMicrocompactMessage[]): number | undefined {
  let lastUser = -1;
  messages.forEach((message, index) => {
    if (message.role === "user" && !message.toolCallId) lastUser = index;
  });
  const opaque = messages.slice(lastUser + 1).some(
    (message) =>
      message.role === "assistant" &&
      Array.isArray(message.content) &&
      message.content.some((block) => block.type === "reasoning" && hasOpaqueReasoningBinding(block.providerOptions)),
  );
  return opaque ? lastUser : undefined;
}

/** Orvlet's record of a provider-bound reasoning item (adapters `openai-reasoning-binding.ts`). */
function hasOpaqueReasoningBinding(providerOptions: unknown): boolean {
  const orvlet = (providerOptions as { orvlet?: { openaiReasoningBinding?: unknown } } | undefined)?.orvlet;
  return Boolean(orvlet?.openaiReasoningBinding && typeof orvlet.openaiReasoningBinding === "object");
}

function buildClearedToolResultContent(): ModelMessageContent {
  return MICROCOMPACT_CLEARED_TOOL_RESULT_MESSAGE;
}

function isMicrocompactClearedToolResultContent(content: ModelMessageContent): boolean {
  return modelMessageContentToText(content) === MICROCOMPACT_CLEARED_TOOL_RESULT_MESSAGE;
}

/**
 * Returns true when tool output is already an artifact stub (`<persisted-output>...</persisted-output>`),
 * so microcompaction preserves the saved artifact path pointer instead of replacing it with a
 * cleared placeholder (`specs/qwen-execution-hardening.md`).
 */
export function isPersistedOutputStub(content: ModelMessageContent): boolean {
  return modelMessageContentToText(content).trimStart().startsWith("<persisted-output>");
}

function hasMediaToolResultContent(content: ModelMessageContent): boolean {
  if (!Array.isArray(content)) return false;
  return content.some((block) => {
    if (!block || typeof block !== "object" || !("type" in block)) return false;
    // video and image/file Protected Media: Read The video result will be discarded microcompact to clean.
    return block.type === "image" || block.type === "video" || block.type === "file";
  });
}

function cloneLocalMicrocompactMessage<T extends LocalMicrocompactMessage>(message: T): T {
  return {
    ...message,
    content: cloneContent(message.content),
    toolCalls: message.toolCalls?.map((toolCall) => ({ ...toolCall })),
  };
}

function cloneContent(content: ModelMessageContent): ModelMessageContent {
  if (typeof content === "string") return content;
  return content.map((block) => {
    if ("source" in block && block.source) {
      return { ...block, source: { ...block.source } };
    }
    if ("providerOptions" in block && block.providerOptions) {
      return { ...block, providerOptions: { ...block.providerOptions } };
    }
    return { ...block };
  }) as ModelMessageContent;
}

function positiveInt(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value) || value < 0) return undefined;
  return Math.floor(value);
}
