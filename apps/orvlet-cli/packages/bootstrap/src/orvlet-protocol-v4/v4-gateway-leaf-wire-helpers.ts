import type { ConversationRowTargetAction } from "./product-projection-leaf-types.js";
import type { TopicFrameReservation } from "./topic-frame-reservation.js";
import {
  type FileSystemErrorCode,
  type TurnId,
  isFileSystemPortError,
} from "@orvlet/contracts";
import {
  type CommandEnvelope,
  ORVLET_ATTACHMENT_FAULT_CODES,
  OrvletAttachmentFaultError,
  type RoutedTopicFrame,
  type RoutedTopicWireFrame,
  encodeTopicWireFrames,
  measureTopicNotificationEnvelopeBytes,
  readOrvletAttachmentFaultCode,
} from "@orvlet/shared/orvlet-protocol-v4";

// V4 conversation The network ( host The corner layer CLI on the side).
// The responsibility: per-session ConversationTopicPublisher Registered + flushWindowMs time change
// + v4/command → CommandInbox → The host executor The receipt.
//
// The discipline:
// - This is not a network IO: Physical transition host.emitWireFrame to the host ( stdio notification / The test collector.
// - Command side effects are not performed in this type: inbox The judgment was passed host.executeCommand The host operations
//   Unimplemented commands are returned as structured errors.
// - flush time is the only source of time; the publisher keeps its own pure advancement (boundary unchanged).

export function toRuntimeTurnId(turnId: string | null): TurnId | null {
  // conversation projection into a row: the indicated string saves product turnId;
  // Leave the gateway to runtime for document summaries; when the capability is restored, the contracts' branded types must be recovered.
  return turnId as TurnId | null;
}

export function rowTargetActionForCommand(
  type: CommandEnvelope["type"],
): ConversationRowTargetAction | null {
  switch (type) {
    case "forkAssistant":
    case "editUserQuery":
    case "retryTurn":
    case "applyFileRewind":
    case "setAssistantFeedback":
    case "editAssistantMessage":
    case "retryDeniedToolCall":
      return type;
    default:
      return null;
  }
}

export function encodeReservedTopicFrame(
  reservation: TopicFrameReservation<RoutedTopicFrame>,
): RoutedTopicWireFrame[] {
  return encodeTopicWireFrames(reservation.frame, {
    deliveryKind: reservation.deliveryKind,
    topic: reservation.frame.topic,
    subscriptionId: reservation.frame.subscriptionId,
    logicalFrameId: reservation.logicalFrameId,
    logicalFrameOrdinal: reservation.logicalFrameOrdinal,
    measurePhysicalFrameBytes: (wire) => measureTopicNotificationEnvelopeBytes(wire).maxBytes,
  }) as RoutedTopicWireFrame[];
}

export function subscriptionRouteKey(topic: string, subscriptionId: string, connectionId: string): string {
  return `${topic}\0${subscriptionId}\0${connectionId}`;
}

export function defaultLogEpoch(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function artifactRefBelongsToSession(ref: string, sessionId: string): boolean {
  return ref.startsWith(`orvlet-artifact://${encodeURIComponent(sessionId)}/`);
}

/** The attachment collects error codes in the file system layer "Certify not existing". */
export const MISSING_ATTACHMENT_FS_CODES = new Set<FileSystemErrorCode>([
  "not_found",
  "is_directory",
  "not_file",
]);

/**
 * The host / FileSystemPort error is attached to an attachment with a stable code fault.
 * When the host has a structured fault, use it; otherwise, use FileSystemPortError.code to decide;
 * Incompatible cases keep the original error, letting the upper layer treat it as "unknown" instead of guessing the classification.
 */
export function toShareStatFault(error: unknown): unknown {
  if (readOrvletAttachmentFaultCode(error)) return error;
  if (isFileSystemPortError(error) && MISSING_ATTACHMENT_FS_CODES.has(error.code)) {
    return new OrvletAttachmentFaultError(ORVLET_ATTACHMENT_FAULT_CODES.shareStatNotFound, {
      cause: error,
    });
  }
  return error;
}
