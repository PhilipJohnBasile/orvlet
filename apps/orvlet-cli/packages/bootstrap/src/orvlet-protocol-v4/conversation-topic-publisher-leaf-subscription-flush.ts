import { ConversationTopicPublisherSubscriptionCreationMethods } from "./conversation-topic-publisher-leaf-subscription-creation.js";
import type { TopicFrameReservation } from "./topic-frame-reservation.js";
import type { ConversationTopicFrame } from "@orvlet/shared/orvlet-protocol-v4";


export abstract class ConversationTopicPublisherSubscriptionFlushMethods extends ConversationTopicPublisherSubscriptionCreationMethods {

  override unsubscribe(subscriptionId: string, connectionId?: string): void {
    const subscription = this.subscriptions.get(subscriptionId);
    if (!subscription) return;
    if (connectionId !== undefined && subscription.connectionId !== connectionId) {
      return;
    }
    this.subscriptions.delete(subscriptionId);
    if (this.subscriptionIdByConnection.get(subscription.connectionId) === subscriptionId) {
      this.subscriptionIdByConnection.delete(subscription.connectionId);
    }
  }

  override hasSubscription(subscriptionId: string, connectionId?: string): boolean {
    const subscription = this.subscriptions.get(subscriptionId);
    return Boolean(
      subscription && (connectionId === undefined || subscription.connectionId === connectionId),
    );
  }

  /** Resident Recycling judgment: The session cannot be activated when there is still any subscriber. */
  override hasSubscribers(): boolean {
    return this.subscriptions.size > 0;
  }

  override connectionIdForSubscription(subscriptionId: string): string | null {
    return this.subscriptions.get(subscriptionId)?.connectionId ?? null;
  }

  /**
   * drain one subscriber's flush buffer The host (the host) flushWindowMs to drive).
   * No new content returned null; The area (sentSeq, currentSeq] The cover is filtered seq,
   * Promise, client `frame.fromSeq === store.seq` Continuity is not judged profile The filter effect.
   */
  override reserveFlush(subscriptionId: string): TopicFrameReservation<ConversationTopicFrame> | null {
    const subscription = this.subscriptions.get(subscriptionId);
    if (!subscription) return null;
    if (subscription.inFlight) return subscription.inFlight;
    if (subscription.resyncRequired) {
      subscription.buffer = [];
      subscription.bufferBytes = 0;
      return this.reserveFrame(
        subscription,
        {
          ...this.frameShell(subscription),
          fromSeq: 0,
          toSeq: this.currentSeq,
          payload: {
            kind: "snapshot",
            snapshot: this.getWireSnapshotForProfile(subscription.profile),
          },
        },
        true,
        "online",
      );
    }
    if (subscription.buffer.length === 0 && subscription.sentSeq === this.currentSeq) {
      return null;
    }
    const deltas = subscription.buffer;
    const frame: ConversationTopicFrame = {
      ...this.frameShell(subscription),
      fromSeq: subscription.sentSeq,
      toSeq: this.currentSeq,
      payload: { kind: "deltas", deltas },
    };
    subscription.buffer = [];
    subscription.bufferBytes = 0;
    return this.reserveFrame(subscription, frame, false, "online");
  }

  /** Old single testing facility; production gateway must reserve after that emit-all Success is commit. */
  override flush(subscriptionId: string): ConversationTopicFrame | null {
    const reservation = this.reserveFlush(subscriptionId);
    if (!reservation || !reservation.commit()) return null;
    return reservation.frame;
  }
}
