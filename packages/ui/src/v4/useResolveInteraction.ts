// Shared dialog command path; raw acknowledgement remains available to permission admission.
import { useCallback } from "react";
import type { CommandAck, CommandEnvelope } from "@orvlet/shared/orvlet-protocol-v4";
import { logger } from "@/logger.js";
import { createCommandEnvelope } from "@/v4/commandFactory.js";
import { pendingCommandRegistry } from "@/v4/pendingCommandRegistry.js";

export function useResolveInteraction({ sessionId, sendCommand, onCommandSettled }: {
  sessionId: string;
  sendCommand: (envelope: CommandEnvelope) => Promise<CommandAck>;
  onCommandSettled?: (commandId: string) => void;
}) {
  const resolveInteractionStatus = useCallback(
    async (
      interactionId: string,
      answer: {
        optionId?: string;
        freeText?: string;
        action?: "accept" | "decline" | "cancel";
        content?: Record<string, unknown>;
        secretReferences?: Record<string, string>;
      },
    ) => {
      const envelope = createCommandEnvelope({
        type: "resolveInteraction",
        sessionId,
        payload: { interactionId, answer },
      });
      // Retain only the registry summary for lost-ACK queries, never permission content or free text.
      pendingCommandRegistry.record(envelope);
      try {
        const ack = await sendCommand(envelope);
        pendingCommandRegistry.applyAck(envelope, ack);
        const accepted =
          ack.status === "accepted" || ack.status === "duplicate" || ack.status === "noop";
        if (!accepted) {
          logger.warn("[v4-interaction] resolveInteraction being rejected", {
            interactionId,
            status: ack.status,
            reasonCode: ack.reasonCode,
          });
        }
        return ack;
      } catch (error) {
        logger.error("[v4-interaction] resolveInteraction failed", { interactionId, error });
        return { status: "failed" as const };
      } finally {
        onCommandSettled?.(envelope.commandId);
      }
    },
    [onCommandSettled, sendCommand, sessionId],
  );

  // Other interaction consumers preserve their existing terminal-success semantics.
  const resolveInteraction = useCallback(
    async (...args: Parameters<typeof resolveInteractionStatus>) => {
      const { status } = await resolveInteractionStatus(...args);
      return status === "accepted" || status === "duplicate" || status === "noop";
    },
    [resolveInteractionStatus],
  );

  return { resolveInteractionStatus, resolveInteraction };
}
