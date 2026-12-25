import { ConversationTopicPublisherSeedsMethods } from "./conversation-topic-publisher-leaf-seeds.js";
import {
  type CommandEnvelope,
  type ConversationSnapshot,
  type ConversationTopicFrame,
  DELIVERY_PROFILES,
  type DeliveryProfile,
  PROTOCOL_V4_LIMITS,
  type QueueItem,
  filterConversationRowsForProfile,
  utf8JsonByteLength,
} from "@orvlet/shared/orvlet-protocol-v4";


export abstract class ConversationTopicPublisherWireMeasurementMethods extends ConversationTopicPublisherSeedsMethods {

  /** Tested/The door is shared logical TopicFrame The Nude (not the Naked) snapshot the size). */
  override getWireSnapshotLogicalBytes(): number {
    return this.measureWireSnapshotBytes(this.getWireSnapshot());
  }

  /**
   * Submit a quick photo: rows With the window ( snapshotTailWindowRows),
   * totalCount/firstRowId keep the full line — the client to `window[0].rowId === firstRowId`
   * It was the first time, the historical rows/range View the full volume of the image inside
   * (rows/range Source of data + findRow/messageId The point depends on it) only cuts the border.
   */
  protected override getWireSnapshot(snapshot = this.projection.getSnapshot()): ConversationSnapshot {
    return this.getWireSnapshotForProfile(DELIVERY_PROFILES.continuous, snapshot);
  }

  protected override getWireSnapshotForProfile(
    profile: DeliveryProfile,
    snapshot = this.projection.getSnapshot(),
  ): ConversationSnapshot {
    const visibleRows = filterConversationRowsForProfile(snapshot.rows.window, profile);
    const visibleSnapshot: ConversationSnapshot = {
      ...snapshot,
      rows: {
        ...snapshot.rows,
        window: visibleRows,
        totalCount: visibleRows.length,
        firstRowId: visibleRows[0]?.rowId ?? null,
      },
    };
    const limit = PROTOCOL_V4_LIMITS.snapshotTailWindowRows;
    if (visibleRows.length <= limit) return visibleSnapshot;
    return {
      ...visibleSnapshot,
      rows: { ...visibleSnapshot.rows, window: visibleRows.slice(-limit) },
    };
  }

  /**
   * input admission The candidate projection: with complete QueueItem express the same part intent, Cover text and annex references.
   * QueueItem Metadata is not less than immediately after the start user row, Therefore, the entrance through this gate will not be the first time in the following
   * snapshot This method becomes non-transferable. Read-only, no writing admission / event log.
   */
  override measureInputAdmissionProjectionBytes(
    envelope: CommandEnvelope,
    admission: { admissionSeq: number; admittedAt: number; queueItemId: string },
  ): number | null {
    const raw = envelope.payload as {
      text?: string;
      displayText?: string;
      attachments?: QueueItem["attachments"];
      firstInput?: { text: string; attachments?: QueueItem["attachments"] };
    };
    const input = envelope.type === "createSession" ? raw.firstInput : raw;
    if (
      !input ||
      (envelope.type !== "createSession" &&
        envelope.type !== "sendText" &&
        envelope.type !== "sendDesignImplementation" &&
        envelope.type !== "sendGoalCommand" &&
        envelope.type !== "compact")
    ) {
      return null;
    }
    const snapshot = this.projection.getSnapshot();
    const queueItem: QueueItem = {
      sourceCommandId: envelope.commandId,
      queueItemId: admission.queueItemId,
      clientId: envelope.clientId || "cli",
      kind:
        envelope.type === "compact"
          ? "compact"
          : envelope.type === "sendGoalCommand"
            ? "sendGoalCommand"
            : "sendText",
      text:
        envelope.type === "compact"
          ? "/compact"
          : envelope.type === "sendGoalCommand"
            ? raw.displayText?.trim() || `/goal ${(input.text ?? "").trim()}`
            : (input.text ?? ""),
      attachments: input.attachments ?? [],
      delivery: { requested: "queue", admitted: "queue" },
      order: {
        admissionSeq: admission.admissionSeq,
        queuePosition: snapshot.queue.items.length,
      },
      steer: { state: "notRequested" },
      dispatch: { state: "queued" },
      admittedAt: admission.admittedAt,
    };
    const candidate: ConversationSnapshot = {
      ...snapshot,
      queue: { ...snapshot.queue, items: [...snapshot.queue.items, queueItem] },
    };
    return this.measureWireSnapshotBytes(this.getWireSnapshot(candidate));
  }

  protected override measureWireSnapshotBytes(snapshot: ConversationSnapshot): number {
    // subscriptionId/time/seq Use of BON publisher The longest standard that can be generated indicates that the measurement is not just counted payload.
    const frame: ConversationTopicFrame = {
      topic: this.topic,
      subscriptionId: `sub-${this.logEpoch}-${Number.MAX_SAFE_INTEGER}`,
      fromSeq: 0,
      toSeq: snapshot.seq,
      sentAt: Number.MAX_SAFE_INTEGER,
      payload: { kind: "snapshot", snapshot },
    };
    return utf8JsonByteLength(frame);
  }
}
