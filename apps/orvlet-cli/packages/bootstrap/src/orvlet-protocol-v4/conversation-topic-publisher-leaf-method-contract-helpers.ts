import { ConversationTopicPublisherPublicMethodContract } from "./conversation-topic-publisher-leaf-method-contract-public.js";
import type { ConversationSubscribeResult, Subscription } from "./conversation-topic-publisher-leaf-types.js";
import type { TopicFrameReservation } from "./topic-frame-reservation.js";
import type { SessionEvent } from "@orvlet/contracts";
import type {
  ConversationSnapshot,
  ConversationTopicFrame,
  DeliveryProfile,
  SubscribeAck,
  TopicFrameDeliveryKind,
} from "@orvlet/shared/orvlet-protocol-v4";


export abstract class ConversationTopicPublisherHelpersMethodContract extends ConversationTopicPublisherPublicMethodContract {
  protected abstract getWireSnapshot(snapshot?: ConversationSnapshot): ConversationSnapshot;

  protected abstract getWireSnapshotForProfile(
    profile: DeliveryProfile,
    snapshot?: ConversationSnapshot,
  ): ConversationSnapshot;

  protected abstract measureWireSnapshotBytes(snapshot: ConversationSnapshot): number;

  protected abstract get currentSeq(): number;

  protected abstract tryBatchHydration(events: readonly SessionEvent[]): boolean;

  protected abstract projectionLimitForEvent(event: SessionEvent): number;

  protected abstract resyncRollback(
    subscription: Subscription,
    reservation: TopicFrameReservation<ConversationTopicFrame>,
    previous: Pick<
      Subscription,
      "buffer" | "bufferBytes" | "resyncRequired" | "sentSeq" | "inFlight"
    >,
  ): () => boolean;

  protected abstract reserveFrame(
    subscription: Subscription,
    frame: ConversationTopicFrame,
    snapshotRecovery: boolean,
    deliveryKind: TopicFrameDeliveryKind,
  ): TopicFrameReservation<ConversationTopicFrame>;

  protected abstract subscribeResult(
    ack: SubscribeAck,
    reservation: TopicFrameReservation<ConversationTopicFrame> | null,
    rollback: () => boolean,
  ): ConversationSubscribeResult;

  protected abstract ackFor(subscription: Subscription, mode: SubscribeAck["mode"]): SubscribeAck;

  protected abstract frameShell(
    subscription: Subscription,
  ): Pick<ConversationTopicFrame, "topic" | "subscriptionId" | "sentAt">;
}
