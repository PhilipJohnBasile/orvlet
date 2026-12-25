// Pin-diagnostics handler for SessionPane (extracted from SessionPane.tsx,
// row 3494). The callback only adds a diagnostics context pin; no pane
// state is written.
import { useCallback } from "react";
import type { ContextPin } from "@/composer-pins/contextPins.js";
import { createContextPinId } from "@/composer-pins/contextPins.js";

export interface SessionPaneHandlePinDiagnosticsInput {
  addContextPin: (pin: ContextPin) => void;
}

export function useSessionPaneHandlePinDiagnostics({
  addContextPin,
}: SessionPaneHandlePinDiagnosticsInput) {
  const handlePinDiagnostics = useCallback(
    () => addContextPin({ id: createContextPinId(), kind: "diagnostics" }),
    [addContextPin],
  );
  return { handlePinDiagnostics };
}
