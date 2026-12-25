// Owner-fenced commands of Settings > Bot > Activity > Manage live work (specs/dots.md, "Owner
// fencing of live controls" and "Dead owner"). Pure: no React, no transport.
import type {
  CommandAck,
  CommandEnvelope,
  ConversationSnapshot,
} from "@orvlet/shared/orvlet-protocol-v4";
import type { AgentManagerStatus } from "@/agent-manager/agentManagerModel.js";
import { createCommandEnvelope } from "@/v4/commandFactory.js";

export function accepted(ack: CommandAck): boolean {
  return ack.status === "accepted" || ack.status === "noop" || ack.status === "duplicate";
}

const STATUS_LABEL: Record<AgentManagerStatus, string> = {
  approval: "Needs approval",
  question: "Needs an answer",
  running: "In progress",
  failed: "Failed",
  stopped: "Stopped",
  done: "Finished",
};

export function describeStatus(status: AgentManagerStatus): string {
  return STATUS_LABEL[status];
}

export const STALE_LIVE_CONTROL_MESSAGE =
  "This control was for an earlier run of the task. Live activity was refreshed.";

/** Controls are shown only for a live projection that has a snapshot (never for stale data). */
export function liveWorkControlsAvailable(projection: {
  status: string;
  snapshot: ConversationSnapshot | null | undefined;
}): projection is { status: "live"; snapshot: ConversationSnapshot } {
  return projection.status === "live" && Boolean(projection.snapshot);
}

/** The ack says the control was built from another run of the task (its owner went away). */
export function isStaleOwnerAck(ack: CommandAck): boolean {
  return ack.status === "stale" && ack.reasonCode === "proto.staleLogEpoch";
}

/** A live-work command bound to the run the snapshot shows. */
export function liveWorkCommand(
  input:
    | { type: "cancelBackgroundWork"; payload: { workId: string } }
    | { type: "messageSubagent"; payload: { childSessionId: string; message: string } },
  sessionId: string,
  snapshot: ConversationSnapshot,
): CommandEnvelope {
  return createCommandEnvelope({
    type: input.type,
    payload: input.payload,
    sessionId,
    ...(snapshot.logEpoch ? { baseLogEpoch: snapshot.logEpoch } : {}),
  } as Parameters<typeof createCommandEnvelope>[0]);
}
