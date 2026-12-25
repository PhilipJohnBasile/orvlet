// Read-only drop-target controller for SessionPane (extracted
// from SessionPane.tsx, row 3494). The memo only builds the
// inert controller used when the pane is read-only; no pane
// state is written.
import { useMemo } from "react";
import type { ConversationDropTargetController } from "@/v4/composer/conversationDropTarget.js";
import { isConversationFileDrag } from "./sessionPaneHelpers.js";

export function useSessionPaneReadOnlyDropTargetController() {
  const readOnlyDropTargetController = useMemo<ConversationDropTargetController>(
    () => ({
      active: false,
      kind: null,
      onDragLeave: () => {},
      onDragOver: (event) => {
        if (!isConversationFileDrag(event.dataTransfer)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "none";
      },
      onDrop: (event) => {
        if (!isConversationFileDrag(event.dataTransfer)) return;
        event.preventDefault();
        event.stopPropagation();
      },
    }),
    [],
  );
  return { readOnlyDropTargetController };
}
