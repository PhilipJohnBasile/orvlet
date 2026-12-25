import type { TopicFrameReservation } from "./topic-frame-reservation.js";
import type {
  ConversationDelta,
  ConversationTopicFrame,
  DeliveryProfile,
  DeliveryProfileName,
  SubscribeAck,
} from "@orvlet/shared/orvlet-protocol-v4";

// Conversation topic publisher (publishes to the outer shell).
// CLI-side runtime authority: bounded in-memory delta log (logEpoch + window) + subscribe(base)
// Decision (resume/snapshot) + per-subscriber flush pipeline (filter → coalesce → send).
//
// Boundary of responsibility:
// - This is just the "event" → authoritative accounting, not network IO / time—flush timing is driven by the host
//   (host-side profile.flushWindowMs modification; called manually in tests), keeping the measurable pure advancement.
// - Recovery and continuation share a common pipeline: resume initial = delta retained in the window (base.seq, current]
//   then filter and coalesce again through that subscriber's profile,
//   Therefore, `snapshot(W)+continued flow` ≡ full recovery; the golden test can directly cover the recovery path.
// - Re-subscription = replacement: a duplicate subscribe with the same connectionId removes the old subscription and cleans it up
//   flush buffer; the previous subscriptionId no longer emits frames, and the client removes the old generation for subId.

export interface LogEntry {
  seq: number;
  deltas: ConversationDelta[];
}

export interface Subscription {
  subscriptionId: string;
  connectionId: string;
  profile: DeliveryProfile;
  /** flush buffer: pushes whose time has passed and that have been profile-filtered; coalesce and jitter on flush. */
  buffer: ConversationDelta[];
  bufferBytes: number;
  /** After the buffer exceeds its limit, retain only the resume intent and stop accumulating delta for slow subscribers. */
  resyncRequired: boolean;
  /** Watermark: the next fromSeq over the interval (fromSeq, toSeq]. */
  sentSeq: number;
  /** coded/Stable in the period of writing logical frame. */
  inFlight: TopicFrameReservation<ConversationTopicFrame> | null;
  nextLogicalFrameOrdinal: number;
}

export interface ConversationSubscribeParams {
  connectionId: string;
  base?: { logEpoch: string; seq: number };
  /** Lack of province replayable (ws the assumption; MessagePort The host is clear continuous). */
  deliveryProfile?: DeliveryProfileName;
}

export interface ConversationSubscribeResult {
  ack: SubscribeAck;
  reservation: TopicFrameReservation<ConversationTopicFrame> | null;
  /** initial encode Failure and ACK not yet admission Atoms are replaced by the old subscription. */
  rollback(): boolean;
  /** snapshot or resume The continuation; resume No new time added null (The water level of the client is aligned. */
  readonly frame: ConversationTopicFrame | null;
}

export interface ConversationResyncRequest {
  base: { logEpoch: string; seq: number } | null;
  forceSnapshot?: boolean;
}

export interface ConversationTopicPublisherOptions {
  /** CLI The Clock ( frame.sentAt / clockOffset The estimated source). */
  now?: () => number;
  /** Event retention window (Article), default PROTOCOL_V4_LIMITS.eventRetentionPerSession. */
  retention?: number;
  /** Every subscriber coalesce after op Top limit; mainly used for protocol configuration and border testing. */
  subscriberBufferMaxOps?: number;
  /** Every subscriber logical deltas payload of UTF-8 byte The upper limit. */
  subscriberBufferMaxBytes?: number;
}

export interface ConversationSubscriberBufferLimits {
  maxOps?: number;
  maxBytes?: number;
}

export type ConversationSubscriberBufferResult =
  | {
      kind: "buffered";
      deltas: ConversationDelta[];
      encodedBytes: number;
    }
  | { kind: "overflow" };
