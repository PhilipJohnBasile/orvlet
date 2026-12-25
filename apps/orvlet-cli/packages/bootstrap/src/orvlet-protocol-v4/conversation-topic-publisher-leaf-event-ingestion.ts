import { appendConversationSubscriberBuffer } from "./conversation-topic-publisher-leaf-buffer-helpers.js";
import { PROJECTION_TERMINAL_RESERVE_BYTES } from "./conversation-topic-publisher-leaf-byte-helpers.js";
import { ProjectionPayloadTooLargeError } from "./conversation-topic-publisher-leaf-error.js";
import { ConversationTopicPublisherRowTargetReadsMethods } from "./conversation-topic-publisher-leaf-row-target-reads.js";
import { type SessionEvent, SessionEventType } from "@orvlet/contracts";
import {
  type ConversationDelta,
  PROTOCOL_V4_LIMITS,
  filterConversationDeltasForProfile,
  utf8JsonByteLength,
} from "@orvlet/shared/orvlet-protocol-v4";


export abstract class ConversationTopicPublisherEventIngestionMethods extends ConversationTopicPublisherRowTargetReadsMethods {

  /** Applied Authority Events: Projects Advance + The Diary Account + to all subscribers flush buffer. */
  override ingest(event: SessionEvent): void {
    const projectionLimit =
      event.type === SessionEventType.TurnComplete || event.type === SessionEventType.TurnError
        ? PROTOCOL_V4_LIMITS.logicalFrameAssemblyMaxBytes
        : PROTOCOL_V4_LIMITS.logicalFrameAssemblyMaxBytes - PROJECTION_TERMINAL_RESERVE_BYTES;
    const streamingAppend = this.projection.establishedStreamingAppend(event);
    const streamingUpperBound =
      streamingAppend === null ? null : utf8JsonByteLength(streamingAppend) + 64;
    let deltas: ConversationDelta[] | null;
    if (
      streamingUpperBound !== null &&
      this.wireSnapshotBytesUpperBound + streamingUpperBound <= projectionLimit
    ) {
      deltas = this.projection.applyEvent(event);
      this.wireSnapshotBytesUpperBound += streamingUpperBound;
    } else {
      let candidateBytes = 0;
      deltas = this.projection.applyEventAtomically(event, (snapshot) => {
        candidateBytes = this.measureWireSnapshotBytes(this.getWireSnapshot(snapshot));
        return candidateBytes <= projectionLimit;
      });
      if (deltas === null) throw new ProjectionPayloadTooLargeError(candidateBytes);
      this.wireSnapshotBytesUpperBound = candidateBytes;
    }
    this.log.push({ seq: event.sequenceNumber, deltas });
    while (this.log.length > this.retention) {
      const evicted = this.log.shift();
      if (evicted) this.floorSeq = evicted.seq;
    }
    if (deltas.length === 0) return;
    for (const subscription of this.subscriptions.values()) {
      if (subscription.resyncRequired) continue;
      const filtered = filterConversationDeltasForProfile(deltas, subscription.profile);
      const next = appendConversationSubscriberBuffer(subscription.buffer, filtered, {
        maxOps: this.subscriberBufferMaxOps,
        maxBytes: this.subscriberBufferMaxBytes,
      });
      if (next.kind === "overflow") {
        subscription.buffer = [];
        subscription.bufferBytes = 0;
        subscription.resyncRequired = true;
        continue;
      }
      subscription.buffer = next.deltas;
      subscription.bufferBytes = next.encodedBytes;
    }
  }

  protected override projectionLimitForEvent(event: SessionEvent): number {
    return event.type === SessionEventType.TurnComplete || event.type === SessionEventType.TurnError
      ? PROTOCOL_V4_LIMITS.logicalFrameAssemblyMaxBytes
      : PROTOCOL_V4_LIMITS.logicalFrameAssemblyMaxBytes - PROJECTION_TERMINAL_RESERVE_BYTES;
  }
}
