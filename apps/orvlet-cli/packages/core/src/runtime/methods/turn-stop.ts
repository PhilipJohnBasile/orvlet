import { continueProjectInterview } from "../../project-interview/runtime.js";
import { announceAssistantDisplay, runAssistantDisplayHooks } from "./hooks-assistant-display.js";
import { HookEventName, TurnMachineImpl, createMessageId, createPartId } from "../deps.js";
import type { MessageId, Model, TraceContext } from "../deps.js";
import { emptyTokenUsageInfo, toTokenUsageInfo } from "../helpers/index.js";
import type { RuntimeModelTextResult } from "../types.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { drainInlineGuideForNextRequest } from "./turn-guide-drain.js";
import { recordModelHistoryRound, type RegularTurnLoopState } from "./turn-loop-state.js";
import {
  appendTurnRequestEntries,
  commitTurnRequestEntries,
  markRepairedStep,
} from "./turn-output-token-continuation.js";
import { commitAssistantWithProviderToolRounds } from "../provider-tool-rounds/contract.js";
import { adapterAppendedMessageEntries } from "../../agent/adapter-appended-messages.js";
import { createRuntimeAssistantEntry, systemReminderAttachmentEntry } from "../../agent/message-history.js";
import { runTurnEndReviews } from "../review-loops.js";
import { getActiveTurnOutput } from "../runOutput.js";

interface AssistantPersistenceAnchor {
  latestAssistantMessageId: AgentRuntimeInternal["latestAssistantMessageId"];
  latestAssistantTurnId: AgentRuntimeInternal["latestAssistantTurnId"];
  latestConversationMessageId: AgentRuntimeInternal["latestConversationMessageId"];
}

export function captureAssistantPersistenceAnchor(
  runtime: AgentRuntimeInternal,
): AssistantPersistenceAnchor {
  return {
    latestAssistantMessageId: runtime.latestAssistantMessageId,
    latestAssistantTurnId: runtime.latestAssistantTurnId,
    latestConversationMessageId: runtime.latestConversationMessageId,
  };
}

export async function persistCompletedAssistantStep(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  options: {
    assistantPersistenceAnchor: AssistantPersistenceAnchor;
    assistantCreatedAt: number;
    assistantMessageId: MessageId;
    includeEmptyAssistant: boolean;
    modelTraceContext: TraceContext;
    result: RuntimeModelTextResult;
  },
): Promise<boolean> {
  const model = state.model;
  if (!model) {
    throw new Error("Model-backed assistant persistence requires the loop Model");
  }
  let committed = commitAssistantWithProviderToolRounds(runtime, state, options.result, undefined);
  if (!committed && options.includeEmptyAssistant) {
    commitTurnRequestEntries(runtime, state.turnRequestState, [
      ...adapterAppendedMessageEntries(options.result.appendedMessages),
      ...markRepairedStep(
        [
          createRuntimeAssistantEntry(
            "",
            undefined,
            undefined,
            model,
            toTokenUsageInfo(options.result.usage),
          ),
        ],
        options.result,
      ),
    ]);
    committed = true;
  }
  if (!committed) {
    if (runtime.sessionStore) {
      await runtime.sessionStore.removeMessage({
        sessionID: runtime.sessionId,
        messageID: options.assistantMessageId,
      });
    }
    if (runtime.latestConversationMessageId === options.assistantMessageId) {
      runtime.latestConversationMessageId =
        options.assistantPersistenceAnchor.latestConversationMessageId;
    }
    if (runtime.latestAssistantMessageId === options.assistantMessageId) {
      runtime.latestAssistantMessageId =
        options.assistantPersistenceAnchor.latestAssistantMessageId;
      runtime.latestAssistantTurnId = options.assistantPersistenceAnchor.latestAssistantTurnId;
    }
    return false;
  }
  const persistedTokens = toTokenUsageInfo(options.result.usage);
  // AssistantDisplay hooks (specs/hooks.md, "Display hooks"): how the message is shown; the stored text stays.
  const display = await runAssistantDisplayHooks(runtime, {
    messageId: String(options.assistantMessageId),
    text: options.result.text,
    traceContext: options.modelTraceContext,
  });
  await runtime.persistPart(
    {
      id: createPartId(),
      sessionID: runtime.sessionId,
      messageID: options.assistantMessageId,
      type: "step-finish",
      reason: options.result.finishReason,
      cost: 0,
      tokens: persistedTokens,
    },
    options.modelTraceContext,
  );
  const activeTurnOutput = getActiveTurnOutput(runtime);
  const structuredOutput =
    activeTurnOutput?.turnId === String(state.turnId) && activeTurnOutput.hasOutput
      ? activeTurnOutput.output
      : undefined;
  await runtime.persistAssistantMessage(
    options.assistantMessageId,
    state.currentUserMessageId,
    options.assistantCreatedAt,
    {
      completed: Date.now(),
      finish: options.result.finishReason,
      appendedMessages: options.result.appendedMessages,
      ...(options.result.signedReasoningReset ? { signedReasoningReset: true } : {}),
      tokens: persistedTokens,
      ...(display ? { assistantDisplay: display } : {}),
      ...(activeTurnOutput?.turnId === String(state.turnId) && activeTurnOutput.hasOutput
        ? { structured: structuredOutput }
        : {}),
    },
    options.modelTraceContext,
    model,
  );
  if (display) await announceAssistantDisplay(runtime, String(options.assistantMessageId), display, options.modelTraceContext);
  return committed;
}

export async function persistOutputTokenLimitErrorCarrier(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  options: {
    error: { data: Record<string, unknown>; name: string };
    finishReason: string;
    model: Model;
    modelTraceContext: TraceContext;
  },
): Promise<void> {
  const messageId = createMessageId();
  const createdAt = Date.now();
  const tokens = emptyTokenUsageInfo();

  // When a partial and an end error share the durable assistant, Compact cannot be restored at the same time
  // provider partial and exclude transcript-only error. Both can be resolved into independent messages along both filter boundaries.
  await runtime.persistAssistantMessage(
    messageId,
    state.currentUserMessageId,
    createdAt,
    undefined,
    options.modelTraceContext,
    options.model,
  );
  await runtime.persistPart(
    {
      id: createPartId(),
      sessionID: runtime.sessionId,
      messageID: messageId,
      type: "step-finish",
      reason: options.finishReason,
      cost: 0,
      tokens,
    },
    options.modelTraceContext,
  );
  await runtime.persistAssistantMessage(
    messageId,
    state.currentUserMessageId,
    createdAt,
    {
      completed: Date.now(),
      error: options.error,
      finish: options.finishReason,
      tokens,
    },
    options.modelTraceContext,
    options.model,
  );
}

export async function finishModelStepWithoutToolCalls(
  this: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  options: {
    assistantPersistenceAnchor: AssistantPersistenceAnchor;
    assistantCreatedAt: number;
    assistantMessageId: MessageId;
    modelTraceContext: TraceContext;
    result: RuntimeModelTextResult;
  },
): Promise<"continue" | "break"> {
  if (!state.model) {
    throw new Error("Model-backed turn stop requires the loop Model");
  }
  const assistantCommitted = await persistCompletedAssistantStep(this, state, {
    ...options,
    includeEmptyAssistant: true,
  });
  if (assistantCommitted) recordModelHistoryRound(state);
  if (
    state.automationCreateLimitReached ||
    state.toolStepLimitReached ||
    state.repeatedToolFailureLimitReached
  ) {
    // After the upper life limit, only this round's pure-text description guidance and Stop hook are permitted; avoid repeating them.
    // Start the model request and extend the tool-closed turn into a new recovery cycle.
    if (state.activeTurn) {
      await this.fallbackPendingGuidesToQueue({
        activeTurn: state.activeTurn,
        events: state.events,
        reasonCode: "guide.noToolBoundary",
        traceContext: state.turnTraceContext,
      });
      state.activeTurn.steerable = false;
    }
    state.stableProductStartMessageId = state.currentUserMessageId;
    state.stableBoundaryAssistantMessageId = options.assistantMessageId;
    state.turnMachine = new TurnMachineImpl(
      state.turnMachine.complete(state.modelResponse, "success"),
    );
    return "break";
  }
  if (await drainInlineGuideForNextRequest(this, state)) {
    // Normal text-only turns can go through the boundary: the assistant turn is persisted, and guidance enters history using the user role.
    // Keep the same active turn for the next provider request; do not change the voting future queue.
    state.turnMachine = new TurnMachineImpl(state.turnMachine.aggregateResults());
    return "continue";
  }
  if (continueProjectInterview(this, state)) {
    state.turnMachine = new TurnMachineImpl(state.turnMachine.aggregateResults());
    return "continue";
  }
  const stopHookResult = await this.runStopHooks(
    state.modelResponse,
    state.toolCallCount,
    state.turnTraceContext,
    state.turnAbortSignal,
    state.stopHookContinuationCount > 0,
  );
  if (this.shouldContinueAfterStopHooks(stopHookResult, state.stopHookContinuationCount)) {
    state.stopHookContinuationCount += 1;
    const hookEntry = this.injectHookAdditionalContextIntoMessageHistory(
      HookEventName.Stop,
      stopHookResult.additionalContexts,
    );
    appendTurnRequestEntries(state.turnRequestState, hookEntry ? [hookEntry] : []);
    state.turnMachine = new TurnMachineImpl(state.turnMachine.aggregateResults());
    return "continue";
  }
  // Self-critique and the advisor review (specs/model-routing-and-review-loops.md); their
  // feedback may continue the turn a bounded number of times.
  if (await runTurnEndReviews(this, state)) {
    state.turnMachine = new TurnMachineImpl(state.turnMachine.aggregateResults());
    return "continue";
  }
  // Opt-in ECLoop completion-claim verification (specs/evidence-conditioned-execution.md):
  // bounded to at most one reminder per turn so it never loops indefinitely.
  if (this.evidenceLedger && (state.evidenceCompletionCheckCount ?? 0) === 0) {
    const completionReminder = this.evidenceLedger.evaluateCompletionClaim(state.modelResponse);
    if (completionReminder) {
      state.evidenceCompletionCheckCount = 1;
      appendTurnRequestEntries(state.turnRequestState, [
        systemReminderAttachmentEntry("ecloop_completion_check", completionReminder),
      ]);
      state.turnMachine = new TurnMachineImpl(state.turnMachine.aggregateResults());
      return "continue";
    }
  }
  if (state.activeTurn) {
    // FIFO barrier/reservation stops the safety round inline, so they still have authority to queue at the bottom;
    // Normal consumption: text-only guidance has already been drained above in the user-role continuation.
    await this.fallbackPendingGuidesToQueue({
      activeTurn: state.activeTurn,
      events: state.events,
      reasonCode: "guide.noToolBoundary",
      traceContext: state.turnTraceContext,
    });
  }
  if (state.activeTurn) state.activeTurn.steerable = false;
  // assistant completion only represents the receipt of a model step; the Stop hook may continue the same product turn.
  // Only the end break is handed to turn.ts to persist the final boundary after goal accounting.
  state.stableProductStartMessageId = state.currentUserMessageId;
  state.stableBoundaryAssistantMessageId = options.assistantMessageId;
  state.turnMachine = new TurnMachineImpl(
    state.turnMachine.complete(state.modelResponse, "success"),
  );
  return "break";
}
