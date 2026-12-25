// Drop-target controller change handler for SessionPane (extracted from
// SessionPane.tsx, row 3494). The handler only mirrors one controller into
// pane state and forwards it to the host prop.
import { useCallback } from "react";
import type { ConversationDropTargetController } from "@/v4/composer/conversationDropTarget.js";

export interface SessionPaneDropTargetControllerInput {
  setDropTargetController: (controller: ConversationDropTargetController | null) => void;
  onDropTargetControllerChange?: (controller: ConversationDropTargetController | null) => void;
}

export function useSessionPaneDropTargetController({
  setDropTargetController,
  onDropTargetControllerChange,
}: SessionPaneDropTargetControllerInput) {
  const handleDropTargetControllerChange = useCallback(
    (controller: ConversationDropTargetController | null) => {
      setDropTargetController(controller);
      onDropTargetControllerChange?.(controller);
    },
    [onDropTargetControllerChange],
  );
  return { handleDropTargetControllerChange };
}
