// Context-pin add/remove handlers for SessionPane (extracted from SessionPane.tsx,
// row 3494). Each handler only forwards one pin operation to the context-pin
// store; no pane state is written.
import { useCallback } from "react";
import type { ContextPin } from "@/composer-pins/contextPins.js";
import { useContextPinStore } from "@/composer-pins/contextPinStore.js";

export interface SessionPaneContextPinsInput {
  workspacePath: string;
  workspaceKey: string;
}

export function useSessionPaneContextPins({
  workspacePath,
  workspaceKey,
}: SessionPaneContextPinsInput) {
  const addContextPin = useCallback(
    (pin: ContextPin) => useContextPinStore.getState().add(workspacePath, workspaceKey, pin),
    [workspaceKey, workspacePath],
  );
  const removeContextPin = useCallback(
    (pinId: string) => useContextPinStore.getState().remove(workspacePath, workspaceKey, pinId),
    [workspaceKey, workspacePath],
  );
  return { addContextPin, removeContextPin };
}
