import type { ModelStreamEvent } from "@orvlet/contracts";
import type { StreamAttemptContext } from "./stream-attempt-context.js";
import { applyStreamEventsToRetryBoundary } from "./stream-boundaries.js";
import { observeVisibleStreamEvent } from "./stream-values.js";

export async function* flushStreamAttempt(context: StreamAttemptContext): AsyncGenerator<ModelStreamEvent> {
  const flushedEvents = applyStreamEventsToRetryBoundary({
    emittedRetryBoundaryEvent: context.emittedRetryBoundaryEvent,
    events: context.toolCallAssembler.flush(),
    pendingRetrySafeEvents: context.pendingRetrySafeEvents,
    preserveProviderStreamBoundaries: context.input.request.preserveProviderStreamBoundaries,
  });
  context.emittedEvent = context.emittedEvent || flushedEvents.emittedEvent;
  context.emittedRetryBoundaryEvent =
    context.emittedRetryBoundaryEvent || flushedEvents.emittedRetryBoundaryEvent;
  if (flushedEvents.visibleEvents.length > 0) {
    for (const visibleEvent of flushedEvents.visibleEvents) {
      const observation = observeVisibleStreamEvent(visibleEvent, Date.now() - context.startedAt);
      await context.publishVisibleMilestones(observation);
      context.streamOutputCommitted = context.streamOutputCommitted || observation.outputCommitted;
      yield visibleEvent.type === "finish" && context.signatureRepairAttempted
        ? { ...visibleEvent, signedReasoningReset: true }
        : visibleEvent;
    }
  }

  for (const pendingEvent of context.pendingRetrySafeEvents.splice(0)) {
    context.emittedEvent = true;
    const observation = observeVisibleStreamEvent(pendingEvent, Date.now() - context.startedAt);
    await context.publishVisibleMilestones(observation);
    context.streamOutputCommitted = context.streamOutputCommitted || observation.outputCommitted;
    yield pendingEvent.type === "finish" && context.signatureRepairAttempted
      ? { ...pendingEvent, signedReasoningReset: true }
      : pendingEvent;
  }
}
