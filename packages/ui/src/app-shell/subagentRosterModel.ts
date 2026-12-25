// Actions of the subagent roster (specs/agent-teams.md, "Subagent roster actions"). Pure: it only
// reads the conversation projection's background works and a command ack. The runtime owns the
// subagents; the pane sends `messageSubagent` (steer or revive) and `cancelBackgroundWork` (stop).
import {
  SUBAGENT_MESSAGE_MAX_CHARS,
  SUBAGENT_MESSAGE_REJECTED_FAULT_PREFIX,
  type BackgroundWorkSummary,
  type CommandAck,
} from "@orvlet/shared/orvlet-protocol-v4";

export type SubagentRosterStatus = "running" | "waiting" | "blocked" | "success" | "failed" | "cancelled" | "lost";

export interface SubagentRosterActions {
  /** "steer" for a live subagent, "revive" for one that ended. */
  message: "steer" | "revive";
  /** The work id `cancelBackgroundWork` stops, only for a running, cancellable subagent. */
  stopWorkId?: string;
}

const LIVE_STATUSES = new Set<SubagentRosterStatus>(["running", "waiting", "blocked"]);

/**
 * Child session id → the running work that controls it. A child with two running works is left
 * out: the pane never guesses which one to stop.
 */
export function subagentStopTargets(works: readonly BackgroundWorkSummary[] | undefined): Map<string, string> {
  const byChild = new Map<string, string | null>();
  for (const work of works ?? []) {
    if (work.kind !== "subagent" || work.status !== "running" || !work.childSessionId) continue;
    if (work.cancellable === false) {
      byChild.set(work.childSessionId, null);
      continue;
    }
    byChild.set(work.childSessionId, byChild.has(work.childSessionId) ? null : work.workId);
  }
  const targets = new Map<string, string>();
  for (const [child, workId] of byChild) if (workId) targets.set(child, workId);
  return targets;
}

export function subagentRosterActions(
  item: { childSessionId: string; status: SubagentRosterStatus },
  stopTargets: ReadonlyMap<string, string>,
): SubagentRosterActions {
  const live = LIVE_STATUSES.has(item.status);
  const stopWorkId = live ? stopTargets.get(item.childSessionId) : undefined;
  return { message: live ? "steer" : "revive", ...(stopWorkId ? { stopWorkId } : {}) };
}

export type SubagentMessageValidation = { ok: true; text: string } | { ok: false; reason: "empty" | "tooLong" };

export function validateSubagentMessage(draft: string): SubagentMessageValidation {
  const text = draft.trim();
  if (!text) return { ok: false, reason: "empty" };
  if (text.length > SUBAGENT_MESSAGE_MAX_CHARS) return { ok: false, reason: "tooLong" };
  return { ok: true, text };
}

export type SubagentMessageOutcome =
  | { kind: "delivered"; delivery: "steered" | "queued" | "resumed_background" }
  | { kind: "rejected"; reason: string; message?: string };

/** Reads the ack of `messageSubagent`; a rejection keeps the runtime's own reason. */
export function readSubagentMessageAck(ack: CommandAck): SubagentMessageOutcome {
  if (ack.status === "accepted" || ack.status === "duplicate") {
    const result = ack.result;
    if (result?.type === "messageSubagent") return { kind: "delivered", delivery: result.delivery };
    return { kind: "rejected", reason: "unknown", message: ack.message };
  }
  const code = ack.reasonCode ?? ack.status;
  const reason = code.startsWith(SUBAGENT_MESSAGE_REJECTED_FAULT_PREFIX)
    ? code.slice(SUBAGENT_MESSAGE_REJECTED_FAULT_PREFIX.length)
    : code;
  return { kind: "rejected", reason, ...(ack.message ? { message: ack.message } : {}) };
}
