// Resend-pending-command handler for SessionPane (extracted from
// SessionPane.tsx, row 3494). The callback only replays the chosen
// recoverable command after the design-scope check; no pane state is
// written.
import { useCallback } from "react";
import type {
  CommandAck,
  CommandType,
} from "@orvlet/shared/orvlet-protocol-v4";
import type { SessionCreateSource } from "@orvlet/shared";
import type { GroupedDraftTaskState } from "@/store/orvletSessionStoreTypes.js";
import {
  assertDesignImplementationDispatchScope,
} from "@orvlet/shared/design-canvas";
import {
  pendingCommandRegistry,
  type PendingCommandEntry,
} from "@/v4/pendingCommandRegistry.js";
import { logger } from "@/logger.js";
import { toast } from "@/components/ui/toast.js";

export interface SessionPaneHandleResendPendingCommandInput {
  recoverableCommand: PendingCommandEntry | null;
  workspacePath: string;
  workspaceIdentity: string | null | undefined;
  remoteSessionId: string | null | undefined;
  workspaceKey: string;
  dispatchCommand: (
    type: CommandType,
    payload: Record<string, unknown>,
    targetSessionId: string | null,
    baseRevision?: number,
    baseLogEpoch?: string,
  ) => Promise<CommandAck>;
  handleDraftSessionCreated: (
    createdSessionId: string,
    groupedDraftTask: GroupedDraftTaskState | null | undefined,
    createSource?: SessionCreateSource,
    messageId?: string,
  ) => void;
}

export function useSessionPaneHandleResendPendingCommand({
  recoverableCommand,
  workspacePath,
  workspaceIdentity,
  remoteSessionId,
  workspaceKey,
  dispatchCommand,
  handleDraftSessionCreated,
}: SessionPaneHandleResendPendingCommandInput) {
  const handleResendPendingCommand = useCallback(() => {
    if (!recoverableCommand) return;
    try {
      assertDesignImplementationDispatchScope(
        recoverableCommand.replay.type,
        recoverableCommand.replay.kind === "input" ? recoverableCommand.replay.payload : null,
        recoverableCommand.sessionId
          ? {
              taskId: recoverableCommand.sessionId,
              workspacePath,
              ...(workspaceIdentity ? { workspaceIdentity } : {}),
              ...(remoteSessionId ? { remoteSessionId } : {}),
            }
          : null,
      );
    } catch (error) {
      toast(error instanceof Error ? error.message : "Could not resend the chosen design.", {
        variant: "warning",
      });
      return;
    }
    const replay = pendingCommandRegistry.consumeReplay({
      sessionId: recoverableCommand.sessionId,
      commandId: recoverableCommand.commandId,
    });
    if (!replay) return;
    void dispatchCommand(replay.type, replay.payload, replay.sessionId, replay.baseRevision)
      .then((ack) => {
        if (
          replay.type === "createSession" &&
          (ack.status === "accepted" || ack.status === "duplicate") &&
          ack.result?.type === "createSession"
        ) {
          const originWorkspace = replay.clientContext?.workspace;
          const originWorkspaceKey =
            originWorkspace?.workspaceIdentity?.trim() || originWorkspace?.workspacePath;
          if (originWorkspaceKey && originWorkspaceKey !== workspaceKey) {
            // Defence stale UI/The old package directly triggered workspace replay; The normal entrance is already hook and filtered.
            logger.error(
              "[v4-pending-command] Refusing to cross workspace submitted createSession Recovery of results",
              {
                originWorkspaceKey,
                workspaceKey,
              },
            );
            return;
          }
          handleDraftSessionCreated(
            ack.result.sessionId,
            replay.clientContext?.groupedDraftTask,
            replay.clientContext?.sessionCreateSource,
            replay.payload.firstInput ? ack.commandId : undefined,
          );
        }
      })
      .catch((error) => {
        // New command It was first written registry; This time transport Failure can still continue to account at the next connection.
        logger.warn("[v4-pending-command] Users confirmed failure", error);
      });
  }, [
    dispatchCommand,
    handleDraftSessionCreated,
    recoverableCommand,
    remoteSessionId,
    workspaceIdentity,
    workspaceKey,
    workspacePath,
  ]);
  return { handleResendPendingCommand };
}
