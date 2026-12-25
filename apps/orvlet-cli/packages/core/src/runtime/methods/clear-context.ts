// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// In-place `/clear` fresh provider context cut (specs/composer-and-thread-ergonomics.md).
// Resets the in-memory provider window without invoking a summarization model while keeping
// the entire prior transcript on disk and recording a visible `strategy: "clear"` marker.

import { taskBudgetFor } from "../../subagent/delegation.js";
import { legacySyntheticRuntimeMetadata } from "../../agent/message-history.js";
import {
  CompactTimelineStatus,
  CompactTrigger,
  SessionEventType,
  buildManualCompactBoundary,
  countContextPrefixMessages,
  createCompactBoundaryId,
  createMessageId,
  createPartId,
  type CompactPhase,
  type CompactReason,
  type Model,
  type SessionEvent,
  type TraceContext,
} from "../deps.js";
import { estimateRuntimeEntryTokens, throwIfTurnAborted } from "../helpers/index.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type { CompactTimelineContext } from "../types.js";
import { persistCompactTimelineEvent } from "./compact-active-helpers.js";
import { compactStrategyReason } from "./compact-local.js";
import { forgetMainRequestUsageAfterCompaction } from "./prompt-cache-facts.js";
import { persistGeneration } from "./prompt-cache-reset.js";

export const FRESH_CLEARED_CONTEXT_NOTE =
  "Context cleared by user (/clear). A fresh provider session starts here; earlier transcript history remains visible locally.";

export async function executeInPlaceClearContext(
  runtime: AgentRuntimeInternal,
  turnTraceContext: TraceContext,
  events: SessionEvent[],
  options: {
    abortSignal?: AbortSignal;
    compactReason: CompactReason;
    phase: CompactPhase;
    sourceCommandId?: string;
    model?: Model;
  },
): Promise<{ displayText: string; tokenCount: number }> {
  throwIfTurnAborted(options.abortSignal);
  const trigger = CompactTrigger.Manual;
  await runtime.runPreCompactHooks({
    compactTrigger: trigger,
    customInstructions: undefined,
    traceContext: turnTraceContext,
    ...(options.abortSignal ? { signal: options.abortSignal } : {}),
  });

  const activeEntries = runtime.messageHistory.borrowReadOnlyRuntimeEntries();
  const preCompactTokenCount = estimateRuntimeEntryTokens(activeEntries, {
    useMidConversationSystem:
      runtime.config.midConversationSystem?.mode === "force" ||
      options.model?.properties.supportsMidConversationSystem === true,
  });

  const timeline: CompactTimelineContext = {
    operationId: `cmp_${crypto.randomUUID()}`,
    messageId: createMessageId(),
    partId: createPartId(),
    trigger,
    phase: options.phase,
    compactReason: options.compactReason,
    startedAt: Date.now(),
    preCompactTokenCount,
    ...(options.sourceCommandId ? { sourceCommandId: options.sourceCommandId } : {}),
  };
  const reason = compactStrategyReason("clear");

  await persistCompactTimelineEvent(
    runtime,
    SessionEventType.CompactStarted,
    runtime.buildCompactTimelinePayload(timeline, { reason, status: CompactTimelineStatus.Started }),
    turnTraceContext,
    events,
  );

  const generation = (runtime.promptCacheGeneration ?? 0) + 1;
  if (runtime.sessionStore) {
    await persistGeneration(runtime.sessionStore, runtime.sessionId, generation);
  }
  runtime.promptCacheGeneration = generation;

  const prefix = activeEntries.slice(0, countContextPrefixMessages(activeEntries));
  const summaryMessageId = createMessageId();
  const lastSummarizedMessageId = runtime.latestConversationMessageId;
  const freshEntries = [
    ...prefix,
    {
      message: { role: "user" as const, content: FRESH_CLEARED_CONTEXT_NOTE },
      metadata: legacySyntheticRuntimeMetadata(),
    },
  ];
  const postCompactTokenCount = estimateRuntimeEntryTokens(freshEntries, {
    useMidConversationSystem:
      runtime.config.midConversationSystem?.mode === "force" ||
      options.model?.properties.supportsMidConversationSystem === true,
  });

  const compactBoundary = buildManualCompactBoundary({
    boundaryId: createCompactBoundaryId(),
    compactReason: options.compactReason,
    lastSummarizedMessageId,
    phase: options.phase,
    postCompactTokenCount,
    preCompactTokenCount,
    summarizedMessageCount: Math.max(0, activeEntries.length - prefix.length),
    summaryMessageId,
    traceContext: turnTraceContext,
    trigger,
    truePostCompactTokenCount: postCompactTokenCount,
  });

  await runtime.persistCompactSummary(
    summaryMessageId,
    FRESH_CLEARED_CONTEXT_NOTE,
    FRESH_CLEARED_CONTEXT_NOTE,
    compactBoundary,
    turnTraceContext,
    {
      derivedFromExternalContent: false,
      ...(options.model ? { model: options.model } : {}),
      operationId: timeline.operationId,
    },
  );
  const boundaryEvent = runtime.createEvent(
    SessionEventType.CompactBoundary,
    compactBoundary,
    turnTraceContext,
  );
  await runtime.appendEvent(boundaryEvent, turnTraceContext);
  events.push(boundaryEvent);

  await persistCompactTimelineEvent(
    runtime,
    SessionEventType.CompactCompleted,
    runtime.buildCompactTimelinePayload(timeline, {
      boundaryId: compactBoundary.boundaryId,
      endedAt: Date.now(),
      postCompactTokenCount,
      reason,
      replace: true,
      status: CompactTimelineStatus.Completed,
      summaryMessageId,
      tailStartMessageId: lastSummarizedMessageId,
      truePostCompactTokenCount: postCompactTokenCount,
    }),
    turnTraceContext,
    events,
  );

  runtime.latestConversationMessageId = summaryMessageId;
  runtime.messageHistory.replaceMessages(freshEntries);
  runtime.pendingContextFitFrom = undefined;
  runtime.pendingModelSwitchHookContexts = [];
  runtime.readFileState.clear();
  runtime.evidenceLedger?.reset();
  taskBudgetFor(runtime).reset();
  runtime.pluginInstructions.resetSent();
  forgetMainRequestUsageAfterCompaction(runtime);

  await runtime.runPostCompactHooks({
    compactTrigger: trigger,
    messagesAfter: freshEntries.length,
    traceContext: turnTraceContext,
  });

  return {
    displayText: FRESH_CLEARED_CONTEXT_NOTE,
    tokenCount: postCompactTokenCount,
  };
}
