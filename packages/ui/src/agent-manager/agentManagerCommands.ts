// Commands the Agent Manager sends for a task (specs/agent-manager.md): stop, a one-time approval
// answer and a reply. They go through the conversation lease of the task's own workspace, exactly
// like the conversation's stop button and interaction panels.
import type { OrvletPermissionOption } from "@orvlet/shared";
import type {
  CommandAck,
  CommandEnvelope,
  ConversationSnapshot,
  PendingInteraction,
  PermissionRequestPayload,
  UserInputRequestPayload,
} from "@orvlet/shared/orvlet-protocol-v4";
import { resolvePermissionShortcutOption } from "@/lib/permissionRequest.js";
import { logger } from "@/logger.js";
import { createCommandEnvelope } from "@/v4/commandFactory.js";
import { pendingCommandRegistry } from "@/v4/pendingCommandRegistry.js";
import { pendingPermissionToLegacyRequest } from "@/v4/pendingInteractionAdapter.js";

export type SendConversationCommand = (envelope: CommandEnvelope) => Promise<CommandAck>;

export type AgentManagerPendingRequest =
  | { kind: "permission"; interaction: PendingInteraction & { payload: PermissionRequestPayload } }
  | { kind: "userInput"; interaction: PendingInteraction & { payload: UserInputRequestPayload } };

/** The pending approval or question the panel can show (workspace hook reviews are not answered here). */
export function findAgentManagerPendingRequest(
  snapshot: ConversationSnapshot | null,
): AgentManagerPendingRequest | null {
  const interaction = snapshot?.pendingInteractions.find(
    (candidate) => candidate.payload.kind === "permission" || candidate.payload.kind === "userInput",
  );
  if (!interaction) return null;
  if (interaction.payload.kind === "permission") {
    return { kind: "permission", interaction: { ...interaction, payload: interaction.payload } };
  }
  if (interaction.payload.kind === "userInput") {
    return { kind: "userInput", interaction: { ...interaction, payload: interaction.payload } };
  }
  return null;
}

/**
 * The only answers offered for an approval: the first primary one-time allow and one-time deny.
 * Full access, "always" rules, custom options and options that need a confirmation never appear.
 */
export function resolveAgentManagerApprovalOptions(
  sessionId: string,
  request: Extract<AgentManagerPendingRequest, { kind: "permission" }>,
): { approve: OrvletPermissionOption | null; deny: OrvletPermissionOption | null } {
  const options = pendingPermissionToLegacyRequest(sessionId, request.interaction).options;
  return {
    approve: resolvePermissionShortcutOption(options, "approve"),
    deny: resolvePermissionShortcutOption(options, "deny"),
  };
}

/** Plan approval changes the permission mode, so it is only answered inside the task. */
export function isPlanApprovalRequest(payload: UserInputRequestPayload): boolean {
  return payload.toolName?.trim().toLowerCase() === "exitplanmode";
}

function isAccepted(ack: CommandAck): boolean {
  return ack.status === "accepted" || ack.status === "duplicate" || ack.status === "noop";
}

async function dispatch(sendCommand: SendConversationCommand, envelope: CommandEnvelope): Promise<CommandAck> {
  pendingCommandRegistry.record(envelope);
  const ack = await sendCommand(envelope);
  pendingCommandRegistry.applyAck(envelope, ack);
  return ack;
}

async function send(sendCommand: SendConversationCommand, envelope: CommandEnvelope): Promise<boolean> {
  try {
    const ack = await dispatch(sendCommand, envelope);
    if (!isAccepted(ack)) {
      logger.warn("[agent-manager] command rejected", {
        type: envelope.type,
        status: ack.status,
        reasonCode: ack.reasonCode,
      });
    }
    return isAccepted(ack);
  } catch (error) {
    logger.warn("[agent-manager] command failed", { type: envelope.type, error });
    return false;
  }
}

/**
 * The stop command for the run the snapshot shows, or null when that run cannot stop. It carries the
 * snapshot's log epoch, so a restarted agent process answers it stale instead of stopping whatever
 * it runs now (specs/dots.md, "Owner fencing of live controls").
 */
export function agentManagerStopEnvelope(
  sessionId: string,
  snapshot: ConversationSnapshot | null,
): CommandEnvelope | null {
  if (!snapshot?.control.canStop) return null;
  const foregroundExecutionId = snapshot.control.activeWorks.find(
    (work) => work.foregroundExecutionId,
  )?.foregroundExecutionId;
  return createCommandEnvelope({
    type: "stop",
    sessionId,
    payload: foregroundExecutionId ? { expectedForegroundExecutionId: foregroundExecutionId } : {},
    ...(snapshot.logEpoch ? { baseLogEpoch: snapshot.logEpoch } : {}),
  });
}

/** Preserve the acknowledgement so Stop can distinguish a no-op from an accepted request. */
export function sendAgentManagerStop(
  sendCommand: SendConversationCommand,
  envelope: CommandEnvelope,
): Promise<CommandAck> {
  return dispatch(sendCommand, envelope);
}

export function sendAgentManagerAnswer(
  sendCommand: SendConversationCommand,
  sessionId: string,
  interactionId: string,
  answer: {
    optionId?: string;
    freeText?: string;
    action?: "accept" | "decline" | "cancel";
    content?: Record<string, unknown>;
  },
): Promise<boolean> {
  return send(
    sendCommand,
    createCommandEnvelope({
      type: "resolveInteraction",
      sessionId,
      payload: { interactionId, answer },
    }),
  );
}
