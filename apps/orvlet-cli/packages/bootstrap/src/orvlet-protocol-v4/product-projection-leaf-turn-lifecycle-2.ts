import { LEGACY_TURN_ERROR_RECOVERABLE_FALLBACK } from "./product-projection-leaf-activity-helpers.js";
import { ProductProjectionTurnLifecycle1Methods } from "./product-projection-leaf-turn-lifecycle-1.js";
import { mapTurnResultToHeaderState } from "./projection-rows.js";
import { summarizeTurnFailure } from "./turn-failure-summary.js";
import type {
  SessionEvent,
  TurnCompletePayload,
  TurnErrorPayload,
  TurnStopRequestedPayload,
} from "@orvlet/contracts";
import type {
  ConversationDelta,
  GoalState,
  SessionControl,
} from "@orvlet/shared/orvlet-protocol-v4";


export abstract class ProductProjectionTurnLifecycle2Methods extends ProductProjectionTurnLifecycle1Methods {

  private closeVideoAnalysis(event: SessionEvent): ConversationDelta[] {
    return this.snapshot.rows.window.flatMap((row): ConversationDelta[] =>
      row.turnId === this.turnIdOf(event) && row.kind === "timelineMarker" &&
      row.marker.type === "videoAnalysis" && row.marker.status === "running"
        ? [{ op: "row.upserted", row: { ...row, marker: { ...row.marker, status: "partial", detail: "Analysis stopped before the full video was processed." } } }] : []);
  }

  /**
   * An accepted Stop (specs/stop.md, "Feedback"): "stopping" only while the conversation is stoppable and
   * the stopped foreground execution is still one of the active works. A late, replayed or reordered
   * request for a run that ended, or for another execution, changes nothing, so "stopping" never sticks
   * to a later run. The turn's end resets it to "idle".
   */
  protected override onTurnStopRequested(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as Partial<TurnStopRequestedPayload> | null;
    const foregroundExecutionId = payload?.foregroundExecutionId;
    const control = this.snapshot.control;
    if (
      typeof foregroundExecutionId !== "string" ||
      foregroundExecutionId.length === 0 ||
      !control.canStop ||
      control.stopState === "stopping" ||
      !control.activeWorks.some((work) => work.foregroundExecutionId === foregroundExecutionId)
    ) {
      return [];
    }
    return [{ op: "state.updated", patch: this.controlPatch({ stopState: "stopping" }) }];
  }

  protected override onTurnComplete(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as TurnCompletePayload;
    this.outputContinuationTextRowId = null;
    const headerState = mapTurnResultToHeaderState(payload.resultType);
    const header = this.turnHeaderForEvent(event);
    if (header?.executionKind === "controlOnly") {
      // controlOnly no Agent Working time, especially when not duration=0 Send to the old UI, The latter will be for
      // readable to 0 second formats to “Worked” 1 it’s just a round, it’s not touching session control —
      // Except for draft From the place (see leaveDraftAfterControlOnlyTurn).
      const deltas = [
        ...this.upsertTurnHeader(event, headerState, undefined, payload.historyRoundCount),
        ...this.leaveDraftAfterControlOnlyTurn(
          payload.resultType === "success" ? "completedSuccess" : "completedInterrupted",
        ),
      ];
      this.currentTurnId = null;
      // turn After receiving model-only The label is ineffective to avoid affecting the next assignment judgment.
      this.currentTurnStartedModelOnly = false;
      return deltas;
    }
    const phase: SessionControl["phase"] =
      payload.resultType === "success"
        ? "completedSuccess"
        : payload.resultType === "cancelled"
          ? "completedInterrupted"
          : "error";
    const streamClose = payload.resultType === "success" ? "complete" : "interrupted";

    // stopPausesActiveGoalTarget: stop Effect on any foreground work The time,
    // active/verifying of goal Forced entrance paused, Waiting for clear resumeGoal.
    const goal = this.snapshot.goal;
    const pausedGoal: GoalState | undefined =
      payload.resultType === "cancelled" &&
      (goal?.status === "active" || goal?.status === "verifying")
        ? { ...goal, status: "paused" }
        : undefined;

    // stopKeepsQueueAndDisablesAutoDrain (stop Results: After interruption queue As is retained
    // Not automatic consumption → forming a suspension line; pauseReason Only used UI Explain the reasons, not participating in the routing judgment.
    const heldQueue =
      payload.resultType === "cancelled" &&
      payload.preserveQueueAutoDrainOnCancel !== true &&
      this.snapshot.queue.items.length > 0 &&
      (this.snapshot.queue.autoDrain || this.snapshot.queue.pauseReason !== "stopped")
        ? {
            ...this.snapshot.queue,
            autoDrain: false,
            pauseReason: "stopped" as const,
          }
        : undefined;

    const deltas: ConversationDelta[] = [
      ...this.closeVideoAnalysis(event),
      ...this.closeStreamingRows(streamClose),
      // turn Finally, the end of the flight foreground tool row (Shut up is not variable: by profile
      // Filtered inputText the stream must be finalized by an unfilterable row.upserted It contains, see profiles.ts).
      ...this.closeOpenToolRows(event, payload.resultType === "cancelled" ? "cancelled" : "error"),
      ...this.upsertTurnHeader(
        event,
        headerState,
        this.activeMsForCompletion(event, payload.duration),
        payload.historyRoundCount,
        payload.output,
      ),
      ...(payload.resultType === "success" ? this.markStableForkAssistant(event) : []),
      {
        op: "state.updated",
        patch: this.controlPatch(
          {
            phase,
            sessionEnded: phase !== "error",
            canStop: false,
            stopState: "idle",
            stopTargetKind: "unknown",
            activeWorks: [],
            // Clears apiRetry state to prevent stale retry notices across turns.
                          apiRetry: null,
          },
          pausedGoal,
          heldQueue,
        ),
      },
    ];
    this.currentTurnId = null;
    // turn After receiving model-only The label is ineffective to avoid affecting the next assignment judgment.
    this.currentTurnStartedModelOnly = false;
    return deltas;
  }

  /**
   * draft There is only one way to leave: the first round. phase `draft` The definition is “clean memory, never having real content, CLI Restarted now
   * Disappeared; one controlOnly Once the wheel closes, the session has a visible history of the persistence, and then calls draft and with
   * Cold recovery contradictions — store the seed will give it a end phase, the live projection stops draft. The center starts directly
   * There is only one meeting controlOnly Start the wheel, live projection phase and constantly draft, sessions-index The summary is therefore task-index
   * syncer when draft The side bar must wait until reboot appears controlOnly The receipt is only**the session is still draft**Time to advance phase
   * (success → completedSuccess, cancel → completedInterrupted, failed → error); non- draft The control wheel on the session
   * Not touching the old session control (goal The visible query It cannot be falsified running / Working time, see onTurnStarted).
   */
  protected override leaveDraftAfterControlOnlyTurn(
    phase: Exclude<SessionControl["phase"], "draft" | "prewarming" | "running">,
  ): ConversationDelta[] {
    if (this.snapshot.control.phase !== "draft") return [];
    return [
      {
        op: "state.updated",
        patch: this.controlPatch({
          phase,
          sessionEnded: phase !== "error",
          canStop: false,
          stopState: "idle",
          stopTargetKind: "unknown",
          activeWorks: [],
        }),
      },
    ];
  }

  protected override onTurnError(event: SessionEvent): ConversationDelta[] {
    const payload = event.payload as TurnErrorPayload;
    this.outputContinuationTextRowId = null;
    const errorCode = payload.error.code ?? payload.error.type ?? "fault.runtime.unknown";
    // The persisted reason for the transcript notice: code plus a redacted, bounded message only
    // (specs/failed-turn-notice.md). The full error stays in the transient control.lastError.
    const failure = summarizeTurnFailure(errorCode, payload.error.message);
    if (this.turnHeaderForEvent(event)?.executionKind === "controlOnly") {
      const deltas = [
        ...this.upsertTurnHeader(event, "failed", undefined, undefined, undefined, failure),
        ...this.leaveDraftAfterControlOnlyTurn("error"),
      ];
      this.currentTurnId = null;
      // turn After receiving model-only The label is ineffective to avoid affecting the next assignment judgment.
      this.currentTurnStartedModelOnly = false;
      return deltas;
    }
    // TurnError It ends with the present turn,
    // Not already accepted of future input. previous reducer no terminal queue patch, core to
    // Prevented error The suspension can only start TurnSteerDiscarded, The user’s message is lost; now the existing queue
    // As it was converted error-paused, Waiting for clear setAutoDrain(true) Recovery FIFO.
    const heldQueue =
      this.snapshot.queue.items.length > 0
        ? {
            ...this.snapshot.queue,
            autoDrain: false,
            pauseReason: "error" as const,
          }
        : undefined;
    // The reply stopped at the model's output limit after the bounded automatic continuations: leave a notice row
    // with a Continue action (specs/output-limit-continue.md).
    const outputLimitNotice: ConversationDelta[] =
      payload.error.attribution?.reason === "model_output_limit_exceeded"
        ? [
            {
              op: "row.appended",
              row: {
                ...this.rowBase(event, this.turnIdOf(event), `output-limit:${String(event.id)}`),
                kind: "timelineMarker",
                lane: "assistantWork",
                marker: { type: "outputLimit" },
              },
            },
          ]
        : [];
    return [
      ...this.closeVideoAnalysis(event),
      ...this.closeStreamingRows("interrupted"),
      ...this.closeOpenToolRows(event, "error"),
      ...outputLimitNotice,
      ...this.upsertTurnHeader(event, "failed", undefined, undefined, undefined, failure),
      {
        op: "state.updated",
        patch: this.controlPatch(
          {
            phase: "error",
            sessionEnded: false,
            canStop: false,
            stopState: "idle",
            stopTargetKind: "unknown",
            activeWorks: [],
            // The side of the incident has not yet been brought fault.* Classification, first transmitting the type of error, to complete the classification and subsequently detail the display.
            lastError: {
              code: errorCode,
              message: payload.error.message,
              recoverable: payload.error.retryable ?? LEGACY_TURN_ERROR_RECOVERABLE_FALLBACK,
              at: this.ms(event),
              // The old project is all TurnError It is written runtime, Lost adapter Identified provider/network The fact.
              source: payload.error.attribution?.source ?? "runtime",
              traceId: String(event.traceId),
              ...(payload.error.detail ? { detail: payload.error.detail } : {}),
              ...(payload.error.underlyingErrorMessage
                ? { underlyingErrorMessage: payload.error.underlyingErrorMessage }
                : {}),
              ...(payload.error.underlyingErrorDetail
                ? { underlyingErrorDetail: payload.error.underlyingErrorDetail }
                : {}),
              ...(payload.error.attribution ? { attribution: payload.error.attribution } : {}),
            },
            // same onTurnComplete: The end is to re-examinate the life cycle to clean the boundaries.
            apiRetry: null,
          },
          undefined,
          heldQueue,
        ),
      },
    ];
  }
}
