import { useCallback, useEffect, useRef, useState } from "react";
import type { CommandAck, CommandPayloadMap } from "@orvlet/shared/orvlet-protocol-v4";

export type TurnBriefCommand = "setTurnBriefs" | "generateTurnBrief" | "cancelTurnBrief";
export type TurnBriefDispatch = <T extends TurnBriefCommand>(type: T, payload: CommandPayloadMap[T]) => Promise<CommandAck>;

/** The pane supplies its actual task route; this hook owns only transient action feedback. */
export function useTurnBrief(dispatch: TurnBriefDispatch | undefined, identity: string) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const gate = useRef<object | null>(null);
  useEffect(() => {
    gate.current = null;
    setBusy(false);
    setError(undefined);
    return () => { gate.current = null; };
  }, [dispatch, identity]);
  const run = useCallback(async <T extends TurnBriefCommand>(type: T, payload: CommandPayloadMap[T]) => {
    if (!dispatch || gate.current) return;
    const token = {};
    gate.current = token;
    setBusy(true);
    setError(undefined);
    try {
      const ack = await dispatch(type, payload);
      if (gate.current !== token) return;
      if (ack.status !== "accepted" && ack.status !== "noop") setError(ack.message ?? "Could not update the turn brief.");
    } catch {
      if (gate.current === token) setError("Could not reach this task. Reconnect and retry explicitly.");
    } finally {
      if (gate.current === token) { gate.current = null; setBusy(false); }
    }
  }, [dispatch]);
  return { run, busy, error };
}
