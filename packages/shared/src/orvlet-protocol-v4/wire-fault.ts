// Modified from upstream v3.14.3 (Apache-2.0; attribution in Orvlet NOTICE.md).
//
// Classification of v4 wire assembly faults: deterministic content failures versus transient ones.
//
// The recovery ladder treats a fault as transient: first a same-subscription resync (the server may
// answer with a resume), then a forced snapshot, then fail closed. That is right for lost fragments,
// timeouts and checksum mismatches, where a resend will probably succeed. It is wrong for a schema
// rejection: the bytes already passed the length, checksum, UTF-8 and JSON checks, so this end cannot
// read the *content* the other end sent, and a resume resends the same deltas, which are rejected
// again. Only a forced snapshot can produce different bytes (specs/dynamic-workflows.md,
// "Content-rejected wire frames").
//
// This module only answers whether a reason code is a deterministic content failure; the two stores
// that consume faults (conversationProjectionStore, sessionsIndexStore) decide what to do.

/**
 * Reason code for a frame whose content passed checksum and JSON parsing but failed schema
 * validation. A constant, so the producers (wire-assembler, wire-reassembly) and this classifier can
 * never drift apart.
 */
export const WIRE_FAULT_INVALID_PAYLOAD = "proto.frameAssemblyInvalidPayload";

/**
 * Whether resending the same content is certain to be rejected again.
 *
 * Only a schema rejection qualifies. `proto.frameAssemblyInvalidJson` deliberately does not: invalid
 * JSON can come from the assembly path itself (fragment joins, encoding boundaries), so a resend may
 * differ. Treating a transient fault as deterministic would leave a gap that could have healed.
 */
export function isDeterministicContentFault(reasonCode: string | undefined): boolean {
  return reasonCode === WIRE_FAULT_INVALID_PAYLOAD;
}

/**
 * Terminal client code when recovery from a deterministic content failure fails. Kept apart from
 * `fault.subscription.recoveryFailed`: that one means the link did not recover and reconnecting may
 * help; this one means this end cannot read what the other end sends, and reconnecting yields the
 * same result.
 */
export const SUBSCRIPTION_CONTENT_REJECTED = "fault.subscription.contentRejected";
