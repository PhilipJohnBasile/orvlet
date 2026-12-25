// Transcript → SessionEvent The synthesis ( reduce(transcript) ≡ reduce(events)").
//
// The motivation: v4 Projections are the source of events, but some historical mutations (pure dialogue) fork copy message Not copied event,
// rewind Cut just moving message The book will give session The event logs cannot be covered transcript. Cold subscription
// Hydration does not recover event history from the event log ("fork-child history").
//
// This module is message of the transcript the opposite becomes reducer can be consumed SessionEvent the sequence —
// Repeat the whole set ProductProjection Logic, no need to write anymore message→row The parallel assembly.
// Synthesized events serve "view rebuilding": you only need to produce the smallest sequence that is "reconnect-equal" to the real event flow.
// v4 Cold recovery can only be restored ProductProjection The event is known; if transcript in
// tool/reasoning/subagent/compact part Without reverse synthesis, the historical visible operation mode after reactivation will disappear from the fast picture.
import type { MessagePart, MessageWithParts } from "@orvlet/contracts";
import { SessionEventType } from "@orvlet/contracts";
import type {
  GoalVerificationFact,
  HydratedTimelineModel,
  PushEvent,
  TurnOutputCollection,
  TurnResultForHydration,
} from "./transcript-hydration-types.js";
import {
  forkContextOfMessage,
  inputIntentOfMessage,
  isForkTimelineMessage,
  isTurnBoundaryStarter,
  steerDeliveryOfMessage,
} from "./transcript-hydration-input.js";
import {
  assistantErrorData,
  isPersistedAssistantCancellation,
  isPersistedStreamRecoveryDiscard,
  isProviderContextOnlyAssistant,
  messageCreatedAtMs,
  messageEndAtMs,
  normalizeTurnResult,
  persistedErrorAttribution,
  textOfMessage,
} from "./transcript-hydration-message-facts.js";
import {
  modelChangeToModelOf,
} from "./transcript-hydration-model.js";
import {
  synthesizeAssistantParts,
} from "./transcript-hydration-parts.js";
import {
  pushGoalVerificationFact,
} from "./transcript-hydration-goal-verification.js";


/** Collecting a round assistant Output (up to the next round border); ordinary wheels and preface The wheel shared. */
export function collectTurnOutput(options: {
  messages: readonly MessageWithParts[];
  startIndex: number;
  turnId: string;
  turnStartedAtMs: number;
  emittedCompactOperations: Set<string>;
  durableCompactPartsByOperation: ReadonlyMap<string, Extract<MessagePart, { type: "compaction" }>>;
  emittedGoalVerifications: Set<string>;
  goalVerificationsByAnchor: ReadonlyMap<string, GoalVerificationFact[]>;
  onModelChange: (selection: HydratedTimelineModel) => void;
  push: PushEvent;
}): TurnOutputCollection {
  const { messages, turnId, push } = options;
  let index = options.startIndex;
  let resultType: TurnResultForHydration = "success";
  let failure: TurnOutputCollection["failure"];
  // being stream recovery and abolished tail If this was the last round assistant, Request for recovery is not terminated
  //(The process is removed before reboot, this round is interrupted Following; Following assistant The result is determined by it.
  let awaitingStreamRecovery = false;
  let toolCallCount = 0;
  let historyRoundCount = 0;
  let turnEndedAtMs = options.turnStartedAtMs;
  let hasStructuredOutput = false;
  let structuredOutput: unknown;
  while (index < messages.length && !isTurnBoundaryStarter(messages[index]!)) {
    const message = messages[index]!;
    if (isProviderContextOnlyAssistant(message)) {
      // selection side chat He will inherit assistant History is indicated model-only,
      // previous cold hydration Only hiding user carrier, Then take assistant as being preface/The previous round of output synthesis,
      // This resulted in the second screen opening for the first time and the cold recovery both leaked the father time line projection policy, The whole jump.
      index += 1;
      continue;
    }
    if (isForkTimelineMessage(message)) {
      const forkContext = forkContextOfMessage(message);
      if (forkContext) {
        push(
          SessionEventType.SessionForked,
          {
            forkPoint: 0,
            originalSessionId: forkContext.parentSessionId,
            restoredFileCount: forkContext.restoredFileCount,
            targetCheckpointId: forkContext.targetCheckpointId,
            targetMessageId: forkContext.targetMessageId,
          },
          turnId,
        );
      }
      index += 1;
      continue;
    }
    // guide steer: in the current wheel — synthesized TurnSteerDrained (with drainedInputs),
    // Projects by delivery=guide Go to the Union userInput Yes, and live The same entrance.
    if (message.info.role === "user" && steerDeliveryOfMessage(message) === "guide") {
      const intent = inputIntentOfMessage(message);
      // cold guide Only by the past messageId The temporary struggle pendingInputId, And not taking
      // transcript It is permanent ConversationInputIntent Return to the event; after recovery row will lose
      // sourceCommandId/clientId/attachments, Command to weight and show no more live The equal price.
      // The new data priority recovery queueItemId, legacy Use of diagnosed hydration fallback.
      const pendingInputId = intent?.queueItemId ?? `hydrate-steer-${String(message.info.id)}`;
      push(
        SessionEventType.TurnSteerDrained,
        {
          pendingInputIds: [pendingInputId],
          injectedMessageIds: [String(message.info.id)],
          drainedInputs: [
            {
              pendingInputId,
              messageId: String(message.info.id),
              text: textOfMessage(message.parts),
              delivery: "guide",
              ...(intent ? { intent } : {}),
            },
          ],
          targetTurnId: turnId,
        },
        turnId,
        messageCreatedAtMs(message),
      );
      index += 1;
      continue;
    }
    if (message.info.role !== "assistant") {
      index += 1;
      continue;
    }
    if (message.info.structured !== undefined) {
      hasStructuredOutput = true;
      structuredOutput = message.info.structured;
    }
    awaitingStreamRecovery =
      message.info.error !== undefined && isPersistedStreamRecoveryDiscard(message.info.error);
    if (
      message.info.error &&
      !isPersistedAssistantCancellation(message.info.error) &&
      !awaitingStreamRecovery
    ) {
      const data = assistantErrorData(message.info.error);
      const attribution = persistedErrorAttribution(data);
      failure = {
        type: message.info.error.name,
        message: (typeof data?.message === "string" && data.message) || message.info.error.name,
        // previous cold hydration Only the reason remains data within it, TurnError Projects cannot be read, rebound after degradation runtime.
        ...(attribution ? { attribution } : {}),
        ...(typeof data?.retryable === "boolean" ? { retryable: data.retryable } : {}),
        ...(message.info.error.data !== undefined ? { data: message.info.error.data } : {}),
      };
    }
    const timelineModel = modelChangeToModelOf(message);
    if (timelineModel) {
      options.onModelChange(timelineModel);
      index += 1;
      continue;
    }
    // Host cannot from toolCallCount or after cutting history The length of the rebound model.
    // New transcript in the end assistant anchor accurate value; old transcript According to Independence
    // assistant history Articles make compatible numbers.
    historyRoundCount = message.info.anchor?.historyRoundCount ?? historyRoundCount + 1;
    const messageEnd = messageEndAtMs(message);
    if (messageEnd !== undefined) {
      turnEndedAtMs = Math.max(turnEndedAtMs, messageEnd);
    }
    const synthesized = synthesizeAssistantParts(
      message,
      options.emittedCompactOperations,
      options.durableCompactPartsByOperation,
      options.emittedGoalVerifications,
      push,
      turnId,
    );
    resultType = normalizeTurnResult(resultType, synthesized.resultType);
    toolCallCount += synthesized.toolCallCount;
    if (
      message.info.role === "assistant" &&
      message.info.finish?.trim().toLowerCase() === "length" &&
      synthesized.toolCallCount === 0
    ) {
      // live ProductProjection can be requested ModelComplete Identifying output-token
      // Continue, but cold transcript Only once at the end of the round end_turn, resulting in renewal
      // The same phrase is degraded into several assistant row. persistence finish It is a request to end the fact; with zero usage
      // of hydration-only ModelComplete Recovery of qualifications, not recurring token or injection Continue user.
      push(
        SessionEventType.ModelComplete,
        {
          content: "",
          stopReason: "length",
          querySource: "main_turn",
          toolCallCount: 0,
          usage: {
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
          },
        },
        turnId,
        messageEnd,
      );
    }
    // session_entry The source goal verify: Establish this article assistant The facts are behind it
    //(and timeline part same key Weigh it first and get it first).
    const anchored = options.goalVerificationsByAnchor.get(String(message.info.id));
    if (anchored) {
      for (const fact of anchored) {
        pushGoalVerificationFact(fact, options.emittedGoalVerifications, push, turnId);
      }
    }
    index += 1;
  }
  if (awaitingStreamRecovery) {
    resultType = normalizeTurnResult(resultType, "cancelled");
  }
  return {
    ...(failure ? { failure } : {}),
    ...(hasStructuredOutput ? { output: structuredOutput } : {}),
    nextIndex: index,
    resultType,
    toolCallCount,
    historyRoundCount,
    turnEndedAtMs,
  };
}
