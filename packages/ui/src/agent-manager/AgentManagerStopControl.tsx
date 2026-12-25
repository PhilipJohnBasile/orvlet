import { useEffect, useState, type MutableRefObject } from "react";
import type { ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import { Button } from "@/components/ui/button.js";
import { Spinner } from "@/components/ui/spinner.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { useV4StopRequest } from "@/v4/useV4StopRequest.js";
import {
  agentManagerStopEnvelope,
  sendAgentManagerStop,
  type SendConversationCommand,
} from "./agentManagerCommands.js";

export function AgentManagerStopControl({
  snapshot,
  shortcut,
  stopRef,
  sendCommand,
}: {
  snapshot: ConversationSnapshot;
  shortcut: string;
  stopRef: MutableRefObject<(() => void) | null>;
  sendCommand: SendConversationCommand;
}) {
  const { intl } = useOrvletIntl();
  const [failed, setFailed] = useState(false);
  const { control, sessionId } = snapshot;
  const projectedStopping = control.stopState === "stopping";
  const { stopRequested, requestStop } = useV4StopRequest({
    sessionId,
    canStop: control.canStop,
    foregroundExecutionId: control.activeWorks.find((work) => work.foregroundExecutionId)
      ?.foregroundExecutionId,
    projectedStopping,
    onFailure: () => setFailed(true),
  });
  const stopping = projectedStopping || stopRequested;
  const stop = () => {
    if (stopping) return;
    const envelope = agentManagerStopEnvelope(sessionId, snapshot);
    if (!envelope) return;
    setFailed(false);
    requestStop(() => sendAgentManagerStop(sendCommand, envelope));
  };
  useEffect(() => {
    stopRef.current = stopping ? null : stop;
    return () => { stopRef.current = null; };
  });

  return (
    <>
      <Button
        variant="outline"
        size="default"
        disabled={stopping}
        title={shortcut}
        data-testid="agent-manager-stop"
        onClick={stop}
        className="self-start"
      >
        {stopping ? <Spinner className="size-4" aria-hidden="true" /> : null}
        {intl.formatMessage({ id: stopping ? "agentManager.action.stopping" : "agentManager.action.stop" })}
      </Button>
      {failed && !stopping ? (
        <p role="alert" className="text-ui-sm text-destructive">
          {intl.formatMessage({ id: "agentManager.action.failed" })}
        </p>
      ) : null}
    </>
  );
}
