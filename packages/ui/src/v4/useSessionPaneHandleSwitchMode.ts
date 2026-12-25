// Switch-mode handler for SessionPane (extracted from SessionPane.tsx,
// row 3494). The callback only updates the draft mode and, for active
// task loops, dispatches the runtime mode switch; no pane state is
// written.
import { useCallback } from "react";
import type { CommandAck, CommandType } from "@orvlet/shared/orvlet-protocol-v4";
import { loopRuntimeModeForSwitch } from "@/task-loops/taskLoopModel.js";
import { logger } from "@/logger.js";

export interface SessionPaneHandleSwitchModeInput {
  taskLoopActive: boolean;
  draftConfigRef: { current: { mode?: string; planEnabled?: boolean } };
  handleDraftSwitchMode: (mode: string) => void;
  dispatchConfigCas: (
    type: CommandType,
    payload: Record<string, unknown>,
    options?: { initialBaseRevision?: number; targetSessionId?: string },
  ) => Promise<CommandAck | null>;
  sessionId: string | null;
}

export function useSessionPaneHandleSwitchMode({
  taskLoopActive,
  draftConfigRef,
  handleDraftSwitchMode,
  dispatchConfigCas,
  sessionId,
}: SessionPaneHandleSwitchModeInput) {
  const handleSwitchMode = useCallback(
    (mode: string) => {
      const runtimeMode = taskLoopActive
        ? loopRuntimeModeForSwitch(draftConfigRef.current, mode)
        : null;
      handleDraftSwitchMode(mode);
      if (!runtimeMode || !sessionId) return;
      void dispatchConfigCas(
        "switchCollaborationMode",
        { mode: runtimeMode },
        { targetSessionId: sessionId },
      ).catch((error) =>
        logger.lifecycle.warn(`[v4-pane] loop mode switch failed: ${String(error)}`),
      );
    },
    [dispatchConfigCas, draftConfigRef, handleDraftSwitchMode, sessionId, taskLoopActive],
  );
  return { handleSwitchMode };
}
