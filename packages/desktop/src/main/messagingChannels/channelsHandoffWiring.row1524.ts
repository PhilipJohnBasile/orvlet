// Controller wiring for enrolled cross-channel handoff (specs/messaging-channel-handoff-row1524.md,
// "Wiring"): Settings command handling, state summaries and the enrollment-gated /link resolver
// over ChannelHandoffRegistry. Kept beside the controller so it stays within its line budget.
import type {
  MessagingChannelConfig,
  MessagingChannelsCommand,
  MessagingChannelsState,
} from "@orvlet/shared/messaging-channels";
import type { AgentContextLinkCodes } from "./agentContextLink.row1373.js";
import type { ChannelHandoffRegistry } from "./channelHandoff.row1524.js";

export class HandoffCommandError extends Error {}

type HandoffCommand = Extract<
  MessagingChannelsCommand,
  { type: "enrollChat" | "revokeEnrollment" | "triggerHandoff" | "acknowledgeHandoff" }
>;

export function isHandoffCommand(command: MessagingChannelsCommand): command is HandoffCommand {
  return (
    command.type === "enrollChat" ||
    command.type === "revokeEnrollment" ||
    command.type === "triggerHandoff" ||
    command.type === "acknowledgeHandoff"
  );
}

/** Enrollment/handoff summaries for Settings: no package text, tokens or message text. */
export function handoffStateSummary(
  registry: ChannelHandoffRegistry,
): NonNullable<MessagingChannelsState["handoff"]> {
  return {
    enrollments: registry.listEnrollments().map((enrollment) => ({
      id: enrollment.id,
      channelId: enrollment.channelId,
      chatId: enrollment.chatId,
      role: enrollment.role,
      taskId: enrollment.conversation.taskId,
      workspace: enrollment.conversation.workspace,
      contextPermission: enrollment.contextPermission,
      enrolledAt: enrollment.enrolledAt,
      revokedAt: enrollment.revokedAt,
    })),
    handoffs: registry.listHandoffs().map((handoff) => ({
      id: handoff.id,
      taskId: handoff.conversation.taskId,
      destinationEnrollmentId: handoff.destinationEnrollmentId,
      status: handoff.status,
      createdAt: handoff.createdAt,
      deliveredAt: handoff.deliveredAt,
      acknowledgedAt: handoff.acknowledgedAt,
    })),
    outcomes: registry.listOutcomes().map(({ at, kind, detail }) => ({ at, kind, detail })),
    refusals: registry.listRefusals().map(({ at, action, reason }) => ({ at, action, reason })),
  };
}

export interface HandoffCommandDeps {
  registry: ChannelHandoffRegistry | undefined;
  channel(channelId: string): MessagingChannelConfig;
  sendToChat(channelId: string, chatId: string, text: string): Promise<void>;
  log(channelId: string, message: string): void;
}

function requireRegistry(deps: HandoffCommandDeps): ChannelHandoffRegistry {
  if (!deps.registry) throw new HandoffCommandError("Channel handoff is not configured.");
  return deps.registry;
}

const asCommandError = (error: unknown, fallback: string): HandoffCommandError =>
  new HandoffCommandError(error instanceof Error ? error.message : fallback);

/** Runs one enrollment/handoff Settings command; returns the user-facing message, if any. */
export async function runHandoffCommand(
  deps: HandoffCommandDeps,
  command: HandoffCommand,
): Promise<string | undefined> {
  const registry = requireRegistry(deps);
  try {
    switch (command.type) {
      case "enrollChat": {
        const channel = deps.channel(command.channelId);
        await registry.enroll({
          channelId: channel.id,
          chatId: command.chatId,
          role: command.role,
          conversation: { taskId: command.taskId, workspace: command.workspace },
          contextPermission: command.contextPermission,
          allowlisted: channel.allowedSenders.some((sender) => sender.id === command.senderId),
        });
        deps.log(channel.id, "chat enrolled in a verified conversation");
        return undefined;
      }
      case "revokeEnrollment":
        await registry.revokeEnrollment(command.enrollmentId);
        return undefined;
      case "triggerHandoff":
        await registry.triggerHandoff({
          conversation: { taskId: command.taskId, workspace: command.workspace },
          destinationEnrollmentId: command.destinationEnrollmentId,
          reviewedPackage: command.reviewedPackage,
          deliver: async (destination, envelope) => {
            await deps.sendToChat(
              destination.channelId,
              destination.chatId,
              `Orvlet handoff ${envelope.handoffId}: the reviewed context package follows. Acknowledge it in Orvlet with this one-time code: ${envelope.ackToken}\n\n${envelope.packageText}`,
            );
          },
        });
        return "Handoff sent. It completes only when the destination acknowledges it.";
      case "acknowledgeHandoff":
        await registry.acknowledge({
          handoffId: command.handoffId,
          enrollmentId: command.enrollmentId,
          ackToken: command.ackToken,
        });
        return "Handoff acknowledged.";
    }
  } catch (error) {
    if (error instanceof HandoffCommandError) throw error;
    throw asCommandError(error, "That channel handoff command could not be completed.");
  }
}

/** Router deps for the controller: the gated resolver when a registry is configured, else nothing. */
export function handoffRouterDeps(
  deps: Omit<HandoffLinkResolverDeps, "registry"> & { registry: ChannelHandoffRegistry | undefined },
) {
  return deps.registry
    ? {
        resolveContextLink: createHandoffLinkResolver({ ...deps, registry: deps.registry }),
        recordRetainedContext: createRetainedContextRecorder({ registry: deps.registry, onChanged: deps.onChanged }),
      }
    : {};
}

/**
 * The router's retained-context capture: only chats with an active enrollment reach the registry
 * (ordinary traffic from unenrolled chats records no refusal), marked reviewed because the router
 * calls this only after a window accepted the text into the verified conversation's task.
 */
export function createRetainedContextRecorder(deps: { registry: ChannelHandoffRegistry; onChanged(): void }) {
  return async ({ channelId, chatId, text }: { channelId: string; chatId: string; text: string }): Promise<void> => {
    const enrolled = deps.registry
      .listEnrollments()
      .some((enrollment) => enrollment.channelId === channelId && enrollment.chatId === chatId && enrollment.revokedAt === null);
    if (!enrolled) return;
    const result = await deps.registry.recordRetainedContext({ channelId, chatId, text, reviewed: true });
    if (result.retained) deps.onChanged();
  };
}

export interface HandoffLinkResolverDeps {
  registry: ChannelHandoffRegistry;
  linkCodes: AgentContextLinkCodes;
  channel(channelId: string): MessagingChannelConfig | null;
  onChanged(): void;
}

/**
 * The router's /link resolver once enrollment exists: with no active enrollment the row-1373
 * behavior is unchanged; the first enrollment turns the verified-conversation gate on, so an
 * unenrolled chat is refused (and recorded) without its code being consumed.
 */
export function createHandoffLinkResolver(deps: HandoffLinkResolverDeps) {
  return async ({
    channelId,
    chatId,
    senderId,
    code,
  }: {
    channelId: string;
    chatId: string;
    senderId: string;
    code: string;
  }) => {
    if (!deps.registry.listEnrollments().some((enrollment) => enrollment.revokedAt === null)) {
      return deps.linkCodes.consume(code);
    }
    try {
      const joined = await deps.registry.joinViaLinkCode({
        channelId,
        chatId,
        allowlisted:
          deps.channel(channelId)?.allowedSenders.some((sender) => sender.id === senderId) ?? false,
        code,
        linkCodes: deps.linkCodes,
      });
      deps.onChanged();
      return joined.conversation;
    } catch {
      deps.onChanged();
      return null;
    }
  };
}
