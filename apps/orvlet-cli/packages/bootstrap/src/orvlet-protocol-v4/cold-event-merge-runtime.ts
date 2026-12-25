import { SessionEventType, type SessionEvent, type TurnId } from "@orvlet/contracts";
import { synthesizeEventsFromMessages } from "./transcript-hydration.js";
import { mergeContextCapacityNotices } from "./context-capacity-notices.js";
import type {
  ColdEventMergeDiagnostic,
  ColdEventMergeResult,
  MergeInput,
} from "./cold-event-merge-types.js";
import {
  memoryAuthorityTurnIds,
  queueStateEventIndexes,
  resumedSubagentLifecycleEventIndexes,
  setupModelEventIndexes,
} from "./cold-event-memory-authority.js";
import {
  HOOK_LIFECYCLE_EVENT_TYPES,
  MEMORY_ONLY_EVENT_TYPES,
  TRANSCRIPT_DERIVED_EVENT_TYPES,
  hookInvocationTurnIds,
  recordDiagnostic,
  stringField,
} from "./cold-event-memory-policy.js";
import {
  boundaryAnchorMessageId,
  durableBoundaryKeyForEvent,
  durableBoundaryKeys,
  durableHookTurnByInvocationId,
  durableTurnByMessageId,
  durableTurnByRuntimeAnchor,
  insertAtDurableTurnBoundaries,
} from "./cold-event-durable-anchors.js";


export function resequence(events: readonly SessionEvent[]): SessionEvent[] {
  return events.map((event, index) => ({ ...event, sequenceNumber: index + 1 }));
}

/**
 * Cold recovery of three sources: message/part The authority has been completed; session_entry only supplement legacy goal;
 * Memory events are not completed turn with no transcript The current state of the form.
 */
export function mergeColdConversationEvents(input: MergeInput): ColdEventMergeResult {
  const diagnostics = new Map<ColdEventMergeDiagnostic["code"], ColdEventMergeDiagnostic>();
  const hasPersistedTargetAuthority = Object.prototype.hasOwnProperty.call(input, "target");
  const inactiveTurnIds = new Set(input.inactiveTurnIds ?? []);
  const authorityTurns = memoryAuthorityTurnIds(
    input.memoryEvents,
    input.messages,
    inactiveTurnIds,
  );
  const authorityTurnIds = authorityTurns.turnIds;
  for (const event of authorityTurns.ambiguousLegacyStarts) {
    // previous TurnStarted no longer messageId, transcript Not with turn anchor The time,
    // prohibited input The text/The same text can be presented twice real;
    // I prefer to keep the memory turn and clear diagnosis, and cannot be unpermanent in-flight Remove it repeatedly.
    recordDiagnostic(diagnostics, "cold_merge.ambiguous_legacy_turn_preserved", event);
  }
  const durableMessages = input.messages.filter(
    (message) =>
      !message.info.anchor?.turnId || !authorityTurnIds.has(String(message.info.anchor.turnId)),
  );
  const durableGoalEntries = (input.goalVerificationEntries ?? []).filter(
    (entry) => !entry.payload.anchorTurnId || !authorityTurnIds.has(entry.payload.anchorTurnId),
  );
  const transcriptEvents = synthesizeEventsFromMessages(durableMessages, {
    sessionId: input.sessionId,
    contextWindow: input.contextWindow,
    fileChangeSummariesByMessageId: input.fileChangeSummariesByMessageId,
    goalVerificationEntries: durableGoalEntries,
  });
  const durableEvents = input.target
    ? [
        ...transcriptEvents.slice(0, 1),
        {
          id: "hydrate-goal-state" as SessionEvent["id"],
          sessionId: input.sessionId as SessionEvent["sessionId"],
          type: SessionEventType.TargetChanged,
          timestamp: new Date(input.target.time.updated),
          traceId: "trace-hydration" as SessionEvent["traceId"],
          sequenceNumber: 0,
          payload: { action: "set", source: "runtime", target: input.target },
        },
        ...transcriptEvents.slice(1),
      ]
    : transcriptEvents;
  const durableTurnIds = new Set(
    durableEvents.flatMap((event) => (event.turnId ? [String(event.turnId)] : [])),
  );
  const queueIndexes = queueStateEventIndexes(input.memoryEvents);
  const resumedSubagentIndexes = resumedSubagentLifecycleEventIndexes(input.memoryEvents);
  const modelSetupIndexes = setupModelEventIndexes(
    input.memoryEvents,
    authorityTurnIds,
    input.messages,
  );
  const supplements: SessionEvent[] = [];
  const prefixEventsByTurnId = new Map<string, SessionEvent[]>();
  const boundaryEventsByTurnId = new Map<string, SessionEvent[]>();
  const boundaryKeys = durableBoundaryKeys(durableMessages, durableGoalEntries);
  const turnByMessageId = durableTurnByMessageId(durableMessages, durableEvents);
  const turnByRuntimeAnchor = durableTurnByRuntimeAnchor(durableMessages, turnByMessageId);
  const hookTurnIdByInvocationId = hookInvocationTurnIds(input.memoryEvents);
  const durableHookTurnByInvocation = durableHookTurnByInvocationId(
    input.memoryEvents,
    turnByMessageId,
  );

  input.memoryEvents.forEach((event, index) => {
    const eventTurnId = event.turnId ? String(event.turnId) : null;
    if (eventTurnId && inactiveTurnIds.has(eventTurnId) && !authorityTurnIds.has(eventTurnId)) {
      recordDiagnostic(diagnostics, "cold_merge.inactive_branch_event_suppressed", event);
      return;
    }
    if (HOOK_LIFECYCLE_EVENT_TYPES.has(event.type)) {
      const invocationId = stringField(event.payload, "hookInvocationId");
      // invocation Scanning will take startup/resume SessionStart The temporary runtime turn Modified by
      // The following is true TurnStarted; It must therefore be a priority over the single event that has not yet been established product mapping
      // of turnId. Normal prompt/tool invocation What is still the same runtime turn.
      const resolvedTurnId = invocationId
        ? (hookTurnIdByInvocationId.get(invocationId) ??
          (event.turnId ? String(event.turnId) : undefined))
        : event.turnId
          ? String(event.turnId)
          : undefined;
      const durableTurnId =
        (invocationId ? durableHookTurnByInvocation.get(invocationId) : undefined) ??
        (resolvedTurnId
          ? durableTurnIds.has(resolvedTurnId)
            ? resolvedTurnId
            : turnByRuntimeAnchor.get(resolvedTurnId)
          : undefined);
      if (durableTurnId) {
        const eventName = stringField(event.payload, "hookEventName");
        const target = eventName === "SessionStart" ? prefixEventsByTurnId : boundaryEventsByTurnId;
        const events = target.get(durableTurnId) ?? [];
        // memory Hook retain runtime turnId, while transcript synthesis Use of
        // hydrate-turn-*; Comparing the two directly completed Hook becoming orphan row,
        // SessionStart It will also remain pending. Repeat to write hydration turn After that, there is
        // ProductProjection TurnStarted The screens will continue to be stable message product turn.
        events.push({ ...event, turnId: durableTurnId as TurnId });
        target.set(durableTurnId, events);
      } else {
        // Only the history is open and there is no reality turn of resume SessionStart Continue to stay projection
        // pending, Not made for it synthetic turn; followed live TurnStarted It will be completed.
        supplements.push(event);
      }
      return;
    }
    const boundary = durableBoundaryKeyForEvent(event);
    if (boundary) {
      if (boundary.key && boundaryKeys[boundary.kind].has(boundary.key)) {
        recordDiagnostic(diagnostics, "cold_merge.durable_event_suppressed", event);
        return;
      }
      // durable boundary Writing part/session_entry When failure, memory events are the only remaining fact.
      // boundary The permanent entity anchor priority when the event arrives active runtime turn;
      // Otherwise late boundary It will be wrong unfinished turn The end.
      const anchorMessageId = boundaryAnchorMessageId(event);
      const durableTurnId = anchorMessageId ? turnByMessageId.get(anchorMessageId) : undefined;
      if (durableTurnId) {
        const events = boundaryEventsByTurnId.get(durableTurnId) ?? [];
        // durableEvents + supplements It can not be directed: even if boundary
        // with permanent message anchor, They will be moved to the whole transcript It is written simultaneously
        // hydration product turn And put into the wheel tail, Identity and physical order are matched.
        events.push({ ...event, turnId: durableTurnId as TurnId });
        boundaryEventsByTurnId.set(durableTurnId, events);
      } else {
        // legacy Unclear/can be analyzed anchor: by freezing fallback After the last known host;
        // memory_boundary_preserved diagnostic Let this drop be observable.
        supplements.push(event);
      }
      recordDiagnostic(diagnostics, "cold_merge.memory_boundary_preserved", event);
      return;
    }
    const turnId = event.turnId ? String(event.turnId) : null;
    if (turnId && authorityTurnIds.has(turnId)) {
      supplements.push(event);
      return;
    }
    if (queueIndexes.has(index) || modelSetupIndexes.has(index)) {
      supplements.push(event);
      return;
    }
    if (
      event.type === SessionEventType.TurnSteerQueued ||
      event.type === SessionEventType.TurnSteerDeliveryChanged ||
      event.type === SessionEventType.TurnSteerDispatchChanged ||
      event.type === SessionEventType.TurnSteerDrained ||
      event.type === SessionEventType.TurnSteerDiscarded ||
      event.type === SessionEventType.SessionInputPromoted ||
      event.type === SessionEventType.TurnSteerReordered ||
      event.type === SessionEventType.QueueAutoDrainChanged ||
      event.type === SessionEventType.FollowupModeChanged
    ) {
      recordDiagnostic(diagnostics, "cold_merge.settled_queue_event_suppressed", event);
      return;
    }
    if (event.type === SessionEventType.TargetChanged && hasPersistedTargetAuthority) {
      // session_target It is a permanent authority, old merge But take the memory TargetChanged when
      // ephemeral The end of the event adds, the cold recovery end will be old goal covered; clearly null It is also necessary to remove the old events.
      recordDiagnostic(diagnostics, "cold_merge.durable_event_suppressed", event);
      return;
    }
    if (MEMORY_ONLY_EVENT_TYPES.has(event.type)) {
      supplements.push(event);
      return;
    }
    if (resumedSubagentIndexes.has(index)) {
      // SendMessage tool transcript It does not synthesize it to recover child lifecycle; If the normal
      // transcript-derived Subagent* to weight, replayable The reboot will lose that is running row and Stop and control.
      supplements.push(event);
      return;
    }
    if (TRANSCRIPT_DERIVED_EVENT_TYPES.has(event.type)) {
      recordDiagnostic(diagnostics, "cold_merge.durable_event_suppressed", event);
      return;
    }
    // ProductProjection Currently, such events may be ignored, but the reading layer cannot silently remove unknown old facts;
    // Preserve the original incident and gather the diagnosis, follow normalizer There is still input to be tracked during the extension.
    supplements.push(event);
    recordDiagnostic(diagnostics, "cold_merge.unclassified_event_preserved", event);
  });

  const mergedEvents = insertAtDurableTurnBoundaries({
    durableEvents,
    trailingEvents: supplements,
    turnPrefixEvents: prefixEventsByTurnId,
    turnTailEvents: boundaryEventsByTurnId,
  });
  return {
    diagnostics: [...diagnostics.values()],
    events: resequence(mergeContextCapacityNotices({
      events: mergedEvents,
      entries: input.contextCapacityNoticeEntries ?? [],
      durableAuthority: input.contextCapacityNoticeEntries !== undefined,
      messages: input.messages,
      sessionId: input.sessionId,
      turnByMessageId: durableTurnByMessageId(input.messages, mergedEvents),
    })),
    usedDurableTranscript:
      durableMessages.length > 0 || durableGoalEntries.length > 0 || hasPersistedTargetAuthority,
  };
}
