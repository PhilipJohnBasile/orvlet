// Transcript → SessionEvent The synthesis ( reduce(transcript) ≡ reduce(events)").
//
// The motivation: v4 Projections are the source of events, but some historical mutations (pure dialogue) fork copy message Not copied event,
// rewind Cut just moving message The book will give session The event logs cannot be covered transcript. Cold subscription
// Hydration does not recover event history from the event log ("fork-child history").
//
// This module is message of the transcript the opposite becomes reducer
// can be consumed SessionEvent the sequence —
// Repeat the whole set ProductProjection Logic, no need to write anymore message→row The parallel assembly.
// Synthesized events serve "view rebuilding": you only need to produce the smallest sequence that is "reconnect-equal" to the real event flow.
// v4 Cold recovery can only be restored ProductProjection The event is known; if transcript in
// tool/reasoning/subagent/compact part Without reverse synthesis, the historical visible operation mode after reactivation will disappear from the fast picture.
// Transcript → SessionEvent The synthesis ( reduce(transcript) ≡ reduce(events)").
//
// The motivation: v4 Projections are the source of events, but some historical mutations (pure dialogue) fork copy message Not copied event,
// rewind Cut just moving message The book will give session The event logs cannot be covered transcript. Cold subscription
// Hydration does not recover event history from the event log ("fork-child history").
//
// This module is message of the transcript the opposite becomes reducer
// can be consumed SessionEvent the sequence —
// Repeat the whole set ProductProjection Logic, no need to write anymore message→row The parallel assembly.
// Synthesized events serve "view rebuilding": you only need to produce the smallest sequence that is "reconnect-equal" to the real event flow.
// v4 Cold recovery can only be restored ProductProjection The event is known; if transcript in
// tool/reasoning/subagent/compact part Without reverse synthesis, the historical visible operation mode after reactivation will disappear from the fast picture.
import type { MessageWithParts, ModelSelection, TurnFileChangeSummary } from "@orvlet/contracts";
import type { EventId, SessionEvent, SessionId, TraceId, TurnId } from "@orvlet/contracts";
import { SessionEventType } from "@orvlet/contracts";
import { getConversationModelOnlyTurnTriggerSource } from "@orvlet/shared";
import { HYDRATION_TRACE_ID } from "./projection-state.js";
import type {
  GoalVerificationFact,
  HydratedTimelineModel,
  SynthesizeOptions,
  TurnOutputCollection,
  TurnResultForHydration,
} from "./transcript-hydration-types.js";
import {
  mergeGoalVerificationEntryFacts,
  pushGoalVerificationFact,
} from "./transcript-hydration-goal-verification.js";
import {
  assistantMessageHasSynthesizableContent,
  assistantModelSelectionOf,
  hydratedModelKey,
  modelChangeToModelOf,
  turnModelSelectionOfUserMessage,
} from "./transcript-hydration-model.js";
import {
  isProviderContextOnlyAssistant,
  isRealUserTurnStarter,
  messageCreatedAtMs,
  textOfMessage,
  workflowLaunchOfMessage,
} from "./transcript-hydration-message-facts.js";
import {
  buildDurableCompactPartIndex,
  isLegacyCompactMaintenanceInput,
} from "./transcript-hydration-compact.js";
import {
  attachmentMetasOfMessage,
  backgroundResultOriginMetaOfMessage,
  epilogueStartOfMessage,
  aiAttributionOfMessage,
  executionKindOfMessage,
  forkContextOfMessage,
  inputIntentOfMessage,
  isForkTimelineMessage,
  withForkImagePreviews,
} from "./transcript-hydration-input.js";
import {
  collectTurnOutput,
} from "./transcript-hydration-output.js";


/**
 * the transcript (by time/parentID in order MessageWithParts)to be equal to the price SessionEvent The sequence.
 * The round group: user message Start a round and follow it assistant message (Exit until the next user message.
 */
export function synthesizeEventsFromMessages(
  transcript: readonly MessageWithParts[],
  options: SynthesizeOptions,
): SessionEvent[] {
  const sessionId = options.sessionId as SessionId;
  const messages = withForkImagePreviews(transcript, sessionId);
  const traceId = HYDRATION_TRACE_ID as TraceId;
  let seq = 0;
  const baseMs = options.baseTimestampMs ?? messages[0]?.info.time.created ?? 0;
  const events: SessionEvent[] = [];

  const push = (
    type: SessionEventType,
    payload: unknown,
    turnId?: string,
    sourceTimestampMs?: number,
    recordedTimestampMs?: number,
  ): void => {
    seq += 1;
    events.push({
      id: `hydrate-${seq}` as EventId,
      sessionId,
      turnId: turnId as TurnId | undefined,
      type,
      // source timestamp Only recovery row.createdAt The fact is clear; the whole order is always sequenceNumber The judgment.
      timestamp: new Date(sourceTimestampMs ?? baseMs + seq),
      traceId,
      sequenceNumber: seq,
      payload: recordedTimestampMs === undefined ? payload : { ...(payload as object), hydratedRecordedAt: recordedTimestampMs },
    });
  };

  // Historical messages do not declare the model capacity; the caller remains unknown when unknown, and cannot synthesize default divider.
  const contextWindow = options.contextWindow;
  push(SessionEventType.SessionCreated, {
    mode: "default",
    contextWindow,
  });

  let turnNumber = 0;
  let index = 0;
  const emittedCompactOperations = new Set<string>();
  const durableCompactPartsByOperation = buildDurableCompactPartIndex(messages);
  const emittedGoalVerifications = new Set<string>();
  let lastTurnId: string | undefined;

  const entryFacts = mergeGoalVerificationEntryFacts(options.goalVerificationEntries ?? []);
  const goalVerificationsByAnchor = new Map<string, GoalVerificationFact[]>();
  for (const fact of entryFacts) {
    if (!fact.anchorAssistantMessageId) continue;
    const list = goalVerificationsByAnchor.get(fact.anchorAssistantMessageId) ?? [];
    list.push(fact);
    goalVerificationsByAnchor.set(fact.anchorAssistantMessageId, list);
  }

  // MC-cold: modelChange marker by projected TurnStarted when
  // comparison lastTurnModel and config Produced; Cold recovery according to each round of permanently selected facts TurnStarted Previous
  // synthesized ModelSelected — normal first round of silence, clear
  // source-less and the following A→B restoration of the border.
  // The synthetic incident HYDRATION_TRACE_ID, No declaration of seed authority (see onModelSelected).
  let lastSelectedModelKey: string | null = null;
  let pendingTimelineModel: HydratedTimelineModel | null = null;
  const selectTurnModel = (selection: HydratedTimelineModel | null): void => {
    if (!selection) return;
    const key = hydratedModelKey(selection.modelSelection);
    if (key === lastSelectedModelKey) return;
    lastSelectedModelKey = key;
    push(SessionEventType.ModelSelected, {
      modelSelection: selection.modelSelection,
      ...(selection.previousModelSelection !== undefined
        ? {
            previousModelSelection: selection.previousModelSelection
              ? selection.previousModelSelection
              : null,
          }
        : {}),
    });
  };
  const selectAcceptedTurnModel = (fallback: ModelSelection | null): void => {
    const selected = pendingTimelineModel ?? (fallback ? { modelSelection: fallback } : null);
    pendingTimelineModel = null;
    selectTurnModel(selected);
  };
  const recordTimelineModel = (selection: HydratedTimelineModel): void => {
    pendingTimelineModel = selection;
    selectTurnModel(selection);
  };

  const finishTurn = (input: {
    failure?: TurnOutputCollection["failure"];
    fileChanges?: TurnFileChangeSummary;
    turnId: string;
    resultType: TurnResultForHydration;
    toolCallCount: number;
    historyRoundCount: number; turnStartedAtMs: number; turnEndedAtMs: number; output?: unknown;
  }): void => {
    if (input.failure) {
      // provider Failed before the first word only persistence in assistant.info.error, previous cold path
      // broken TurnComplete(error_during_execution), causes lastError of code/message All is lost.
      // Recycled here live of TurnError The state machine, avoiding other construction cold-only error reducer.
      push(
        SessionEventType.TurnError,
        { error: input.failure, turnPhase: "model" },
        input.turnId,
        input.turnEndedAtMs,
      );
      return;
    }
    push(
      SessionEventType.ModelComplete,
      {
        content: "",
        stopReason: "end_turn",
        querySource: "main_turn",
        // Cold recovery has fixed the window of the synthetic event to 20 Cover the same model
        // workspace provider registry In the 1M Capacity; the real value of the current model analyzed by the calling party here.
        contextWindow,
        usage: {
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        },
        ...(input.fileChanges ? { fileChanges: input.fileChanges } : {}),
      },
      input.turnId,
      input.turnEndedAtMs,
    );
    push(
      SessionEventType.TurnComplete,
      {
        response: "",
        tokenCount: 0,
        toolCallCount: input.toolCallCount,
        historyRoundCount: input.historyRoundCount,
        // Cold recovery is from message transcript The reverse synthesis is not like live
        // When the event is dependent on operation startedAt; fixed 0 It will show the history 1 The second.
        duration: Math.max(0, input.turnEndedAtMs - input.turnStartedAtMs),
        resultType: input.resultType, ...(input.output !== undefined ? { output: input.output } : {}),
      },
      input.turnId,
      input.turnEndedAtMs,
    );
  };

  while (index < messages.length) {
    const message = messages[index]!;
    if (isProviderContextOnlyAssistant(message)) {
      index += 1;
      continue;
    }
    if (isLegacyCompactMaintenanceInput(message, messages[index + 1])) {
      // The old hand compact of user The host only keeps the order, not real-user intent; After the host,
      // The next one assistant compact fact will go preface model-only Rounds are generated canonical marker.
      index += 1;
      continue;
    }
    if (isForkTimelineMessage(message)) {
      const forkContext = forkContextOfMessage(message);
      if (forkContext) {
        push(SessionEventType.SessionForked, {
          forkPoint: 0,
          originalSessionId: forkContext.parentSessionId,
          restoredFileCount: forkContext.restoredFileCount,
          targetCheckpointId: forkContext.targetCheckpointId,
          targetMessageId: forkContext.targetMessageId,
        });
      }
      index += 1;
      continue;
    }
    const timelineModel = modelChangeToModelOf(message);
    if (timelineModel) {
      // model_change timeline part The fact that the rounds have been accepted is the permanent border;
      // The host news cannot be completely jumped, only by follow-up user message model Recovery of the accident:
      // Photo is missing/During the delay marker It will disappear, so first consumption toModel,
      // The next TurnStarted Only using this authorized type, it is no longer covered by the retardation.
      recordTimelineModel(timelineModel);
      index += 1;
      continue;
    }
    const workflowLaunch = workflowLaunchOfMessage(message);
    if (workflowLaunch) {
      // Central direct starting round: viewed controlOnly the user wheel,
      // the cold recovery must be similar to the live projection — the same
      // messageId,
      // origin workflowLaunch (by inputSource The same film, the same workflowLaunch Metadata, unassistant output.
      // put in real-user To avoid this section synthetic user being hiddenSynthetic to jump.
      turnNumber += 1;
      const turnId = `hydrate-turn-${turnNumber}`;
      lastTurnId = turnId;
      const launchText = textOfMessage(message.parts);
      const turnStartedAtMs = messageCreatedAtMs(message) ?? baseMs + seq;
      selectAcceptedTurnModel(turnModelSelectionOfUserMessage(message));
      push(
        SessionEventType.TurnStarted,
        {
          turnNumber,
          // The text is still in userInput.text (The old client / TUI The lower level is presented); GUI Start card with metadata.
          input: launchText,
          // Permanent messageId This is the row of authority target, with a live projection, otherwise productTurn Identification of cold heat.
          messageId: String(message.info.id),
          // Starting wheel does not work Agent (controlOnly, time of unemployment; source Driving origin=workflowLaunch.
          executionKind: "controlOnly",
          inputSource: "workflow_launch",
          workflowLaunch,
        },
        turnId,
        turnStartedAtMs,
        messageCreatedAtMs(message),
      );
      index += 1;
      const collected = collectTurnOutput({
        messages,
        startIndex: index,
        turnId,
        turnStartedAtMs,
        emittedCompactOperations,
        durableCompactPartsByOperation,
        emittedGoalVerifications,
        goalVerificationsByAnchor,
        onModelChange: recordTimelineModel,
        push,
      });
      index = collected.nextIndex;
      finishTurn({
        failure: collected.failure,
        turnId,
        resultType: collected.resultType,
        toolCallCount: collected.toolCallCount,
        historyRoundCount: collected.historyRoundCount, turnStartedAtMs, turnEndedAtMs: collected.turnEndedAtMs,
        ...(collected.output !== undefined ? { output: collected.output } : {}),
      });
      continue;
    }
    if (!isRealUserTurnStarter(message)) {
      // model-only Awakening of the wheel: background wake /
      // goal continuation and provoked synthetic user Opened Independence model-only The wheel (no visible bubble)
      // Notification text does not enter rows), after that assistant to this
      // round — and live of TurnStarted
      // (inputVisibility=model-only) The structure is consistent, no longer joined into a round.
      const wakeSource = getConversationModelOnlyTurnTriggerSource(message);
      if (wakeSource) {
        turnNumber += 1;
        const turnId = `hydrate-turn-${turnNumber}`;
        lastTurnId = turnId;
        const turnStartedAtMs = messageCreatedAtMs(message) ?? baseMs + seq;
        selectAcceptedTurnModel(turnModelSelectionOfUserMessage(message));
        push(
          SessionEventType.TurnStarted,
          {
            turnNumber,
            // cold hydration has given model-only background wake clear the original text,
            // causes ProductProjection Even if they can consume task-notification, It cannot be recovered
            // tool-use-id With failure details. input is still model-only, It does not produce user bubbles.
            input: wakeSource === "background_task" ? textOfMessage(message.parts) : "",
            inputVisibility: "model-only",
            inputSource: wakeSource,
            ...(wakeSource === "background_task"
              ? { originMeta: backgroundResultOriginMetaOfMessage(message) }
              : {}),
            // model-only trigger It is also permanent user The entity; if not messageId,
            // cold It will degrade hydrate-turn-N, live/cold productTurn Identity is split again.
            messageId: String(message.info.id),
          },
          turnId,
          turnStartedAtMs,
          messageCreatedAtMs(message),
        );
        index += 1;
        const collected = collectTurnOutput({
          messages,
          startIndex: index,
          turnId,
          turnStartedAtMs,
          emittedCompactOperations,
          durableCompactPartsByOperation,
          emittedGoalVerifications,
          goalVerificationsByAnchor,
          onModelChange: recordTimelineModel,
          push,
        });
        index = collected.nextIndex;
        finishTurn({
          failure: collected.failure,
          fileChanges: options.fileChangeSummariesByMessageId?.get(String(message.info.id)),
          turnId,
          resultType: collected.resultType,
          toolCallCount: collected.toolCallCount,
          historyRoundCount: collected.historyRoundCount,
          turnStartedAtMs,
          turnEndedAtMs: collected.turnEndedAtMs,
        });
        continue;
      }
      // assistant-head-skip The repair ( assistant Response to the whole section disappears” Cold route vector):
      // The first real user message cannot be passed — the head of the
      // meeting is rewind notice /
      // compact summary After the unrealistic user message, assistant The whole section will disappear after the update.
      // So for the head assistant The output synthesis preface model-only The Wheel (Unseen) user the bubble,
      // The content is rendered as usual). user Unprovoked character synthetic context It’s still not designed to be visible, skipping as usual.
      if (message.info.role !== "assistant" || !assistantMessageHasSynthesizableContent(message)) {
        index += 1;
        continue;
      }
      turnNumber += 1;
      const turnId = `hydrate-turn-${turnNumber}`;
      lastTurnId = turnId;
      const turnStartedAtMs = messageCreatedAtMs(message) ?? baseMs + seq;
      selectAcceptedTurnModel(assistantModelSelectionOf(message));
      push(
        SessionEventType.TurnStarted,
        { turnNumber, input: "", inputVisibility: "model-only" },
        turnId,
        turnStartedAtMs,
        messageCreatedAtMs(message),
      );
      const collected = collectTurnOutput({
        messages,
        startIndex: index,
        turnId,
        turnStartedAtMs,
        emittedCompactOperations,
        durableCompactPartsByOperation,
        emittedGoalVerifications,
        goalVerificationsByAnchor,
        onModelChange: recordTimelineModel,
        push,
      });
      index = collected.nextIndex;
      finishTurn({
        failure: collected.failure,
        turnId,
        resultType: collected.resultType,
        toolCallCount: collected.toolCallCount,
        historyRoundCount: collected.historyRoundCount, turnStartedAtMs, turnEndedAtMs: collected.turnEndedAtMs,
        ...(collected.output !== undefined ? { output: collected.output } : {}),
      });
      continue;
    }

    turnNumber += 1;
    const turnId = `hydrate-turn-${turnNumber}`;
    lastTurnId = turnId;
    const userText = textOfMessage(message.parts);
    const attachments = attachmentMetasOfMessage(message.parts);
    const intent = inputIntentOfMessage(message);
    const executionKind = executionKindOfMessage(message);
    const epilogueStart = epilogueStartOfMessage(message);
    const ai = aiAttributionOfMessage(message);
    const turnStartedAtMs = messageCreatedAtMs(message) ?? baseMs + seq;
    // Maintains clean turn boundary for model selection.
    selectAcceptedTurnModel(turnModelSelectionOfUserMessage(message));
    push(
      SessionEventType.TurnStarted,
      {
        turnNumber,
        input: userText,
        ...(epilogueStart === undefined ? {} : { epilogueStart }),
        // The root: cold hydration Only reconstruction can be seen user row, The permanent missing messageId, causes
        // The same historical news UI visible but cannot be seen edit/rewind Find the order. real user
        // transcript message That should be row of authority target, must be with live TurnStarted
        // Use the same messageId Field entrance ProductProjection.
        messageId: String(message.info.id),
        ...(ai ? { ai } : {}),
        ...(executionKind ? { executionKind } : {}),
        ...(message.info.anchor?.sourceCommandId
          ? { inputId: message.info.anchor.sourceCommandId }
          : {}),
        ...(intent ? { intent } : {}),
        ...(attachments.length > 0 ? { attachments } : {}),
      },
      turnId,
      turnStartedAtMs,
      messageCreatedAtMs(message),
    );
    index += 1;

    const collected = collectTurnOutput({
      messages,
      startIndex: index,
      turnId,
      turnStartedAtMs,
      emittedCompactOperations,
      durableCompactPartsByOperation,
      emittedGoalVerifications,
      goalVerificationsByAnchor,
      onModelChange: recordTimelineModel,
      push,
    });
    index = collected.nextIndex;
    finishTurn({
      failure: collected.failure,
      fileChanges: options.fileChangeSummariesByMessageId?.get(String(message.info.id)),
      turnId,
      resultType: collected.resultType,
      toolCallCount: collected.toolCallCount,
      historyRoundCount: collected.historyRoundCount, turnStartedAtMs, turnEndedAtMs: collected.turnEndedAtMs,
      ...(collected.output !== undefined ? { output: collected.output } : {}),
    });
  }

  // anchor Missing or indicating not present transcript The news that appears entry The end of the known timeline
  //(has been key Weight, and the success of the success in the upper cycle has been launched; not guessing timestamp, do not silently discard).
  for (const fact of entryFacts) {
    pushGoalVerificationFact(fact, emittedGoalVerifications, push, lastTurnId);
  }

  return events;
}
