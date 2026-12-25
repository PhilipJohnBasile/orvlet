// Config-command barrier for SessionPane (extracted from
// SessionPane.tsx, row 3494). The memo only creates the barrier;
// no pane state is written.
import { useMemo } from "react";
import { createConfigCommandBarrier } from "@/v4/configCommandBarrier.js";

export function useSessionPaneConfigCommandBarrier(): {
  configCommandBarrier: ReturnType<typeof createConfigCommandBarrier>;
} {
  const configCommandBarrier = useMemo(() => createConfigCommandBarrier(), []);
  return { configCommandBarrier };
}
