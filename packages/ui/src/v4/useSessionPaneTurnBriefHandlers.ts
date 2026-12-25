// Turn-brief and memory-undo handlers for SessionPane (extracted from SessionPane.tsx, row 3494).
// Each handler only forwards one command through dispatchCommand; no pane state is written.
import { useCallback } from "react";
import type { CommandAck, CommandType } from "@orvlet/shared/orvlet-protocol-v4";
import type { IntlInstance } from "@/i18n/IntlProvider.js";
import { toast } from "@/components/ui/toast.js";
import type { TurnBriefDispatch } from "./useTurnBrief.js";

export interface SessionPaneTurnBriefHandlersInput {
  sessionId: string | null;
  readOnly: boolean;
  intl: IntlInstance;
  dispatchCommand: (
    type: CommandType,
    payload: Record<string, unknown>,
    targetSessionId: string | null,
  ) => Promise<CommandAck>;
}

export function useSessionPaneTurnBriefHandlers({
  sessionId,
  readOnly,
  intl,
  dispatchCommand,
}: SessionPaneTurnBriefHandlersInput) {
  const handleTurnBriefCommand = useCallback<TurnBriefDispatch>(
    (type, payload) => {
      if (!sessionId || readOnly) return Promise.reject(new Error("This task is read-only."));
      return dispatchCommand(type, payload, sessionId);
    },
    [dispatchCommand, sessionId, readOnly],
  );
  // Undo of a memory change from its marker (specs/agent-memory.md); the row turns "Undone" from
  // the runtime's event, and a refusal (the memory changed since) is shown as a toast.
  const handleUndoMemoryChange = useCallback(
    (changeId: string) => {
      if (!sessionId || readOnly) return;
      void dispatchCommand("undoMemoryChange", { changeId }, sessionId)
        .then((ack) => {
          if (ack.status !== "accepted" && ack.status !== "duplicate") {
            toast(ack.message ?? intl.formatMessage({ id: "chat.memoryChange.undoFailed" }));
          }
        })
        .catch(() => toast(intl.formatMessage({ id: "chat.memoryChange.undoFailed" })));
    },
    [dispatchCommand, sessionId, readOnly, intl],
  );
  return {
    handleTurnBriefCommand,
    handleUndoMemoryChange,
  };
}
