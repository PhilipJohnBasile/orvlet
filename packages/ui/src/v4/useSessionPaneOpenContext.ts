// Open-context handler for SessionPane (extracted from
// SessionPane.tsx, row 3494). The callback only opens the context
// dialog; no other pane state is written.
import { useCallback, type Dispatch, type SetStateAction } from "react";

export interface SessionPaneOpenContextInput {
  setContextDialogOpen: Dispatch<SetStateAction<boolean>>;
}

export function useSessionPaneOpenContext({
  setContextDialogOpen,
}: SessionPaneOpenContextInput) {
  const openContext = useCallback(() => setContextDialogOpen(true), []);
  return { openContext };
}
