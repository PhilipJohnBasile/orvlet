import { adapterAppendedMessageEntries } from "../../agent/adapter-appended-messages.js";
import { isSkillReattachEntry } from "../skill-reattach.js";
import type { RuntimeModelTextResult } from "../types.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { createMessageId, createPartId } from "../deps.js";
import { toTokenUsageInfo } from "../helpers/index.js";
import {
  OUTPUT_TOKEN_CONTINUATION_SOURCE, buildAssistantEntries, countContextPrefixMessages,
  createRuntimeAssistantEntry, createRuntimeUserEntry, hasAssistantReasoningContent,
  hasOrderedAssistantHistoryBlocks, withSignedReasoningReset,
  type AssistantHistoryBlock, type RuntimeMessageEntry,
} from "../../agent/message-history.js";
import { buildProjectionAnchor } from "./projection-anchor.js";
import type { RegularTurnLoopState, TurnRequestState } from "./turn-loop-state.js";

export const OUTPUT_TOKEN_CONTINUE_PROMPT =
  "Generation stopped at the output token limit. Continue right where the previous reply cut off without recapping or apologizing, and split remaining edits into smaller chunks.";

export const REASONING_TRUNCATED_CONTINUE_PROMPT =
  "Your reasoning hit the output token limit before producing a final response. Conclude your reasoning now and output the final answer or tool call directly.";

export const OUTPUT_TOKEN_LIMIT_ERROR_MESSAGE =
  "The model's response exceeded the output token maximum.";

export const DEFAULT_MAX_OUTPUT_TOKEN_CONTINUATIONS = 3;
export const HIGH_REASONING_MAX_OUTPUT_TOKEN_CONTINUATIONS = 5;
export const MIN_STEP_DOWN_THINKING_BUDGET_TOKENS = 1_024;

const REASONING_EFFORT_LADDER = ["max", "high", "medium", "low", "minimal"] as const;
const HIGH_REASONING_EFFORT_LEVELS = new Set(["high", "max", "xhigh", "extra_high"]);
const NON_REASONING_EFFORT_LEVELS = new Set(["off", "disabled", "none"]);
const OUTPUT_LIMIT_RAW_REASONS = new Set(["max_tokens", "max_output_tokens", "model_context_window_exceeded", "reasoning_loop_guard"]);

interface OutputTokenRecoveryBaseline {
  initialReasoningLevel: string | undefined; modelEffortSteppedDown: boolean;
  steppedDownModelKey?: string; restoreReasoningLevel?: string; preStepDownModel?: RegularTurnLoopState["model"];
}
const recoveryBaselines = new WeakMap<TurnRequestState, OutputTokenRecoveryBaseline>();
const modelIdentityKey = (model: Pick<RegularTurnLoopState["model"], "providerId" | "modelId">): string =>
  `${String(model.providerId)}\0${String(model.modelId)}`;

type OutputTokenContinuationDecision = "continue" | "exhausted" | "none";

export interface ReasoningOnlyTruncationInput {
  finishReason: string | undefined; rawFinishReason?: string | undefined; text?: string | undefined;
  textLength?: number | undefined; toolCallCount?: number | undefined;
  reasoning?: readonly { text?: string; providerOptions?: Record<string, unknown> }[] | undefined;
  reasoningTokens?: number | undefined;
}

export interface ContinuationReasoningStepDown {
  continuationAttempt: number; previousReasoningLevel?: string; nextReasoningLevel: string;
  previousThinkingBudgetTokens?: number; nextThinkingBudgetTokens?: number;
  budgetScaleFactor: number; reasoningOnlyTruncation: boolean;
}

export interface AppendOutputTokenContinuationOptions {
  reasoningOnlyTruncation?: boolean; reasoningLevel?: string; thinkingBudgetTokens?: number; rawFinishReason?: string;
}

export const isHighReasoningEffortLevel = (reasoningLevel: string | undefined): boolean =>
  reasoningLevel !== undefined && HIGH_REASONING_EFFORT_LEVELS.has(reasoningLevel.trim().toLowerCase());

/** Returns true when a step hit an output-token limit (or reasoning-loop guard) with reasoning only. */
export function isReasoningOnlyTruncation(input: ReasoningOnlyTruncationInput): boolean {
  if ((input.toolCallCount ?? 0) > 0 || !isOutputTokenLimitFinishReason(input.finishReason, input.rawFinishReason)) return false;
  const visibleTextLength = input.textLength ?? (typeof input.text === "string" ? input.text.trim().length : 0);
  if (visibleTextLength > 0) return false;
  const hasReasoningBlocks = (input.reasoning ?? []).some(
    (b) => (typeof b.text === "string" && b.text.trim().length > 0) || (b.providerOptions !== undefined && Object.keys(b.providerOptions).length > 0),
  );
  const hasReasoningUsage = typeof input.reasoningTokens === "number" && Number.isFinite(input.reasoningTokens) && input.reasoningTokens > 0;
  return hasReasoningBlocks || hasReasoningUsage || input.rawFinishReason === "reasoning_loop_guard";
}

/** Scales output-token continuation budget: 3 default, up to 5 for high/max reasoning turns with step-down. */
export function resolveMaxOutputTokenContinuations(input?: {
  reasoningLevel?: string | undefined; reasoningOnlyTruncation?: boolean | undefined; allowStepDown?: boolean | undefined;
}): number {
  if (input?.allowStepDown === false) return DEFAULT_MAX_OUTPUT_TOKEN_CONTINUATIONS;
  return isHighReasoningEffortLevel(input?.reasoningLevel) ? HIGH_REASONING_MAX_OUTPUT_TOKEN_CONTINUATIONS : DEFAULT_MAX_OUTPUT_TOKEN_CONTINUATIONS;
}

/** Computes effort/thinking-budget step-down metadata for continuation retries. */
export function resolveContinuationReasoningStepDown(input: {
  continuationCount: number; reasoningLevel?: string | undefined;
  thinkingBudgetTokens?: number | undefined; reasoningOnlyTruncation?: boolean | undefined;
}): ContinuationReasoningStepDown {
  const continuationAttempt = Math.max(1, Math.floor(input.continuationCount) + 1);
  const normalized = input.reasoningLevel?.trim().toLowerCase();
  const startIndex =
    normalized === "xhigh" || normalized === "extra_high" || normalized === "max" ? 0
      : normalized === "high" ? 1
        : normalized === "medium" ? 2
          : normalized === "low" ? 3
            : normalized === "minimal" || (normalized !== undefined && NON_REASONING_EFFORT_LEVELS.has(normalized)) ? 4 : 1;
  const nextReasoningLevel = REASONING_EFFORT_LADDER[Math.min(REASONING_EFFORT_LADDER.length - 1, startIndex + continuationAttempt)]!;
  const budgetScaleFactor = 0.5 ** continuationAttempt;
  const previousThinkingBudgetTokens =
    input.thinkingBudgetTokens !== undefined && Number.isFinite(input.thinkingBudgetTokens) && input.thinkingBudgetTokens > 0
      ? Math.floor(input.thinkingBudgetTokens)
      : undefined;
  const nextThinkingBudgetTokens =
    previousThinkingBudgetTokens !== undefined
      ? Math.min(previousThinkingBudgetTokens, Math.max(Math.min(MIN_STEP_DOWN_THINKING_BUDGET_TOKENS, previousThinkingBudgetTokens), Math.floor(previousThinkingBudgetTokens * budgetScaleFactor)))
      : undefined;
  return {
    continuationAttempt,
    ...(input.reasoningLevel ? { previousReasoningLevel: input.reasoningLevel } : {}),
    nextReasoningLevel,
    ...(previousThinkingBudgetTokens !== undefined ? { previousThinkingBudgetTokens } : {}),
    ...(nextThinkingBudgetTokens !== undefined ? { nextThinkingBudgetTokens } : {}),
    budgetScaleFactor,
    reasoningOnlyTruncation: input.reasoningOnlyTruncation === true,
  };
}

export function classifyOutputTokenContinuation(input: {
  finishReason: string | undefined; rawFinishReason: string | undefined; toolCallCount: number;
  continuationCount: number; reasoningLevel?: string | undefined; reasoningOnlyTruncation?: boolean | undefined;
}): OutputTokenContinuationDecision {
  if (input.toolCallCount > 0 || !isOutputTokenLimitFinishReason(input.finishReason, input.rawFinishReason)) return "none";
  const maxContinuations = resolveMaxOutputTokenContinuations({ reasoningLevel: input.reasoningLevel, reasoningOnlyTruncation: input.reasoningOnlyTruncation });
  return input.continuationCount < maxContinuations ? "continue" : "exhausted";
}

export const isOutputTokenLimitFinishReason = (finishReason: string | undefined, rawFinishReason: string | undefined): boolean =>
  finishReason === "length" || OUTPUT_LIMIT_RAW_REASONS.has(rawFinishReason ?? "");

const createPersistedOutputTokenContinuationEntry = (prompt: string): RuntimeMessageEntry => ({
  message: { role: "user", content: prompt },
  metadata: { source: OUTPUT_TOKEN_CONTINUATION_SOURCE },
});

const createLegacyTurnLocalContinuationEntry = (prompt: string): RuntimeMessageEntry => ({
  ...createRuntimeUserEntry(prompt),
  queryScope: "output_token_continuation",
});

function detectReasoningOnlyTruncationFromEntries(entries: readonly RuntimeMessageEntry[], modelResponse?: string): boolean {
  if (typeof modelResponse === "string" && modelResponse.trim().length > 0) return false;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (!entry || entry.kind === "attachment") continue;
    if (entry.message.role !== "assistant" || (entry.message.toolCalls?.length ?? 0) > 0) return false;
    const content = entry.message.content;
    if (typeof content === "string") return content.trim().length === 0 && (entry.tokens?.reasoning ?? 0) > 0;
    if (content.some((block) => block.type === "text" && block.text.trim().length > 0)) return false;
    return content.some((block) => block.type === "reasoning" && hasAssistantReasoningContent(block)) || (entry.tokens?.reasoning ?? 0) > 0;
  }
  return false;
}

export function resolveOutputTokenContinuationReasoningLevel(
  state: Pick<RegularTurnLoopState, "model" | "turnRequestState">,
): string | undefined {
  if (state.turnRequestState.outputTokenContinuationCount > 0) {
    const baseline = recoveryBaselines.get(state.turnRequestState);
    if (baseline) return baseline.initialReasoningLevel;
    if (state.turnRequestState.initialOutputReasoningLevel !== undefined) return state.turnRequestState.initialOutputReasoningLevel;
  }
  return state.turnRequestState.initialOutputReasoningLevel ?? state.model?.options?.reasoningLevel;
}

function applyStepDownToStateModel(
  state: RegularTurnLoopState,
  stepDown: ContinuationReasoningStepDown,
  baseline: OutputTokenRecoveryBaseline,
): void {
  const model = state.model;
  if (!model || typeof model.bind !== "function") return;
  const currentLevel = model.options?.reasoningLevel;
  const currentNormalized = currentLevel?.trim().toLowerCase();
  if (currentNormalized !== undefined && NON_REASONING_EFFORT_LEVELS.has(currentNormalized)) return;
  const supported = model.optionSpecs?.reasoningLevel?.values;
  if (!Array.isArray(supported) || supported.length === 0) return;
  const startIdx = REASONING_EFFORT_LADDER.indexOf(stepDown.nextReasoningLevel as (typeof REASONING_EFFORT_LADDER)[number]);
  const candidates = startIdx >= 0 ? REASONING_EFFORT_LADDER.slice(startIdx) : [stepDown.nextReasoningLevel];
  let chosen = candidates.find((candidate) => supported.some((allowed) => allowed.toLowerCase() === candidate));
  if (!chosen && startIdx > 0) {
    const currentIdx = currentNormalized === undefined ? 1
      : currentNormalized === "xhigh" || currentNormalized === "extra_high" || currentNormalized === "max" ? 0
        : REASONING_EFFORT_LADDER.indexOf(currentNormalized as (typeof REASONING_EFFORT_LADDER)[number]);
    if (currentIdx >= 0) {
      for (let idx = startIdx - 1; idx > currentIdx; idx -= 1) {
        const candidate = REASONING_EFFORT_LADDER[idx]!;
        if (supported.some((allowed) => allowed.toLowerCase() === candidate)) { chosen = candidate; break; }
      }
    }
  }
  if (!chosen) return;
  const exactValue = supported.find((allowed) => allowed.toLowerCase() === chosen) ?? chosen;
  if (model.options?.reasoningLevel === exactValue) return;
  if (!baseline.modelEffortSteppedDown) {
    baseline.modelEffortSteppedDown = true;
    baseline.steppedDownModelKey = modelIdentityKey(model);
    baseline.restoreReasoningLevel = currentLevel;
    baseline.preStepDownModel = model;
  }
  state.model = model.bind({ ...model.options, reasoningLevel: exactValue });
}

export function restoreOutputTokenRecoveryModel(state: Pick<RegularTurnLoopState, "model" | "turnRequestState">): void {
  const baseline = recoveryBaselines.get(state.turnRequestState);
  if (!baseline) return;
  recoveryBaselines.delete(state.turnRequestState);
  if (!baseline.modelEffortSteppedDown || !state.model) return;
  if (baseline.steppedDownModelKey && modelIdentityKey(state.model) !== baseline.steppedDownModelKey) return;
  if (baseline.restoreReasoningLevel !== undefined) {
    if (typeof state.model.bind === "function" && state.model.options?.reasoningLevel !== baseline.restoreReasoningLevel) {
      state.model = state.model.bind({ ...state.model.options, reasoningLevel: baseline.restoreReasoningLevel });
    }
    return;
  }
  if (baseline.preStepDownModel) state.model = baseline.preStepDownModel;
}

function isTurnLocalRequestEntry(entry: RuntimeMessageEntry): boolean {
  return entry.kind === "attachment"
    ? entry.metadata.source === "feedback_report_offer" || entry.metadata.source === "project_interview" || isSkillReattachEntry(entry)
    : entry.queryScope === "output_token_continuation";
}

/** Shared canonical-history and recording boundary; active provider requests retain these entries. */
export function filterTurnLocalRequestEntries(entries: readonly RuntimeMessageEntry[]): readonly RuntimeMessageEntry[] {
  return entries.findIndex(isTurnLocalRequestEntry) < 0 ? entries : entries.filter((entry) => !isTurnLocalRequestEntry(entry));
}

export function preserveCanonicalContextPrefix(
  currentCanonicalEntries: readonly RuntimeMessageEntry[],
  turnLocalEntries: readonly RuntimeMessageEntry[],
): readonly RuntimeMessageEntry[] {
  return [
    ...currentCanonicalEntries.slice(0, countContextPrefixMessages(currentCanonicalEntries)),
    ...turnLocalEntries.slice(countContextPrefixMessages(turnLocalEntries)),
  ];
}

export function appendTurnRequestEntries(state: TurnRequestState, entries: readonly RuntimeMessageEntry[]): void {
  if (entries.length > 0) state.entries = [...state.entries, ...entries];
}

export function commitTurnRequestEntries(
  runtime: AgentRuntimeInternal,
  state: TurnRequestState,
  entries: readonly RuntimeMessageEntry[],
): void {
  if (entries.length === 0) return;
  runtime.messageHistory.addEntries(entries);
  appendTurnRequestEntries(state, entries);
}

/**
 * Extracts ordered assistant history blocks from a live model result when every reasoning, text,
 * and tool-call block carries a valid `blockIndex`; returns `undefined` for legacy unnumbered steps.
 */
export function buildOrderedAssistantHistoryBlocks(
  result: Pick<RuntimeModelTextResult, "reasoning" | "text" | "textBlocks">,
  toolCalls: Parameters<typeof createRuntimeAssistantEntry>[1],
): AssistantHistoryBlock[] | undefined {
  const textBlocks = result.textBlocks ?? (result.text.length === 0 ? [] : undefined);
  if (!textBlocks) return undefined;
  const blocks: AssistantHistoryBlock[] = [
    ...(result.reasoning ?? []).map((block): AssistantHistoryBlock => ({ kind: "content", block })),
    ...textBlocks.map((block): AssistantHistoryBlock => ({ kind: "content", block })),
    ...(toolCalls ?? []).map((call): AssistantHistoryBlock => ({ kind: "tool", call })),
  ];
  return blocks.length > 0 && hasOrderedAssistantHistoryBlocks(blocks) ? blocks : undefined;
}

/** Stamps `signedReasoningReset: true` on the first assistant entry when the step succeeded after signature repair. */
export function markRepairedStep(
  entries: readonly RuntimeMessageEntry[],
  result: Pick<RuntimeModelTextResult, "signedReasoningReset">,
): RuntimeMessageEntry[] {
  return result.signedReasoningReset ? withSignedReasoningReset(entries) : [...entries];
}

export function commitAssistantToTurnRequest(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  result: RuntimeModelTextResult,
  toolCalls: Parameters<typeof createRuntimeAssistantEntry>[1],
): boolean {
  // Provider metadata may report a different serving model; always bind assistant attribution to
  // the turn's bound Model so replay checks match consistently across live turns and cold resume.
  const modelRef = { providerId: state.model.providerId, modelId: state.model.modelId };
  const orderedBlocks = buildOrderedAssistantHistoryBlocks(result, toolCalls);
  if (orderedBlocks) {
    const entries = buildAssistantEntries({ blocks: orderedBlocks, model: modelRef, tokens: toTokenUsageInfo(result.usage) });
    if (entries.length === 0) return false;
    commitTurnRequestEntries(runtime, state.turnRequestState, [
      ...adapterAppendedMessageEntries(result.appendedMessages),
      ...markRepairedStep(entries, result),
    ]);
    return true;
  }

  const reasoning = result.reasoning?.filter(hasAssistantReasoningContent);
  if (state.modelResponse.length === 0 && (reasoning?.length ?? 0) === 0 && (toolCalls?.length ?? 0) === 0) return false;
  const legacyEntries = markRepairedStep(
    [createRuntimeAssistantEntry(state.modelResponse, toolCalls, reasoning, modelRef, toTokenUsageInfo(result.usage))],
    result,
  );
  commitTurnRequestEntries(runtime, state.turnRequestState, [
    ...adapterAppendedMessageEntries(result.appendedMessages),
    ...legacyEntries,
  ]);
  return true;
}

export { hasAssistantReasoningContent };

/**
 * Appends an output-token continuation `Continue` prompt after a truncated assistant step.
 *
 * When invoked with `(runtime, state)`, persists the continuation as a hidden `model-only` user
 * message in the session store (without moving `latestConversationMessageId`) and commits it to
 * canonical `MessageHistory` so subsequent turns and cold-resumed sessions produce a byte-identical
 * prompt prefix.
 *
 * Single-argument `(state)` overload is preserved for synchronous turn-request unit tests.
 */
export function appendOutputTokenContinuation(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  options?: AppendOutputTokenContinuationOptions,
): Promise<RuntimeMessageEntry>;
export function appendOutputTokenContinuation(state: TurnRequestState, options?: AppendOutputTokenContinuationOptions): void;
export function appendOutputTokenContinuation(
  runtimeOrState: AgentRuntimeInternal | TurnRequestState,
  maybeStateOrOptions?: RegularTurnLoopState | AppendOutputTokenContinuationOptions,
  maybeOptions?: AppendOutputTokenContinuationOptions,
): Promise<RuntimeMessageEntry> | void {
  if (maybeStateOrOptions === undefined || !("turnRequestState" in maybeStateOrOptions)) {
    const state = runtimeOrState as TurnRequestState;
    const options = maybeStateOrOptions as AppendOutputTokenContinuationOptions | undefined;
    const reasoningOnly = options?.reasoningOnlyTruncation
      ?? (options?.rawFinishReason === "reasoning_loop_guard" || detectReasoningOnlyTruncationFromEntries(state.entries));
    appendTurnRequestEntries(state, [
      createLegacyTurnLocalContinuationEntry(reasoningOnly ? REASONING_TRUNCATED_CONTINUE_PROMPT : OUTPUT_TOKEN_CONTINUE_PROMPT),
    ]);
    state.outputTokenContinuationCount += 1;
    return;
  }
  return persistAndAppendOutputTokenContinuation(runtimeOrState as AgentRuntimeInternal, maybeStateOrOptions, maybeOptions);
}

async function persistAndAppendOutputTokenContinuation(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  options?: AppendOutputTokenContinuationOptions,
): Promise<RuntimeMessageEntry> {
  const reasoningOnly = options?.reasoningOnlyTruncation
    ?? (options?.rawFinishReason === "reasoning_loop_guard"
      || detectReasoningOnlyTruncationFromEntries(state.turnRequestState.entries, state.modelResponse));
  const startingNewRecovery = state.turnRequestState.outputTokenContinuationCount === 0;
  const existingBaseline = startingNewRecovery ? undefined : recoveryBaselines.get(state.turnRequestState);
  const initialReasoningLevel = existingBaseline !== undefined
    ? existingBaseline.initialReasoningLevel
    : startingNewRecovery
      ? (options?.reasoningLevel ?? state.model?.options?.reasoningLevel)
      : (state.turnRequestState.initialOutputReasoningLevel ?? options?.reasoningLevel ?? state.model?.options?.reasoningLevel);
  const shouldStepDown = reasoningOnly || isHighReasoningEffortLevel(initialReasoningLevel) || options?.thinkingBudgetTokens !== undefined;
  const stepDown = shouldStepDown
    ? resolveContinuationReasoningStepDown({
        continuationCount: state.turnRequestState.outputTokenContinuationCount,
        reasoningLevel: initialReasoningLevel,
        thinkingBudgetTokens: options?.thinkingBudgetTokens,
        reasoningOnlyTruncation: reasoningOnly,
      })
    : undefined;
  const prompt = reasoningOnly ? REASONING_TRUNCATED_CONTINUE_PROMPT : OUTPUT_TOKEN_CONTINUE_PROMPT;
  const entry = createPersistedOutputTokenContinuationEntry(prompt);
  if (runtime.sessionStore) {
    const messageID = createMessageId();
    const created = Date.now();
    const sharedMetadata: Record<string, unknown> = {
      runtimeMessage: { source: OUTPUT_TOKEN_CONTINUATION_SOURCE },
      source: OUTPUT_TOKEN_CONTINUATION_SOURCE,
      visibility: "model-only",
      ...(reasoningOnly ? { reasoningOnlyTruncation: true } : {}),
      ...(stepDown ? { reasoningStepDown: stepDown } : {}),
    };
    // Persist directly without advancing `runtime.latestConversationMessageId`, matching other hidden model-only runtime entries.
    await runtime.persistMessage({
      id: messageID, sessionID: runtime.sessionId, role: "user", time: { created },
      agent: runtime.config.agentName ?? "orvlet-agent", metadata: sharedMetadata,
      modelSelection: runtime.getSessionModelSelection(),
      semantics: {
        origin: "agent_runtime", kind: "system_reminder", source: OUTPUT_TOKEN_CONTINUATION_SOURCE,
        uiVisibility: "hidden", providerVisibility: "visible", transcriptVisibility: "hidden",
      },
      anchor: buildProjectionAnchor(state.turnTraceContext, "synthetic"), system: runtime.config.systemPrompt,
      synthetic: true, tools: Object.fromEntries(runtime.getTools().map((tool) => [tool.name, true])), visibility: "model-only",
    }, state.turnTraceContext);
    await runtime.persistPart({
      id: createPartId(), sessionID: runtime.sessionId, messageID, type: "text", text: prompt,
      synthetic: true, time: { start: created, end: created }, metadata: sharedMetadata,
    }, state.turnTraceContext);
  }
  const baseline = existingBaseline ?? { initialReasoningLevel, modelEffortSteppedDown: false };
  if (!existingBaseline) recoveryBaselines.set(state.turnRequestState, baseline);
  if (startingNewRecovery) {
    if (initialReasoningLevel !== undefined) state.turnRequestState.initialOutputReasoningLevel = initialReasoningLevel;
    else delete state.turnRequestState.initialOutputReasoningLevel;
  }
  if (reasoningOnly && stepDown) applyStepDownToStateModel(state, stepDown, baseline);
  commitTurnRequestEntries(runtime, state.turnRequestState, [entry]);
  state.turnRequestState.outputTokenContinuationCount += 1;
  return entry;
}

export function completeOutputTokenRecovery(state: RegularTurnLoopState | TurnRequestState): void {
  if ("turnRequestState" in state) {
    restoreOutputTokenRecoveryModel(state);
    state.turnRequestState.outputTokenContinuationCount = 0;
    delete state.turnRequestState.initialOutputReasoningLevel;
    return;
  }
  const baseline = recoveryBaselines.get(state);
  if (!baseline?.modelEffortSteppedDown) recoveryBaselines.delete(state);
  state.outputTokenContinuationCount = 0;
  delete state.initialOutputReasoningLevel;
}

export function finishOutputTokenRecovery(state: RegularTurnLoopState | TurnRequestState): void {
  completeOutputTokenRecovery(state);
}
