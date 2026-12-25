// Pin-test-log handler for SessionPane (extracted from SessionPane.tsx,
// row 3494). The memo only pins the latest test run as a context pin;
// no pane state is written.
import { useMemo } from "react";
import type { ContextPin } from "@/composer-pins/contextPins.js";
import { createContextPinId } from "@/composer-pins/contextPins.js";

export interface SessionPaneHandlePinTestLogInput {
  latestTestRun: { command: string; output: string } | null;
  addContextPin: (pin: ContextPin) => void;
}

export function useSessionPaneHandlePinTestLog({
  latestTestRun,
  addContextPin,
}: SessionPaneHandlePinTestLogInput) {
  const handlePinTestLog = useMemo(
    () =>
      latestTestRun
        ? () =>
            addContextPin({
              id: createContextPinId(),
              kind: "testLog",
              command: latestTestRun.command,
              output: latestTestRun.output,
            })
        : undefined,
    [addContextPin, latestTestRun],
  );
  return { handlePinTestLog };
}
