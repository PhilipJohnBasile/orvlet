import { ConversationTopicPublisherResyncMethods } from "./conversation-topic-publisher-leaf-resync.js";
import type { ConversationSubscribeResult, Subscription } from "./conversation-topic-publisher-leaf-types.js";
import type { TopicFrameReservation } from "./topic-frame-reservation.js";
import type {
  ConversationTopicFrame,
  SubscribeAck,
  TopicFrameDeliveryKind,
} from "@orvlet/shared/orvlet-protocol-v4";


export abstract class ConversationTopicPublisherReservationsMethods extends ConversationTopicPublisherResyncMethods {

  protected override reserveFrame(
    subscription: Subscription,
    frame: ConversationTopicFrame,
    snapshotRecovery: boolean,
    deliveryKind: TopicFrameDeliveryKind,
  ): TopicFrameReservation<ConversationTopicFrame> {
    let committed = false;
    const reservation: TopicFrameReservation<ConversationTopicFrame> = {
      deliveryKind,
      logicalFrameId: `${subscription.subscriptionId}-lf-${this.nextLogicalFrameSerial++}`,
      logicalFrameOrdinal: subscription.nextLogicalFrameOrdinal++,
      frame,
      commit: () => {
        if (committed) return true;
        if (
          this.subscriptions.get(subscription.subscriptionId) !== subscription ||
          subscription.inFlight !== reservation
        ) {
          return false;
        }
        subscription.sentSeq = frame.toSeq;
        subscription.inFlight = null;
        if (snapshotRecovery) {
          // snapshot on the way resyncRequired It will stop receiving delta.
          // If the authority water level goes on again, the next reservation Must be updated snapshot.
          subscription.resyncRequired = this.currentSeq > frame.toSeq;
        }
        committed = true;
        return true;
      },
    };
    subscription.inFlight = reservation;
    return reservation;
  }

  protected override subscribeResult(
    ack: SubscribeAck,
    reservation: TopicFrameReservation<ConversationTopicFrame> | null,
    rollback: () => boolean,
  ): ConversationSubscribeResult {
    return {
      ack,
      reservation,
      rollback,
      // Compatible with old publisher Examples: to read frame It means local transport has been accepted.
      // Production gateway read-only reservation, It will not trigger it getter.
      get frame() {
        reservation?.commit();
        return reservation?.frame ?? null;
      },
    };
  }

  protected override ackFor(subscription: Subscription, mode: SubscribeAck["mode"]): SubscribeAck {
    return {
      subscriptionId: subscription.subscriptionId,
      mode,
      logEpoch: this.logEpoch,
    };
  }

  protected override frameShell(
    subscription: Subscription,
  ): Pick<ConversationTopicFrame, "topic" | "subscriptionId" | "sentAt"> {
    return {
      topic: this.topic,
      subscriptionId: subscription.subscriptionId,
      sentAt: this.now(),
    };
  }
}
