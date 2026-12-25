import { nonNegativeHardBound } from "./conversation-topic-publisher-leaf-buffer-helpers.js";
import {
  HYDRATION_ACTION_BYTES_PER_WIRE_ROW,
  HYDRATION_EVENT_WIRE_OVERHEAD_BYTES,
  coldHydrationJsonByteLength,
  hydrationSequenceNumberBytes,
} from "./conversation-topic-publisher-leaf-byte-helpers.js";
import { ProjectionPayloadTooLargeError } from "./conversation-topic-publisher-leaf-error.js";
import { ConversationTopicPublisherReservationsMethods } from "./conversation-topic-publisher-leaf-reservations.js";
import type {
  ConversationTopicPublisherOptions,
  LogEntry,
  Subscription,
} from "./conversation-topic-publisher-leaf-types.js";
import { ProductProjection } from "./product-projection.js";
import type { SessionEvent } from "@orvlet/contracts";
import { type ConversationSnapshot, PROTOCOL_V4_LIMITS } from "@orvlet/shared/orvlet-protocol-v4";


export class ConversationTopicPublisher extends ConversationTopicPublisherReservationsMethods {
  readonly topic: string;
  protected override projection: ProductProjection;
  protected override readonly now: () => number;
  protected override readonly retention: number;
  protected override readonly subscriberBufferMaxOps: number;
  protected override readonly subscriberBufferMaxBytes: number;
  /** bounded logs: seq The order; resume only when (floorSeq, currentSeq] internally legal. */
  protected override readonly log: LogEntry[] = [];
  /** Keep the window below: base.seq < floorSeq The recovery request has not been renewed → Only can snapshot. */
  protected override floorSeq = 0;
  protected override readonly subscriptions = new Map<string, Subscription>();
  protected override readonly subscriptionIdByConnection = new Map<string, string>();
  protected override nextSubscriptionSerial = 1;
  protected override nextLogicalFrameSerial = 1;
  /** current snapshot logical frame Conservative upper world; flow adding only accumulated increase, approaching the upper limit to accurately ordered. */
  protected override wireSnapshotBytesUpperBound: number;

  constructor(
    protected readonly sessionId: string,
    protected readonly logEpoch: string,
    options: ConversationTopicPublisherOptions = {},
  ) {
    super();
    this.topic = `conversation/${sessionId}`;
    this.projection = new ProductProjection(sessionId, logEpoch);
    this.now = options.now ?? Date.now;
    this.retention = options.retention ?? PROTOCOL_V4_LIMITS.eventRetentionPerSession;
    this.subscriberBufferMaxOps = nonNegativeHardBound(
      options.subscriberBufferMaxOps,
      PROTOCOL_V4_LIMITS.subscriberBufferMaxOps,
      "subscriberBufferMaxOps",
    );
    this.subscriberBufferMaxBytes = nonNegativeHardBound(
      options.subscriberBufferMaxBytes,
      PROTOCOL_V4_LIMITS.subscriberBufferMaxBytes,
      "subscriberBufferMaxBytes",
    );
    this.wireSnapshotBytesUpperBound = this.measureWireSnapshotBytes(this.getWireSnapshot());
  }

  override getSnapshot(): ConversationSnapshot {
    return this.projection.getSnapshot();
  }

  protected override get currentSeq(): number {
    return this.projection.getSnapshot().seq;
  }

  /**
   * in the existing publisher The internal gravity projection, retain connection-owned subscriptions.
   *
   * gateway The past delete publisher The new example, projection The old example is recovered
   * of subscription registry / ownership / in-flight reservation They are lost.The heavy material is
   * the same topic authority The status replacement should only be allowed to be subscribed resync, Not to change publisher The identity.
   */
  override rehydrate(
    events: readonly SessionEvent[],
    options: { onPayloadTooLarge?: (error: ProjectionPayloadTooLargeError) => void } = {},
  ): void {
    // Replacement cannot be cleared at the moment projection/log/subscription delivery, Again by section replay:
    // No ordinary reducer The unusual will take topic Stay in the semi-rebound state. candidates publisher Not accepting the subscription,
    // Complete replay (Included logical size Only once after success adopt Authority of data.
    let candidate = new ConversationTopicPublisher(this.sessionId, this.logEpoch, {
      now: this.now,
      retention: this.retention,
      subscriberBufferMaxOps: this.subscriberBufferMaxOps,
      subscriberBufferMaxBytes: this.subscriberBufferMaxBytes,
    });
    const usedBatchHydration = candidate.tryBatchHydration(events);
    if (!usedBatchHydration) {
      // Conservation of the upper boundaries does not represent authority projection It must be exaggerated; regaining from the air candidate to the atomic incident
      // admission, retain 16MiB fail-closed Refusing a single oversize The old word of continuing the end.”
      candidate = new ConversationTopicPublisher(this.sessionId, this.logEpoch, {
        now: this.now,
        retention: this.retention,
        subscriberBufferMaxOps: this.subscriberBufferMaxOps,
        subscriberBufferMaxBytes: this.subscriberBufferMaxBytes,
      });
      for (const event of events) {
        try {
          candidate.ingest(event);
        } catch (error) {
          if (!(error instanceof ProjectionPayloadTooLargeError)) throw error;
          if (!options.onPayloadTooLarge) throw error;
          options.onPayloadTooLarge(error);
        }
      }
    }

    this.projection = candidate.projection;
    if (usedBatchHydration) {
      // The mass repair will bring the origin actions Delayed to the end materialization; If allow client
      // In the middle of the old picture base Following this journal, batch Old never held canEdit/canRetry cannot be
      // fixed point cancellation. rehydrate Require all existing subscriptions resync, So in the present seq established snapshot
      // recovery boundary; After that, the new events remained normal from the water level resume, not changed replayable Restore the word.
      this.log.splice(0, this.log.length);
      this.floorSeq = candidate.currentSeq;
    } else {
      // strict fallback No delay materialization, Complete preservation of original retained-log Restore the word.
      this.log.splice(0, this.log.length, ...candidate.log);
      this.floorSeq = candidate.floorSeq;
    }
    this.wireSnapshotBytesUpperBound = candidate.wireSnapshotBytesUpperBound;
    for (const subscription of this.subscriptions.values()) {
      subscription.buffer = [];
      subscription.bufferBytes = 0;
      subscription.resyncRequired = true;
      subscription.sentSeq = 0;
      // adopt The old projection No more reservation commit; failed replay Never touched it reservation.
      subscription.inFlight = null;
    }
  }

  /**
   * Cold Recovery Fast Route: Only amendments have not yet been published candidate. protocol wire snapshot Fixed only contains the end 60 and the
   * Therefore row Updates are only accumulated tail of delta, No more materialize of actions by reserve
   * Complete schema Upper ground; has gone out tail Conservative growth is touched payload limit It is eliminated through accurate measurements.
   * Finally, only one full line actions The total cost of the incident/linear growth of linear growth.
   */
  protected override tryBatchHydration(events: readonly SessionEvent[]): boolean {
    this.projection.beginHydrationReplay();
    let measuredBytes = this.wireSnapshotBytesUpperBound;
    let measuredSequenceNumberBytes = hydrationSequenceNumberBytes(
      this.projection.getSnapshot().seq,
    );
    let encodedGrowthSinceMeasurement = 0;

    for (let index = 0; index < events.length; index += 1) {
      const event = events[index]!;
      const deltas = this.projection.applyHydrationEvent(event);
      const finalEvent = index === events.length - 1;
      const projectionLimit = this.projectionLimitForEvent(event);
      const mustMeasureSnapshot = finalEvent || deltas.some((delta) => delta.op === "row.removed");

      if (finalEvent) this.projection.completeHydrationReplay();
      const snapshot = this.projection.getSnapshot();
      if (!mustMeasureSnapshot && deltas.length > 0) {
        let wireRowIds: Set<number> | undefined;
        const wireDeltas = deltas.filter((delta) => {
          if (delta.op === "state.updated" || delta.op === "row.appended") return true;
          if (delta.op === "row.removed") return false;
          wireRowIds ??= new Set(
            snapshot.rows.window
              .slice(-PROTOCOL_V4_LIMITS.snapshotTailWindowRows)
              .map((row) => row.rowId),
          );
          const rowId = delta.op === "row.upserted" ? delta.row.rowId : delta.rowId;
          return wireRowIds.has(rowId);
        });
        if (wireDeltas.length > 0) {
          encodedGrowthSinceMeasurement +=
            coldHydrationJsonByteLength({ kind: "deltas", deltas: wireDeltas }) +
            HYDRATION_EVENT_WIRE_OVERHEAD_BYTES;
        }
      }

      const actionBytesUpperBound = finalEvent
        ? 0
        : Math.min(snapshot.rows.window.length, PROTOCOL_V4_LIMITS.snapshotTailWindowRows) *
          HYDRATION_ACTION_BYTES_PER_WIRE_ROW;
      const currentSequenceNumberBytes = hydrationSequenceNumberBytes(snapshot.seq);
      const sequenceNumberGrowth = Math.max(
        0,
        currentSequenceNumberBytes - measuredSequenceNumberBytes,
      );
      let upperBound =
        measuredBytes +
        encodedGrowthSinceMeasurement +
        sequenceNumberGrowth +
        actionBytesUpperBound;
      if (mustMeasureSnapshot || upperBound > projectionLimit) {
        // Conservative delta The accumulated value returns directly once the excess is exceeded strict Repeat the word upsert
        // Even if it does not increase snapshot It will also return; fixed 32-event The test will be repeated checkpoint.
        measuredBytes = this.measureWireSnapshotBytes(this.getWireSnapshot());
        measuredSequenceNumberBytes = currentSequenceNumberBytes;
        encodedGrowthSinceMeasurement = 0;
        upperBound = measuredBytes + actionBytesUpperBound;
      }
      if (upperBound > projectionLimit) return false;
    }

    if (events.length === 0) {
      this.projection.completeHydrationReplay();
      measuredBytes = this.measureWireSnapshotBytes(this.getWireSnapshot());
    }
    this.wireSnapshotBytesUpperBound = measuredBytes;
    return true;
  }


}

export { ProjectionPayloadTooLargeError } from "./conversation-topic-publisher-leaf-error.js";
