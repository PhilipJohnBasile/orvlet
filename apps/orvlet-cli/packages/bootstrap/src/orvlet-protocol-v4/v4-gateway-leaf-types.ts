import type { SessionSubagentsSeed, SessionUsageSeed } from "./product-projection-leaf-types.js";
import type { SessionEvent } from "@orvlet/contracts";
import type {
  ConversationOpenTiming,
  ConversationSnapshot,
  RoutedTopicWireFrame,
  SubscribeAck,
} from "@orvlet/shared/orvlet-protocol-v4";

export interface PersistedEventsLoadResult {
  events: SessionEvent[];
  synthesized: boolean;
  /** durable transcript: after restart, the live buffer is injected before repairing the store-verified child manifest. */
  subagentsSeed?: SessionSubagentsSeed;
  /** shared_context is not a visible row; just disable the handover metadata downstream. */
  sharedContextImport?: ConversationSnapshot["sharedContextImport"];
  /** The memory eventStore snapshot has included the raw sequence watermark. */
  sourceEventSeq?: number;
  /** Interrupted last turn derived from the store (specs/interrupted-turns.md); absent = none. */
  interruption?: ConversationSnapshot["interruption"];
  /** Imported-conversation sync that needs review (specs/imported-agent-chat-sync-v153-row-1395.md). */
  importSync?: ConversationSnapshot["importSync"];
  /** Seeds with the same capacity as this historical event; null means it has been scanned but there is no historical watermark. */
  usageSeed?: SessionUsageSeed | null;
}

export type V4GatewayErrorContext = Record<string, unknown>;

/**
 * A read returns **the whole byte**, to be reused for reads.
 *
 * Two families share this table: sent attachment preview (`attachmentRead`) and dwf user product
 * (`workflowRunArtifactRead`). Sharing is intentional—the two have the same TTL, budget,
 * oldest push, and `sessionId` on session destruction. Splitting them into two tables would give two copies, **each** with the budget of bits,
 * so the "how many bits are stored" limit would no longer be clear.
 *
 * Key space is distinguished by **the first token** (`att` / `dwfart`), not by field numbers or content—the keys of the two families
 * are separated by NUL at the fourth or fifth segment; with the same number of segments, contents may also collide (a "1" product id and one attachmentIndex
 * 1 have only one segment, so equality cannot prove segregation).
 *
 * `bytes` is null while still in flight: at this point it is not counted in the budget, nor will it be evicted according to the budget;
 * awaiting the entry will only allow the next chunk to re-read the entire file, and this table is what is to be eliminated).
 */
export interface BinaryReadCacheEntry {
  sessionId: string;
  accessedAt: number;
  bytes: number | null;
  payload: Promise<{ bytes: Uint8Array; mediaType: string }>;
}

export interface ConversationV4GatewayOptions {
  now?: () => number;
  /** logEpoch Generator (accidentally during the default process; test injection fixed value guarantees certainty). */
  createLogEpoch?: (sessionId: string) => string;
}

export interface FlushState {
  sessionId: string;
  topic: string;
  subscriptionId: string;
  connectionId: string;
  deliveryProfile: "continuous" | "replayable";
  flushWindowMs: number;
  timer: ReturnType<typeof setTimeout> | null;
}

export interface HydrationBuffer {
  cancelled: boolean;
  eventIds: Set<string>;
  rawEvents: SessionEvent[];
}

export interface RawSequenceState {
  /** has been by cold snapshot or live replay The Consumption runtime raw cursor. */
  sourceEventSeq: number;
  /** transportSeq = rawSeq + offset; Meeting sequence=0 It will be corrected forward. */
  offset: number;
  lastTransportSeq: number;
  seenEventIds: Set<string>;
  /** publisher has succeeded apply of event; runtime sink I have seen but still gap buffer Not here to gather. */
  appliedEventIds: Set<string>;
  /** publisher apply Failure Facts: Temporary sink Late to registration waiter It must also be immediately reject. */
  failedEventById: Map<string, Error>;
  /** notify sink It can be disrupted; only from sourceEventSeq+1 It can be projected continuously drain. */
  pendingByRawSeq: Map<number, SessionEvent>;
  /** synthesized hydration When rebuilding the projection, repairing the permanent reading boundary has arrived raw The fact. */
  recentRawEventsById: Map<string, SessionEvent>;
}

export interface ProjectionEventCommitWaiter {
  resolve(): void;
  reject(error: Error): void;
}

/**
 * server The internal part results: initial frame Only for request-scoped post-response outbox
 * Consumption and Public JSON-RPC result schema Always strictly `{ ack }`.
 */
export interface V4SubscribeDispatchResult<TFrame> {
  ack: SubscribeAck & { openTiming?: ConversationOpenTiming };
  initialFrame: TFrame | null;
  initialWires: RoutedTopicWireFrame[];
  commit(): boolean;
}
