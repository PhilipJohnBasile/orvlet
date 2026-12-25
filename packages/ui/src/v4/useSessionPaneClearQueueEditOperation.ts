// Queue-edit-operation clear for SessionPane (extracted from
// SessionPane.tsx, row 3494). The callback only resets the ref and the
// state; no other pane state is written.
import { useCallback } from "react";

export interface SessionPaneClearQueueEditOperationInput {
  queueEditOperationRef: { current: unknown };
  setQueueEditOperation: (value: null) => void;
}

export function useSessionPaneClearQueueEditOperation({
  queueEditOperationRef,
  setQueueEditOperation,
}: SessionPaneClearQueueEditOperationInput) {
  const clearQueueEditOperation = useCallback(() => {
    queueEditOperationRef.current = null;
    setQueueEditOperation(null);
  }, []);
  return { clearQueueEditOperation };
}
