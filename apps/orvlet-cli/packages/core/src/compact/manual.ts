import { CompactTrigger } from "@orvlet/contracts";
import { ESTIMATED_TOKEN_CHAR_DIVISOR } from "@orvlet/shared";
import type {
  CompactBoundaryPayload,
  CompactPhase,
  CompactPreservedSegment,
  CompactReason,
  CompactTrigger as CompactTriggerValue,
  MessageId,
  ModelMessageContent,
  TraceContext,
} from "@orvlet/contracts";
import { modelMessageContentBlockToText, modelMessageContentToText } from "@orvlet/contracts";
import { groupByAssistantStartedRounds } from "./rounds.js";

const EMPTY_TOOL_CALL_INPUT_JSON = "{}";

export interface CompactModelMessage {
  role: string;
  content: ModelMessageContent;
  toolCalls?: readonly {
    name: string;
    input: unknown;
  }[];
}

export interface TokenUsageLike {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  reasoningTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

export interface BuildManualCompactBoundaryInput {
  autoCompactThreshold?: number;
  boundaryId: string;
  compactReason?: CompactReason;
  customInstructions?: string;
  keptMessageCount?: number;
  lastSummarizedMessageId?: MessageId;
  phase?: CompactPhase;
  postCompactTokenCount?: number;
  preservedSegment?: CompactPreservedSegment;
  preCompactTokenCount: number;
  summarizedMessageCount: number;
  summaryMessageId: MessageId;
  summarySource?: CompactBoundaryPayload["summarySource"];
  traceContext: TraceContext;
  trigger?: CompactTriggerValue;
  truePostCompactTokenCount?: number;
  willRetriggerNextTurn?: boolean;
}

export const MAX_COMPACT_PROMPT_TOO_LONG_RETRIES = 3;
export const COMPACT_PROMPT_TOO_LONG_RETRY_MARKER =
  "[earlier conversation truncated for compaction retry]";
export const COMPACT_PROMPT_TOO_LONG_USER_MESSAGE =
  "Conversation too long to compact automatically. Try /compact again after narrowing the active context.";

export function getMessagesToSummarize(
  messages: readonly CompactModelMessage[],
): CompactModelMessage[] {
  return messages
    .filter((message) => !isContextPrefixMessage(message))
    .map((message) => ({ ...message }));
}

export function hasEnoughMessagesToCompact(messages: readonly CompactModelMessage[]): boolean {
  const messagesToSummarize = getMessagesToSummarize(messages);
  return (
    groupMessagesByCompactRound(messagesToSummarize).length >= 2 &&
    messagesToSummarize.some((message) => message.role === "assistant")
  );
}

export function buildManualCompactBoundary(
  input: BuildManualCompactBoundaryInput,
): CompactBoundaryPayload {
  return {
    boundaryId: input.boundaryId,
    trigger: input.trigger ?? CompactTrigger.Manual,
    phase: input.phase,
    compactReason: input.compactReason,
    summarySource: input.summarySource ?? "model",
    preCompactTokenCount: input.preCompactTokenCount,
    postCompactTokenCount: input.postCompactTokenCount,
    truePostCompactTokenCount: input.truePostCompactTokenCount,
    autoCompactThreshold: input.autoCompactThreshold,
    willRetriggerNextTurn: input.willRetriggerNextTurn,
    summarizedMessageCount: input.summarizedMessageCount,
    keptMessageCount: input.keptMessageCount ?? 0,
    lastSummarizedMessageId: input.lastSummarizedMessageId,
    preservedSegment: input.preservedSegment,
    summaryMessageIds: [input.summaryMessageId],
    customInstructions: input.customInstructions !== undefined,
    traceId: input.traceContext.traceId,
    turnId: input.traceContext.turnId,
  };
}

export function estimateMessageTokens(messages: readonly CompactModelMessage[]): number {
  return messages.reduce((total, message) => {
    const contentText = modelMessageContentToTokenEstimateText(message.content);
    let tokens = estimateTextTokensCjkAware(contentText);
    // assistant toolCalls live outside content; include their serialized payload in token estimates.
    for (const toolCall of message.toolCalls ?? []) {
      tokens += estimateTextTokensCjkAware(
        toolCall.name + stringifyToolCallInputForTokenEstimate(toolCall.input),
      );
    }
    return total + tokens;
  }, 0);
}

/**
 * CJK-aware token estimator (`specs/qwen-execution-hardening.md`): counts ASCII characters at
 * `1 / ESTIMATED_TOKEN_CHAR_DIVISOR` (identical to `ceil(chars / 4)` for pure ASCII) and
 * non-ASCII / CJK code units at `1.5` tokens/char to prevent 39–54% multilingual under-counting.
 */
export function estimateTextTokensCjkAware(text: string): number {
  if (text.length === 0) return 0;
  let asciiChars = 0;
  let nonAsciiChars = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) <= 0x7f) asciiChars += 1;
    else nonAsciiChars += 1;
  }
  return Math.ceil(asciiChars / ESTIMATED_TOKEN_CHAR_DIVISOR + nonAsciiChars * 1.5);
}

function stringifyToolCallInputForTokenEstimate(input: unknown): string {
  try {
    return JSON.stringify(input ?? {}) ?? EMPTY_TOOL_CALL_INPUT_JSON;
  } catch {
    // tool_use Analyse falls down to empty objects JSON It says, it is estimator The estimate.
    // Orvlet Model entries may still contain unknown content; unusual entries cannot interrupt local budget estimates compact.
    return EMPTY_TOOL_CALL_INPUT_JSON;
  }
}

function modelMessageContentToTokenEstimateText(content: ModelMessageContent): string {
  if (typeof content === "string") return content;

  // modelMessageContentToText It’s “visible” project, it’s intentionally hiding reasoning;
  // compact fallback But consider it as provider The volume of the text, resulting in no usage anchor when reasoning all counted 0.
  // token Use independent projections to avoid changing the original text, memory, The errors of the text have both the consumer’s meaning.
  return content
    .map((block) =>
      block.type === "reasoning" ? block.text : modelMessageContentBlockToText(block),
    )
    .filter(Boolean)
    .join("\n\n");
}

function isContextPrefixMessage<T extends CompactModelMessage>(message: T): boolean {
  return (
    message.role === "system" ||
    (message.role === "user" &&
      modelMessageContentToText(message.content).trimStart().startsWith("<system-reminder>"))
  );
}

function groupMessagesByCompactRound<T extends CompactModelMessage>(messages: readonly T[]): T[][] {
  return groupByAssistantStartedRounds(messages, (message) => message.role);
}

export function getUsageTotalTokens(usage?: TokenUsageLike): number {
  const inputTokens =
    usage?.inputTokens ?? (usage?.cacheReadTokens ?? 0) + (usage?.cacheWriteTokens ?? 0);
  return usage?.totalTokens ?? inputTokens + (usage?.outputTokens ?? 0);
}

export function createCompactBoundaryId(
  randomUUID: () => string = () => crypto.randomUUID(),
): string {
  return `compact_${randomUUID()}`;
}
