import { useCallback, useEffect, useRef, useState } from "react";
import type { CommandAck } from "@orvlet/shared/orvlet-protocol-v4";

/**
 * Stop feedback (specs/stop.md, "Feedback"). The CLI projection owns the Stopping state
 * (`control.stopState === "stopping"`, recorded when the runtime accepts the Stop). The local request
 * flag only covers the time from the click until the projection reports it, so the button reacts at
 * once. It is cleared when the projection reports `stopping`, by a refused or no-op acknowledgement, a
 * thrown dispatch, `canStop` turning false, a different foreground execution or a different
 * conversation. Against a CLI that never writes `stopping` it lasts until `canStop` turns false. A
 * failed request shows one warning toast; nothing is retried.
 */
export function useV4StopRequest({
  sessionId,
  canStop,
  foregroundExecutionId,
  projectedStopping = false,
  onFailure,
}: {
  sessionId: string | null;
  canStop: boolean;
  foregroundExecutionId: string | undefined;
  /** `control.stopState === "stopping"` in the conversation's snapshot. */
  projectedStopping?: boolean;
  onFailure: (message?: string) => void;
}): { stopRequested: boolean; requestStop: (dispatch: () => Promise<CommandAck>) => void } {
  const [requestKey, setRequestKey] = useState<string | null>(null);
  const currentKey = `${sessionId ?? ""}\u0000${foregroundExecutionId ?? ""}`;
  const currentKeyRef = useRef(currentKey);
  currentKeyRef.current = currentKey;
  const onFailureRef = useRef(onFailure);
  onFailureRef.current = onFailure;
  useEffect(() => {
    // The projection took over (or the run ended): the local flag has nothing left to cover.
    setRequestKey((pending) =>
      !canStop || projectedStopping || pending !== currentKey ? null : pending,
    );
  }, [canStop, projectedStopping, currentKey]);
  const requestStop = useCallback((dispatch: () => Promise<CommandAck>) => {
    const key = currentKeyRef.current;
    setRequestKey(key);
    const clear = () => setRequestKey((pending) => (pending === key ? null : pending));
    void dispatch().then(
      (ack) => {
        if (ack.status === "accepted" || ack.status === "duplicate") return;
        clear();
        if (ack.status === "noop" || currentKeyRef.current !== key) return;
        onFailureRef.current(ack.message);
      },
      () => {
        clear();
        if (currentKeyRef.current === key) onFailureRef.current();
      },
    );
  }, []);
  return { stopRequested: canStop && requestKey !== null && requestKey === currentKey, requestStop };
}
