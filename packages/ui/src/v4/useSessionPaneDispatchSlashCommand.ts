// Slash-command dispatch for SessionPane (extracted from SessionPane.tsx,
// row 3494). The callback only maps a visible slash command to a pane
// command and reports its acknowledgement; no pane state is written.
import { useCallback } from "react";
import type { CommandAck, CommandType, ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import type { IntlInstance } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { toast } from "@/components/ui/toast.js";
import type { ComposerSubmissionConfig } from "@/v4/composer/composerSubmissionConfig.js";
import type { V4VisibleSlashCommand } from "@/v4/slashCommands.js";

export interface SessionPaneDispatchSlashCommandInput {
  snapshotRef: { current: ConversationSnapshot | null };
  dispatchCommand: (
    type: CommandType,
    payload: Record<string, unknown>,
    targetSessionId: string,
    baseRevision?: number,
  ) => Promise<CommandAck>;
  intl: IntlInstance;
  settleCurrentQueueInputs: (targetSessionId: string) => void;
}

export function useSessionPaneDispatchSlashCommand({
  snapshotRef,
  dispatchCommand,
  intl,
  settleCurrentQueueInputs,
}: SessionPaneDispatchSlashCommandInput) {
  const dispatchSlashCommand = useCallback(
    async (
      command: V4VisibleSlashCommand,
      targetSessionId: string,
      baseRevision: number | undefined,
      heldQueueDisposition: "clearQueueAndSend" | "keepQueueAndSend" | "resumeQueueAndSend" | undefined,
      expectedHeldQueueItemIds?: readonly string[],
      submission?: ComposerSubmissionConfig,
      onAccepted?: (messageId: string) => void,
    ): Promise<boolean | "confirmationRequired"> => {
      let type: CommandType | null = null;
      let payload: Record<string, unknown> = {};
      // compact can be ordered input command, Not to go CAS; resumeGoal Still is CAS.
      let withBaseRevision = false;
      const currentRoutingMode = snapshotRef.current?.inputRouting.mode;
      const compactExpectedToQueue =
        (command.kind === "compact" || command.kind === "clear") &&
        currentRoutingMode !== undefined &&
        currentRoutingMode !== "startNow";
      switch (command.kind) {
        case "compact":
          type = "compact";
          break;
        case "clear":
          type = "compact";
          payload = { mode: "clear" };
          break;
        case "sendGoalCommand":
          type = "sendGoalCommand";
          // The artificial combination has been /goal Re-read after preparation Composer, Cover the file that has been frozen when clicking.
          // and sendText Take the same time Submission; The subsequent menu changes only affect the next shipping.
          if (!submission) return false;
          payload = {
            text: command.objective,
            displayText: command.displayText,
            ...submission,
            ...(heldQueueDisposition ? { heldQueueDisposition } : {}),
            ...(expectedHeldQueueItemIds ? { expectedHeldQueueItemIds } : {}),
          };
          break;
        case "resumeGoal":
          type = "resumeGoal";
          withBaseRevision = true;
          break;
        case "emptyGoal":
          logger.warn("[v4-pane] /goal requires a goal description");
          return true;
        case "unsupportedGoal":
          logger.warn(`[v4-pane] Unsupported /goal action ${command.action}`);
          return true;
        default:
          return false;
      }
      if (withBaseRevision && baseRevision === undefined) {
        logger.warn(`[v4-pane] Missing base revision for the ${command.kind} command`);
        return true;
      }
      const ack = await dispatchCommand(
        type,
        payload,
        targetSessionId,
        withBaseRevision ? baseRevision : undefined,
      );
      if (ack.status === "accepted") onAccepted?.(ack.commandId);
      if (ack.reasonCode === "guard.heldQueueConfirmationStale") {
        return "confirmationRequired";
      }
      if (ack.status !== "accepted" && ack.status !== "noop") {
        logger.warn(
          `[v4-pane] No confirmation for the ${command.kind} command: ${ack.status} ${ack.reasonCode ?? ""}`,
        );
        if (command.kind === "compact" && ack.reasonCode === "compactOperationLock") {
          toast(intl.formatMessage({ id: "chat.compact.duplicateBlocked" }));
        } else if (command.kind === "compact" && ack.reasonCode === "activeTurn") {
          // Compatibility is not upgraded CLI: The old end will return activeTurn, No order is open again.
          toast(intl.formatMessage({ id: "chat.compact.runningBlocked" }));
        }
      } else if (command.kind === "compact" && compactExpectedToQueue) {
        toast(intl.formatMessage({ id: "chat.compact.queued" }));
      } else if (heldQueueDisposition === "clearQueueAndSend") {
        settleCurrentQueueInputs(targetSessionId);
      }
      return true;
    },
    [dispatchCommand, intl, settleCurrentQueueInputs],
  );
  return { dispatchSlashCommand };
}
