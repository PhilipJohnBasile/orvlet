import type { ConversationSubscriberBufferLimits, ConversationSubscriberBufferResult } from "./conversation-topic-publisher-leaf-types.js";
import {
  type ConversationDelta,
  PROTOCOL_V4_LIMITS,
  coalesceConversationDeltas,
  utf8JsonByteLength,
} from "@orvlet/shared/orvlet-protocol-v4";

export function nonNegativeHardBound(value: number | undefined, maximum: number, name: string): number {
  const resolved = value ?? maximum;
  if (!Number.isFinite(resolved) || resolved < 0) {
    throw new RangeError(`${name} must be a non-negative finite number`);
  }
  return Math.min(Math.floor(resolved), maximum);
}

/**
 * profile filter after the delta Enter this purely function; first with the existing buffer The fusion coalesce,
 * Again to press op/UTF-8 bytes double limit decision — the limits must be really implemented, only stay naked delta[] without a judgment,
 * Slow subscribers will continue to accumulate and eventually generate uncontrollable dwarfs.
 */
export function appendConversationSubscriberBuffer(
  current: readonly ConversationDelta[],
  incoming: readonly ConversationDelta[],
  limits: ConversationSubscriberBufferLimits = {},
): ConversationSubscriberBufferResult {
  const maxOps = nonNegativeHardBound(
    limits.maxOps,
    PROTOCOL_V4_LIMITS.subscriberBufferMaxOps,
    "maxOps",
  );
  const maxBytes = nonNegativeHardBound(
    limits.maxBytes,
    PROTOCOL_V4_LIMITS.subscriberBufferMaxBytes,
    "maxBytes",
  );
  const deltas = coalesceConversationDeltas([...current, ...incoming]);
  if (deltas.length > maxOps) return { kind: "overflow" };
  const encodedBytes = utf8JsonByteLength({ kind: "deltas", deltas });
  if (encodedBytes > maxBytes) return { kind: "overflow" };
  return { kind: "buffered", deltas, encodedBytes };
}
