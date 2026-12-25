// Commands the Session info pane sends (specs/session-info-panel.md): Compact now and the stops.
// Each reuses the existing command or service call; CommandInbox admission and routing are unchanged.
import { useCallback, useState } from "react";
import type { CommandAck, CommandEnvelope, ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import { toast } from "@/components/ui/toast.js";
import type { useProjectEnvironment } from "@/environments/useProjectEnvironment.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import type { BackgroundTaskItem } from "@/app-shell/backgroundTasksModel.js";
import { createCommandEnvelope } from "@/v4/commandFactory.js";
import { describeRejectedAck } from "./sessionInfoControls.js";

type SendCommand = (envelope: CommandEnvelope) => Promise<CommandAck>;
export type SessionInfoStopState = Record<string, { pending: boolean; error?: string }>;

export function useSessionInfoCompact(input: {
  sendCommand: SendCommand;
  sessionId: string;
  inputRouting: ConversationSnapshot["inputRouting"] | undefined;
}) {
  const { sendCommand, sessionId, inputRouting } = input;
  const { intl } = useOrvletIntl();
  const [pending, setPending] = useState(false);
  const compactNow = useCallback(() => {
    const expectedToQueue = inputRouting?.mode !== undefined && inputRouting.mode !== "startNow";
    setPending(true);
    // The same command `/compact` sends.
    void sendCommand(createCommandEnvelope({ type: "compact", payload: {}, sessionId }))
      .then((ack) => {
        if (ack.status === "accepted" || ack.status === "noop") {
          if (expectedToQueue) toast(intl.formatMessage({ id: "chat.compact.queued" }));
          return;
        }
        if (ack.reasonCode === "compactOperationLock") toast(intl.formatMessage({ id: "chat.compact.duplicateBlocked" }));
        else if (ack.reasonCode === "activeTurn") toast(intl.formatMessage({ id: "chat.compact.runningBlocked" }));
        else toast(`Could not compact: ${describeRejectedAck(ack)}`, { variant: "warning" });
        logger.warn("[session-info] Compact was rejected", { status: ack.status, reasonCode: ack.reasonCode });
      })
      .catch((cause: unknown) => {
        logger.warn("[session-info] Compact failed", { error: cause instanceof Error ? cause.message : String(cause) });
        toast("Could not compact the context.", { variant: "warning" });
      })
      .finally(() => setPending(false));
  }, [inputRouting, intl, sendCommand, sessionId]);
  return { compactNow, pending };
}

export function useSessionInfoStops(input: {
  sendCommand: SendCommand;
  sessionId: string;
  environment: ReturnType<typeof useProjectEnvironment>;
}) {
  const { sendCommand, sessionId, environment } = input;
  const [stopState, setStopState] = useState<SessionInfoStopState>({});
  const stopWork = useCallback(
    (item: BackgroundTaskItem) => {
      const target = item.stop;
      if (!target || target.kind !== "work") return;
      setStopState((current) => ({ ...current, [item.key]: { pending: true } }));
      const done = (error?: string) =>
        setStopState((current) => ({ ...current, [item.key]: { pending: false, ...(error ? { error } : {}) } }));
      // The same command the Background tasks pane sends.
      void sendCommand(createCommandEnvelope({ type: "cancelBackgroundWork", payload: { workId: target.workId }, sessionId }))
        .then((ack) => {
          if (ack.status === "accepted" || ack.status === "noop" || ack.status === "duplicate") done();
          else done(describeRejectedAck(ack));
        })
        .catch((cause: unknown) => done(cause instanceof Error ? cause.message : String(cause)));
    },
    [sendCommand, sessionId],
  );
  const stopServer = useCallback(
    (runId: string, name: string) => {
      const key = `server:${runId}`;
      setStopState((current) => ({ ...current, [key]: { pending: true } }));
      // A refusal is reported by `perform` itself (toast and the environment panel).
      void environment
        .perform(`Stop ${name}`, (service) => service.cancelRun({ runId }))
        .then(() => setStopState((current) => ({ ...current, [key]: { pending: false } })));
    },
    [environment],
  );
  return { stopState, stopWork, stopServer };
}
