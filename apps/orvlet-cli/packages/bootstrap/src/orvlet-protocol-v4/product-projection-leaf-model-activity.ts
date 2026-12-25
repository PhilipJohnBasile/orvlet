import {
  modelRetryReasonCode,
  nonNegativeInteger,
  positiveInteger,
  streamRecoveryReasonCode,
} from "./product-projection-leaf-activity-helpers.js";
import { ProductProjectionTurnLifecycle2Methods } from "./product-projection-leaf-turn-lifecycle-2.js";
import type {
  ModelNetworkStatusPayload,
  ModelRequestPayload,
  SessionEvent,
  StreamRecoveryRetryStartedPayload,
  StreamRecoveryStartedPayload,
} from "@orvlet/contracts";
import type {
  ApiRetryState,
  ConversationDelta,
  ModelWaitState,
  SessionControl,
} from "@orvlet/shared/orvlet-protocol-v4";


export abstract class ProductProjectionModelActivityMethods extends ProductProjectionTurnLifecycle2Methods {

  // ── flow output ──

  protected override onModelNetworkStatus(event: SessionEvent): ConversationDelta[] {
    if (!this.acceptsActiveModelEvent(event)) return [];
    const payload = event.payload as ModelNetworkStatusPayload;
    switch (payload.type) {
      case "model_retry_scheduled": {
        const attempt = positiveInteger(payload.attempt, 1);
        const maxAttempts = Math.max(
          positiveInteger(payload.maxAttempts, attempt + 1),
          attempt + 1,
        );
        return this.setApiRetry({
          attempt,
          maxAttempts,
          nextRetryAt: this.ms(event) + nonNegativeInteger(payload.delayMs, 0),
          reasonCode: modelRetryReasonCode(payload.reason),
        });
      }
      case "model_request_started":
        if (payload.streamRecovery) {
          return this.setApiRetry(
            this.streamRecoveryApiRetry(
              payload.streamRecovery.retryNumber,
              payload.streamRecovery.maxRetries,
              this.ms(event),
              this.snapshot.control.apiRetry?.reasonCode ?? "fault.network.sseDisconnected",
            ),
          );
        }
        // adapter attempt=2+ Only indicates that the re-examination request has been sent and does not mean the connection recovery;
        // Keep the current state, wait for the first effective text/reasoning/tool The progress is re-cleaning, avoiding labelling.
        return positiveInteger(payload.attempt, 1) <= 1 ? this.setApiRetry(null) : [];
      case "model_request_completed":
        return this.setApiRetry(null);
      case "model_request_failed":
        return payload.retryable ? [] : this.setApiRetry(null);
      case "model_prompt_progress": {
        // specs/provider-neutral-models.md "Waiting for the first token": the waiting request's prompt
        // progress (the Orvlet Engine's prompt_progress). Nothing is shown once the wait has ended.
        const current = this.snapshot.control.modelWait;
        const total = positiveInteger(payload.total, 0);
        if (!current || total <= 0) return [];
        const processed = Math.min(nonNegativeInteger(payload.processed, 0), total);
        return this.setModelActivity({ modelWait: { startedAt: current.startedAt, progress: { processed, total } } });
      }
      case "model_stream_stalled":
      // The two sides of the access are waiting runtime Observation is not UI The state:
      // Not shooting to test/Waiting for the label.
      case "model_request_queued":
      case "model_request_admitted":
        return [];
    }
  }

  protected override onStreamRecoveryStarted(event: SessionEvent): ConversationDelta[] {
    if (!this.acceptsActiveModelEvent(event)) return [];
    const payload = event.payload as StreamRecoveryStartedPayload;
    return this.setApiRetry(
      this.streamRecoveryApiRetry(
        payload.retryNumber,
        payload.maxRetries,
        this.ms(event),
        streamRecoveryReasonCode(payload.failureKind),
      ),
    );
  }

  protected override onStreamRecoveryTailDiscarded(event: SessionEvent): ConversationDelta[] {
    if (!this.acceptsActiveModelEvent(event)) return [];
    // Bug The reason: Core used tail_discarded Cut the failure assistant attempt, but old V4 The project ignores the incident
    // The next time reasoning/text When arriving, the old line will be accepted complete. It must be a prefix interrupted,
    // Restore the new flow assistant identity Open a new line and avoid UI It looks like a continuous full output.
    // Bug The reason: the flow has been tool_input_start Open but not waiting tool_call The instrument of the draft also belongs
    // was abolished tail — core only for the submitted tools are synthesized terminals, these lines are not accepted; recovery requests will be used by new
    // toolCallId Open another line, UI There are two “working flow” lists that have been submitted ( running /
    // pendingApproval)They are not here, they are the final executor Published by yourself.
    return [
      ...this.closeStreamingRows("interrupted"),
      ...this.closeOpenToolRows(event, "cancelled", (row) => row.status === "inputStreaming"),
    ];
  }

  protected override onStreamRecoveryRetryStarted(event: SessionEvent): ConversationDelta[] {
    if (!this.acceptsActiveModelEvent(event)) return [];
    const payload = event.payload as StreamRecoveryRetryStartedPayload;
    return this.setApiRetry(
      this.streamRecoveryApiRetry(
        payload.retryNumber,
        payload.maxRetries,
        this.ms(event),
        this.snapshot.control.apiRetry?.reasonCode ?? "fault.network.sseDisconnected",
      ),
    );
  }

  protected override streamRecoveryApiRetry(
    retryNumber: number,
    maxRetriesValue: number,
    nextRetryAt: number,
    reasonCode: string,
  ): ApiRetryState {
    const attempt = positiveInteger(retryNumber, 1);
    const maxRetries = Math.max(positiveInteger(maxRetriesValue, attempt), attempt);
    return {
      attempt,
      maxAttempts: maxRetries + 1,
      nextRetryAt,
      reasonCode,
    };
  }

  protected override setApiRetry(apiRetry: ApiRetryState | null): ConversationDelta[] {
    return this.setModelActivity({ apiRetry });
  }

  /**
   * One control patch for the retry notice and the first-token wait, so that an event that settles
   * both never emits two full control replacements built from the same stale base.
   */
  protected override setModelActivity(change: {
    apiRetry?: ApiRetryState | null;
    modelWait?: ModelWaitState | null;
  }): ConversationDelta[] {
    const patch: Partial<SessionControl> = {};
    if (change.apiRetry !== undefined) {
      const current = this.snapshot.control.apiRetry;
      const apiRetry = change.apiRetry;
      const unchanged =
        current === apiRetry ||
        (current !== null &&
          apiRetry !== null &&
          current.attempt === apiRetry.attempt &&
          current.maxAttempts === apiRetry.maxAttempts &&
          current.nextRetryAt === apiRetry.nextRetryAt &&
          current.reasonCode === apiRetry.reasonCode);
      if (!unchanged) patch.apiRetry = apiRetry;
    }
    if (change.modelWait !== undefined) {
      const current = this.snapshot.control.modelWait ?? null;
      const modelWait = change.modelWait;
      if (
        current?.startedAt !== modelWait?.startedAt ||
        current?.progress?.processed !== modelWait?.progress?.processed ||
        current?.progress?.total !== modelWait?.progress?.total
      ) {
        patch.modelWait = modelWait;
      }
    }
    if (Object.keys(patch).length === 0) return [];
    return [
      {
        op: "state.updated",
        patch: this.controlPatch(patch),
      },
    ];
  }

  /**
   * specs/provider-neutral-models.md "Waiting for the first token": a main-turn request of the
   * running turn starts waiting for its first token. Retries inside the request emit no new
   * `model_request`, so the original start is kept.
   */
  protected override onModelRequest(event: SessionEvent): ConversationDelta[] {
    if (!this.acceptsActiveModelEvent(event)) return [];
    const payload = event.payload as Partial<ModelRequestPayload> | undefined;
    if (payload?.querySource !== "main_turn") return [];
    return this.setModelActivity({ modelWait: { startedAt: this.ms(event) } });
  }

  protected override acceptsActiveModelEvent(event: SessionEvent): boolean {
    if (!this.isRunning()) return false;
    // stop/The new round after the old request may be delayed; only by session The level will make the old turn of
    // retry/progress Cover the current entry bar runtime turn When known, it must be turnId The isolation.
    return (
      this.currentTurnId === null ||
      event.turnId === undefined ||
      String(event.turnId) === this.currentTurnId
    );
  }
}
