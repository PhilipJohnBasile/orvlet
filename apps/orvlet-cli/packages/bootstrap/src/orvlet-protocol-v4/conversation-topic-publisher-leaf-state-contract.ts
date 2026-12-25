import type { LogEntry, Subscription } from "./conversation-topic-publisher-leaf-types.js";
import type { ProductProjection } from "./product-projection.js";

export abstract class ConversationTopicPublisherStateContract {
  protected abstract projection: ProductProjection;
  protected abstract readonly now: () => number;
  protected abstract readonly retention: number;
  protected abstract readonly subscriberBufferMaxOps: number;
  protected abstract readonly subscriberBufferMaxBytes: number;
  protected abstract readonly log: LogEntry[];
  protected abstract floorSeq: number;
  protected abstract readonly subscriptions: Map<string, Subscription>;
  protected abstract readonly subscriptionIdByConnection: Map<string, string>;
  protected abstract nextSubscriptionSerial: number;
  protected abstract nextLogicalFrameSerial: number;
  protected abstract wireSnapshotBytesUpperBound: number;
  abstract readonly topic: string;
  protected abstract readonly sessionId: string;
  protected abstract readonly logEpoch: string;
}
