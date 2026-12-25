import { ConversationTopicPublisherEventIngestionMethods } from "./conversation-topic-publisher-leaf-event-ingestion.js";
import type {
  ConversationSubscribeParams,
  ConversationSubscribeResult,
  Subscription,
} from "./conversation-topic-publisher-leaf-types.js";
import {
  DELIVERY_PROFILES,
  coalesceConversationDeltas,
  filterConversationDeltasForProfile,
} from "@orvlet/shared/orvlet-protocol-v4";


export abstract class ConversationTopicPublisherSubscriptionCreationMethods extends ConversationTopicPublisherEventIngestionMethods {

  /**
   * Subscription to the decision: base.logEpoch matched and base.seq in the window → resume,
   * otherwise snapshot. same connectionId Reabonnement = Replace the old subscription and cleanse it flush buffer.
   */
  override subscribe(params: ConversationSubscribeParams): ConversationSubscribeResult {
    const result = this.subscribeReserved(params);
    result.reservation?.commit();
    return result;
  }

  /** Production gateway Starting: Starting must also be waiting physical batch All accepted commit. */
  override subscribeReserved(params: ConversationSubscribeParams): ConversationSubscribeResult {
    const previousId = this.subscriptionIdByConnection.get(params.connectionId);
    const previousSubscription =
      previousId === undefined ? undefined : this.subscriptions.get(previousId);
    if (previousId !== undefined) this.subscriptions.delete(previousId);

    const profile = DELIVERY_PROFILES[params.deliveryProfile ?? "replayable"];
    const subscription: Subscription = {
      subscriptionId: `sub-${this.logEpoch}-${this.nextSubscriptionSerial++}`,
      connectionId: params.connectionId,
      profile,
      buffer: [],
      bufferBytes: 0,
      resyncRequired: false,
      sentSeq: 0,
      inFlight: null,
      nextLogicalFrameOrdinal: 1,
    };
    this.subscriptions.set(subscription.subscriptionId, subscription);
    this.subscriptionIdByConnection.set(params.connectionId, subscription.subscriptionId);
    const rollback = (): boolean => {
      // initial reservation commit after replacement already admission, Do not allow late rollback.
      if (
        subscription.inFlight === null ||
        this.subscriptions.get(subscription.subscriptionId) !== subscription ||
        this.subscriptionIdByConnection.get(params.connectionId) !== subscription.subscriptionId
      ) {
        return false;
      }
      this.subscriptions.delete(subscription.subscriptionId);
      if (previousId !== undefined && previousSubscription) {
        this.subscriptions.set(previousId, previousSubscription);
        this.subscriptionIdByConnection.set(params.connectionId, previousId);
      } else {
        this.subscriptionIdByConnection.delete(params.connectionId);
      }
      return true;
    };

    const base = params.base;
    const resumable =
      base !== undefined &&
      base.logEpoch === this.logEpoch &&
      base.seq >= this.floorSeq &&
      base.seq <= this.currentSeq;

    if (!resumable) {
      const reservation = this.reserveFrame(
        subscription,
        {
          ...this.frameShell(subscription),
          fromSeq: 0,
          toSeq: this.currentSeq,
          payload: { kind: "snapshot", snapshot: this.getWireSnapshotForProfile(profile) },
        },
        false,
        "initial",
      );
      return this.subscribeResult(this.ackFor(subscription, "snapshot"), reservation, rollback);
    }

    // resume: Keep in the window (base.seq, current] The same way, the same way as the online filter→coalesce The pipeline.
    const replay = coalesceConversationDeltas(
      filterConversationDeltasForProfile(
        this.log.flatMap((entry) => (entry.seq > base.seq ? entry.deltas : [])),
        profile,
      ),
    );
    if (base.seq === this.currentSeq) {
      subscription.sentSeq = base.seq;
      return this.subscribeResult(this.ackFor(subscription, "resume"), null, () => false);
    }
    subscription.sentSeq = base.seq;
    const reservation = this.reserveFrame(
      subscription,
      {
        ...this.frameShell(subscription),
        fromSeq: base.seq,
        toSeq: this.currentSeq,
        payload: { kind: "deltas", deltas: replay },
      },
      false,
      "initial",
    );
    return this.subscribeResult(this.ackFor(subscription, "resume"), reservation, rollback);
  }
}
