// Egress for a change of AI (specs/multi-ai-chat.md, row 3230). Before a conversation goes to a different
// provider the user sees who receives it, and every transfer becomes a connection-log record. The gate
// applies Work offline and the restricted profile to switching and delegation.
import type { AiAttribution } from "./ai-participants.js";
import type { NetworkAuditEntry } from "./offline-mode.js";

export interface AiEgressPolicy {
  workOffline: boolean;
  restrictedProfile: boolean;
}

export interface AiEgressNotice {
  /** What the user sees before the transfer: the receiving provider and where it runs. */
  title: string;
  location: AiAttribution["location"];
  providerId?: string;
  message: string;
}

export type AiEgressDecision =
  | { allowed: true; notice: AiEgressNotice | undefined }
  | { allowed: false; reason: string };

export function evaluateAiEgress(
  from: AiAttribution,
  to: AiAttribution,
  policy: AiEgressPolicy,
): AiEgressDecision {
  const sameProvider = from.id === to.id;
  const leavesMac = to.location !== "local";
  if (leavesMac && policy.workOffline)
    return { allowed: false, reason: `Work offline is on, so the conversation cannot be sent to ${to.title}. Use a local model instead.` };
  if (leavesMac && policy.restrictedProfile)
    return { allowed: false, reason: `The restricted profile does not allow sending the conversation to ${to.title}.` };
  if (sameProvider) return { allowed: true, notice: undefined };
  const where =
    to.location === "local"
      ? "stays on this Mac"
      : to.location === "agent"
        ? "goes to an external agent that chooses its own model and endpoint"
        : to.location === "cloud"
          ? "goes to a cloud provider"
          : "goes to a provider whose location is unknown";
  return {
    allowed: true,
    notice: {
      title: to.title,
      location: to.location,
      ...(to.providerId ? { providerId: to.providerId } : {}),
      message: `This conversation ${where}: ${to.title}${to.providerId ? ` (${to.providerId})` : ""}. Private composer messages and secrets are not included.`,
    },
  };
}

export interface AiEgressLogRecord {
  kind: "ai-handoff-egress";
  at: number;
  fromAiId: string;
  toAiId: string;
  toTitle: string;
  location: AiAttribution["location"];
  providerId?: string;
  /** Counts only; the transferred text is never written to the log. */
  includedMessages: number;
  excludedPrivateMessages: number;
  redactedSecrets: number;
}

export function aiEgressLogRecord(
  from: AiAttribution,
  to: AiAttribution,
  counts: { includedMessages: number; excludedPrivateMessages: number; redactedSecrets: number },
  at: number,
): AiEgressLogRecord {
  return {
    kind: "ai-handoff-egress",
    at,
    fromAiId: from.id,
    toAiId: to.id,
    toTitle: to.title,
    location: to.location,
    ...(to.providerId ? { providerId: to.providerId } : {}),
    ...counts,
  };
}

/** The connection-log entry (`network-audit.jsonl`) for one transfer: host is the receiver's title, counts only. */
export function aiEgressAuditEntry(
  record: AiEgressLogRecord,
  decision: NetworkAuditEntry["decision"],
  pid: number,
  processLabel = "agent",
): NetworkAuditEntry {
  return {
    time: record.at,
    process: processLabel,
    pid,
    host: record.toTitle.slice(0, 300),
    decision,
    handoff: {
      fromAiId: record.fromAiId.slice(0, 64),
      toAiId: record.toAiId.slice(0, 64),
      location: record.location,
      ...(record.providerId ? { providerId: record.providerId.slice(0, 160) } : {}),
      includedMessages: record.includedMessages,
      excludedPrivateMessages: record.excludedPrivateMessages,
      redactedSecrets: record.redactedSecrets,
    },
  };
}
