import { ConversationTopicPublisher } from "./conversation-topic-publisher.js";
import type { TopicFrameReservation } from "./topic-frame-reservation.js";
import { ConversationV4GatewaySequenceWaitersMethods } from "./v4-gateway-leaf-sequence-waiters.js";
import type { FlushState, V4SubscribeDispatchResult } from "./v4-gateway-leaf-types.js";
import { encodeReservedTopicFrame } from "./v4-gateway-leaf-wire-helpers.js";
import type { RoutedTopicFrame, SubscribeAck } from "@orvlet/shared/orvlet-protocol-v4";


export abstract class ConversationV4GatewayWireReservationsMethods extends ConversationV4GatewaySequenceWaitersMethods {

  protected override scheduleFlush(
    routeKey: string,
    state: FlushState,
    publisher: ConversationTopicPublisher,
  ): void {
    if (this.pausedConnections.has(state.connectionId)) return;
    if (state.timer !== null) return;
    const timer = setTimeout(() => {
      state.timer = null;
      // timer It may be received after the line SAT; reserve Check again immediately beforehand; do not produce a race-condition frame.
      if (this.pausedConnections.has(state.connectionId)) return;
      // Inert cleaning: the subscription has been replaced/withdrawal→ Remove the condition, not producing.
      if (!publisher.hasSubscription(state.subscriptionId, state.connectionId)) {
        this.flushStates.delete(routeKey);
        return;
      }
      const reservation = publisher.reserveFlush(state.subscriptionId);
      if (!reservation) return;
      try {
        this.emitReservation(reservation);
      } catch (error) {
        this.host.onError?.("v4.frame.emit", error);
      }
    }, state.flushWindowMs);
    // CLI The process is not withdrawn flush The timing is hanging.
    timer.unref?.();
    state.timer = timer;
  }

  protected override emitReservation<F extends RoutedTopicFrame>(
    reservation: TopicFrameReservation<F>,
  ): boolean {
    // resync/subscribe recovery has entered request-scoped outbox The time, online
    // flush Repeat the same inFlight will give physical wire Received ACK response The front station.
    if (this.controlReservations.has(reservation)) return false;
    const wires = encodeReservedTopicFrame(reservation as TopicFrameReservation<RoutedTopicFrame>);
    for (const wire of wires) this.host.emitWireFrame(wire);
    return reservation.commit();
  }

  protected override subscribeDispatch<F extends RoutedTopicFrame>(
    ack: SubscribeAck,
    reservation: TopicFrameReservation<F> | null,
    afterCommit?: () => void,
  ): V4SubscribeDispatchResult<F> {
    const initialWires = reservation
      ? encodeReservedTopicFrame(reservation as TopicFrameReservation<RoutedTopicFrame>)
      : [];
    if (reservation) this.controlReservations.add(reservation);
    let afterCommitRan = false;
    return {
      ack,
      initialFrame: reservation?.frame ?? null,
      initialWires,
      commit: () => {
        if (!reservation) return true;
        this.controlReservations.delete(reservation);
        const committed = reservation.commit();
        if (committed && !afterCommitRan) {
          afterCommitRan = true;
          // control reservation Wait ACK/outbox admission At the time, there is flush timer
          // It may have been triggered and due to the same inFlight being suppressed. commit After that, it must be driven publisher,
          // In other words, during the period delta We will always wait until the next time ingest/publish Only to see.
          afterCommit?.();
        }
        return committed;
      },
    };
  }
}
