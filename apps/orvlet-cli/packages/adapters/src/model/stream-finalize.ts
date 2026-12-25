import { ModelFailureReason as ModelFailureReasonValue } from "@orvlet/contracts";
import { publishModelStatus } from "./runner-status.js";
import type { StreamAttemptContext } from "./stream-attempt-context.js";
import { closeStreamIteratorBestEffort } from "./stream-cleanup.js";
import { statusPublishOptions } from "./stream-status.js";

export async function finalizeStreamAttempt(context: StreamAttemptContext): Promise<void> {
  if (
    !context.streamReachedNaturalEnd &&
    (context.attemptFailed || context.input.request.preserveProviderStreamBoundaries === true)
  ) {
    // Normal stream of 429 retry Failure if you do not enter this cleaning branch,
    // AI SDK fullStream tee They will have the old provider Request, continuous re-examination will allow the subsequent physical request card before sending.
    // failed attempt must be unconditionally suspended and released; consumer The initiative early termination remains original.
    if (!context.attemptAbortController.signal.aborted) {
      context.attemptAbortController.controller.abort(
        new Error("Model stream attempt ended before natural EOF."),
      );
    }
    if (!context.attemptFailed && !context.terminalStatusPublished && !context.emittedError) {
      // consumer Unusual side testing only triggers AsyncIteratorClose, Not going back to the top catch;
      // The physical requests that have been launched are cancelled, avoid fallback The previous remains are suspended started The state.
      const completedAt = Date.now();
      await publishModelStatus(
        {
          ...context.statusContext,
          attempt: context.attempt,
          durationMs: completedAt - context.startedAt,
          message: "Model stream consumer closed before natural EOF.",
          reason: ModelFailureReasonValue.Cancelled,
          requestHeaderCount: context.requestHeaderCount,
          requestHeaders: context.requestHeaders,
          retryable: false,
          errorCode: "model_request_cancelled",
          errorPhase: "stream",
          exceptionType: "AbortError",
          streamOutputCommitted: context.streamOutputCommitted,
          timestamp: new Date(completedAt).toISOString(),
          type: "model_request_failed",
        },
        statusPublishOptions(context.input, context.admission),
      );
    }
    if (context.attemptFailed && context.awaitIteratorClose) {
      await closeStreamIteratorBestEffort(context.streamIterator, {
        attempt: context.attempt,
        logger: context.input.logger,
        result: context.result,
      });
    } else {
      void closeStreamIteratorBestEffort(context.streamIterator, {
        attempt: context.attempt,
        logger: context.input.logger,
      });
    }
  } else if (!context.streamReachedNaturalEnd && !context.attemptFailed) {
    // The consumer stopped reading on purpose (the text tool-call shim after an invented
    // <tool_result>; the repetition guard aborts in stream-consume.ts). Nothing reads the rest of this response, so end the
    // HTTP request: otherwise a local server keeps generating into its only slot after the
    // admission ticket below is released. This is not a failure, so no status is published.
    if (!context.attemptAbortController.signal.aborted) {
      context.attemptAbortController.controller.abort(
        new Error("Model stream consumer closed before natural EOF."),
      );
    }
    void closeStreamIteratorBestEffort(context.streamIterator, {
      attempt: context.attempt,
      logger: context.input.logger,
    });
  } else if (context.attemptAbortController.signal.aborted) {
    // Normal main Keeping a lifecycle: only caller/idle already abort The time best-effort close iterator.
    void closeStreamIteratorBestEffort(context.streamIterator, {
      attempt: context.attempt,
      logger: context.input.logger,
    });
  }
  context.attemptAbortController.cleanup();
  // Return to Success / to throw out / Consumers in advance return The normal path of failure is already here sleep Formerly returned, idempotent.
  context.admission.release();
}
