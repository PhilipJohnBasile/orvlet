// Multi-round assistant history commit for responses containing server-executed provider tool rounds.
// Delegates directly to `commitAssistantToTurnRequest` when no provider tool rounds are present.
import { adapterAppendedMessageEntries } from "../../agent/adapter-appended-messages.js";
import {
  buildAssistantEntries,
  createRuntimeAssistantEntry,
  hasAssistantReasoningContent,
  withCompactGroupKey,
  type RuntimeMessageEntry,
} from "../../agent/message-history.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type { RuntimeModelStreamSnapshot, RuntimeModelTextResult } from "../types.js";
import type { RegularTurnLoopState } from "../methods/turn-loop-state.js";
import {
  commitAssistantToTurnRequest,
  commitTurnRequestEntries,
  markRepairedStep,
} from "../methods/turn-output-token-continuation.js";
import {
  createProviderToolRoundEntries,
  hasProviderToolRoundContent,
  orderedAssistantHistoryBlocks,
  providerToolRoundsCompactGroupKey,
} from "./rounds.js";

/**
 * Commits a completed model step (including any server-executed provider tool rounds) to canonical
 * history and the active turn request state. When provider tool rounds are present, entries share
 * `compactGroupKey = messageId` and omit aggregate multi-round `tokens` so context estimation never
 * anchors on summed server-round usage.
 */
export function commitAssistantWithProviderToolRounds(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  result: RuntimeModelTextResult,
  toolCalls: Parameters<typeof createRuntimeAssistantEntry>[1],
): boolean {
  if (!result.providerToolRounds?.length) {
    return commitAssistantToTurnRequest(runtime, state, result, toolCalls);
  }

  const modelRef = { providerId: state.model.providerId, modelId: state.model.modelId };
  const compactGroupKey = providerToolRoundsCompactGroupKey(result.providerToolRounds);
  const orderedBlocks = orderedAssistantHistoryBlocks(result, toolCalls);
  if (orderedBlocks) {
    const entries = buildAssistantEntries({
      blocks: orderedBlocks,
      model: modelRef,
      groupKey: compactGroupKey,
    });
    if (entries.length === 0) return false;
    commitTurnRequestEntries(runtime, state.turnRequestState, [
      ...adapterAppendedMessageEntries(result.appendedMessages),
      ...withCompactGroupKey(markRepairedStep(entries, result), compactGroupKey),
    ]);
    return true;
  }

  const reasoning = result.reasoning?.filter(hasAssistantReasoningContent);
  const hasFinalContent =
    state.modelResponse.length > 0 || (reasoning?.length ?? 0) > 0 || (toolCalls?.length ?? 0) > 0;
  const hasProviderRounds = hasProviderToolRoundContent(result.providerToolRounds);
  if (!hasFinalContent && !hasProviderRounds) return false;

  const stepEntries: RuntimeMessageEntry[] = [
    ...createProviderToolRoundEntries(
      result.providerToolRounds,
      modelRef,
      hasAssistantReasoningContent,
    ),
    ...(hasFinalContent
      ? [createRuntimeAssistantEntry(state.modelResponse, toolCalls, reasoning, modelRef)]
      : []),
  ];
  if (stepEntries.length === 0) return false;
  commitTurnRequestEntries(runtime, state.turnRequestState, [
    ...adapterAppendedMessageEntries(result.appendedMessages),
    ...withCompactGroupKey(markRepairedStep(stepEntries, result), compactGroupKey),
  ]);
  return true;
}

/**
 * Builds history entries for a cancelled stream snapshot that may include server-executed provider
 * tool rounds so live history matches cold resume after cancellation.
 */
export function buildCancelledSnapshotHistoryEntries(
  snapshot: RuntimeModelStreamSnapshot,
  model?: { providerId: RegularTurnLoopState["model"]["providerId"]; modelId: RegularTurnLoopState["model"]["modelId"] },
): RuntimeMessageEntry[] {
  const compactGroupKey = providerToolRoundsCompactGroupKey(snapshot.providerToolRounds);
  const orderedBlocks = orderedAssistantHistoryBlocks(snapshot);
  if (orderedBlocks) {
    return buildAssistantEntries({
      blocks: orderedBlocks,
      model,
      groupKey: compactGroupKey,
    });
  }

  const providerRoundEntries = createProviderToolRoundEntries(
    snapshot.providerToolRounds,
    model,
    hasAssistantReasoningContent,
  );
  const reasoning = snapshot.reasoning.filter(hasAssistantReasoningContent);
  const hasFinalContent = snapshot.text.length > 0 || reasoning.length > 0;
  const entries: RuntimeMessageEntry[] = [
    ...providerRoundEntries,
    ...(hasFinalContent
      ? [createRuntimeAssistantEntry(snapshot.text, undefined, reasoning, model)]
      : []),
  ];
  return withCompactGroupKey(entries, compactGroupKey);
}
