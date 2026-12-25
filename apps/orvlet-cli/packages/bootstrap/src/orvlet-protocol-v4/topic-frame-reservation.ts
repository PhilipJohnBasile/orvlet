import type { TopicFrameDeliveryKind } from "@orvlet/shared/orvlet-protocol-v4";

/** publisher Two stages of water level submission handle. */
export interface TopicFrameReservation<F> {
  /** by publisher admission Authority, physical division and consumer It is not possible to guess in time. */
  readonly deliveryKind: TopicFrameDeliveryKind;
  readonly logicalFrameId: string;
  /** the same subscription Internal transmission increases; for refusal PersistentProtocol The old replay. */
  readonly logicalFrameOrdinal: number;
  readonly frame: F;
  /** Only the present subscription generation The water level is continued to be effective. */
  commit(): boolean;
}
