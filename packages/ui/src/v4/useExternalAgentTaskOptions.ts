import { useCallback, useEffect, useRef, useState } from "react";
import type { CommandAck, CommandType } from "@orvlet/shared/orvlet-protocol-v4";
import { externalAgentSessionOptionsSchema, type ExternalAgentSessionOptionsView } from "@orvlet/shared/external-agents";
export type ExternalAgentOptionsDispatch = (type: CommandType, payload: Record<string, unknown>, taskId: string | null) => Promise<CommandAck>;
/** Explicit task commands through the pane's existing task service; no discovery on mount. */
export function useExternalAgentTaskOptions(target: { workspaceKey: string; sessionId: string | null; agentId?: string; dispatch: ExternalAgentOptionsDispatch }) {
  const key = JSON.stringify([target.workspaceKey, target.sessionId, target.agentId]);
  const owner = useRef(key); owner.current = key;
  const generation = useRef(0);
  const [view, setView] = useState<{ key: string; options: ExternalAgentSessionOptionsView }>();
  const [pending, setPending] = useState<string>();
  const [error, setError] = useState<{ key: string; message: string }>();
  useEffect(() => {
    setPending(undefined);
    setView(undefined);
    setError(undefined);
    return () => { generation.current++; };
  }, [key]);
  const request = useCallback(async (option?: { id: string; value: string }) => {
    if (!target.sessionId || !target.agentId) return;
    const version = ++generation.current; setPending(key); setError(undefined);
    try {
      const ack = await target.dispatch(option ? "setExternalAgentOption" : "discoverExternalAgentOptions", { agentId: target.agentId, ...(option ? { optionId: option.id, value: option.value } : {}) }, target.sessionId);
      if (owner.current !== key || version !== generation.current) return;
      if ((ack.status !== "accepted" && ack.status !== "duplicate") || ack.result?.type !== "externalAgentOptions" || ack.result.agentId !== target.agentId) throw new Error(ack.message ?? "Task options could not be updated.");
      setView({ key, options: externalAgentSessionOptionsSchema.parse(ack.result.options) });
    } catch (cause) {
      if (owner.current === key && version === generation.current) setError({ key, message: cause instanceof Error ? cause.message : "Task options could not be updated." });
    } finally { if (owner.current === key && version === generation.current) setPending(undefined); }
  }, [key, target.agentId, target.dispatch, target.sessionId]);
  return { options: view?.key === key ? view.options : undefined, error: error?.key === key ? error.message : undefined, busy: pending === key, refresh: () => request(), select: (id: string, value: string) => request({ id, value }) };
}
