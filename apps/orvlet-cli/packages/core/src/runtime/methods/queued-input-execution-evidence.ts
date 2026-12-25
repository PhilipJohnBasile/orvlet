import {
  CompactTimelineStatus,
  type MessageId,
  type MessageWithParts,
} from "../deps.js";

/**
 * Durable evidence that a queued compact started executing. The command ID is the exact admitted
 * identity (`intent.sourceCommandId`); the message ID is the assistant timeline message that
 * carries the `context_compaction` part and is therefore the promoted transcript row.
 */
export interface CompactExecutionEvidence {
  sourceCommandId: string;
  messageID: MessageId;
  status: CompactTimelineStatus;
}

/**
 * Every `context_compaction` timeline status is written only after the compact was admitted out of
 * the queue and started; the part is persisted inside the compact turn, after admission. None of
 * these statuses is an admission-only or pending marker: a queued compact that never started has no
 * timeline part at all, and phase/trigger cannot make an unrelated marker into one.
 */
const EXECUTED_COMPACT_STATUSES: ReadonlySet<string> = new Set([
  CompactTimelineStatus.Started,
  CompactTimelineStatus.Retrying,
  CompactTimelineStatus.Skipped,
  CompactTimelineStatus.Completed,
  CompactTimelineStatus.Failed,
  CompactTimelineStatus.Interrupted,
]);

/**
 * Statuses that prove the compact operation finished. A started/retrying timeline is execution
 * evidence for replay protection, but it is not terminal: the resume sweep may have to promote the
 * durable input from that start evidence without claiming the compact completed.
 */
const TERMINAL_COMPACT_STATUSES: ReadonlySet<string> = new Set([
  CompactTimelineStatus.Skipped,
  CompactTimelineStatus.Completed,
  CompactTimelineStatus.Failed,
  CompactTimelineStatus.Interrupted,
]);

export function isCompactExecutionStatus(
  status: unknown,
): status is CompactTimelineStatus {
  return typeof status === "string" && EXECUTED_COMPACT_STATUSES.has(status);
}

export function isTerminalCompactExecutionStatus(
  status: unknown,
): status is CompactTimelineStatus {
  return typeof status === "string" && TERMINAL_COMPACT_STATUSES.has(status);
}

/**
 * Indexes compact execution evidence by the exact admitted command ID. Only a
 * `context_compaction` timeline part with a status that proves execution counts: a generic
 * timeline marker, another timeline type carrying the same-looking value, an admission-only fact,
 * or an absent/unknown status must not make a queued compact look consumed.
 */
export function compactExecutionEvidenceBySourceCommandId(
  messages: readonly MessageWithParts[],
): Map<string, CompactExecutionEvidence> {
  const evidence = new Map<string, CompactExecutionEvidence>();
  for (const message of messages) {
    for (const part of message.parts) {
      if (part.type !== "timeline" || part.timelineType !== "context_compaction") continue;
      const status = part.status;
      if (!part.sourceCommandId || !isCompactExecutionStatus(status)) continue;
      evidence.set(part.sourceCommandId, {
        sourceCommandId: part.sourceCommandId,
        messageID: message.info.id,
        status,
      });
    }
  }
  return evidence;
}
