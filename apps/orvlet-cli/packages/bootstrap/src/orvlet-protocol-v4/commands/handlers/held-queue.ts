// Held-queue decisions run inside the existing command admission; runtime remains the queue owner.
import type { V4CommandCoreHost, V4SessionRecordView } from "../types.js";

/** Held inputs require an explicit delivery decision at command admission. */
class V4HeldQueueDispositionRequiredError extends Error {
  readonly reasonCode = "heldQueueDispositionRequired";
  constructor() {
    super("held queue requires heldQueueDisposition (clearQueueAndSend | keepQueueAndSend | resumeQueueAndSend)");
    this.name = "V4HeldQueueDispositionRequiredError";
  }
}

/** A decision about an older item set cannot clear or release a changed queue. */
class V4HeldQueueConfirmationStaleError extends Error {
  readonly reasonCode = "guard.heldQueueConfirmationStale";
  constructor() {
    super("paused queue changed after send confirmation opened");
    this.name = "V4HeldQueueConfirmationStaleError";
  }
}

/** Validate the held decision before input admission. Resume is applied only after admission. */
export async function applyHeldQueueDisposition(
  host: V4CommandCoreHost,
  record: V4SessionRecordView,
  disposition: "clearQueueAndSend" | "keepQueueAndSend" | "resumeQueueAndSend" | undefined,
  expectedQueueItemIds?: readonly string[],
): Promise<void> {
  const routing = host.getInputRoutingMode?.(record.app.sessionId) ?? null;
  if (routing !== "choice") return;
  if (!disposition) {
    throw new V4HeldQueueDispositionRequiredError();
  }
  if (expectedQueueItemIds) {
    const expected = new Set(expectedQueueItemIds);
    const sameItems =
      expected.size === expectedQueueItemIds.length &&
      host.getQueueLength?.(record.app.sessionId) === expected.size &&
      expectedQueueItemIds.every(
        (queueItemId) => host.getQueueItem?.(record.app.sessionId, queueItemId) !== null,
      );
    if (!sameItems) {
      throw new V4HeldQueueConfirmationStaleError();
    }
  }
  if (disposition === "clearQueueAndSend") {
    await record.app.clearQueueItems();
    await record.app.setQueueAutoDrain(true);
  }
}

/** Enable delivery only after the new input has crossed Core admission. Legacy keep stays held. */
export async function resumeQueueAfterInputAdmission(
  host: V4CommandCoreHost,
  record: V4SessionRecordView,
): Promise<void> {
  await record.app.setQueueAutoDrain(true);
  await host.afterLegacyStateMutation?.(record, "queue_auto_drain_resumed");
}

