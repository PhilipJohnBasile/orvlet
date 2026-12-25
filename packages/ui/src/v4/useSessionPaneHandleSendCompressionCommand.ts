// Send-compression-command handler for SessionPane (extracted from
// SessionPane.tsx, row 3494). The callback only parses the command text
// and forwards it to the slash-command dispatcher; no pane state is
// written.
import { useCallback } from "react";
import type { ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import { parseV4VisibleSlashCommand } from "@/v4/slashCommands.js";
import type { V4VisibleSlashCommand } from "@/v4/slashCommands.js";

export interface SessionPaneHandleSendCompressionCommandInput {
  snapshotRef: { current: ConversationSnapshot | null };
  sessionId: string | null;
  dispatchSlashCommand: (
    command: V4VisibleSlashCommand,
    targetSessionId: string,
    baseRevision: number | undefined,
    heldQueueDisposition: "clearQueueAndSend" | "keepQueueAndSend" | "resumeQueueAndSend" | undefined,
  ) => Promise<boolean | "confirmationRequired">;
}

export function useSessionPaneHandleSendCompressionCommand({
  snapshotRef,
  sessionId,
  dispatchSlashCommand,
}: SessionPaneHandleSendCompressionCommandInput) {
  // context usage Compressed entrance of the panel (command text) = "/compact", Recycled slash The analysis of the path).
  const handleSendCompressionCommand = useCallback(
    (command: string) => {
      if (!sessionId) return;
      const parsed = parseV4VisibleSlashCommand(command);
      if (!parsed) return;
      void dispatchSlashCommand(parsed, sessionId, snapshotRef.current?.revision, undefined);
    },
    [dispatchSlashCommand, sessionId],
  );
  return { handleSendCompressionCommand };
}
