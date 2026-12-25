// Task-config command handlers for SessionPane (extracted from SessionPane.tsx, row 3494).
// Each handler only forwards one task setting through dispatchCommand (or the
// draft setters while the task has no session yet); no pane state is written.
import { useCallback } from "react";
import type { CommandAck, CommandType, TaskServiceTierSelection } from "@orvlet/shared/orvlet-protocol-v4";
import { logger } from "@/logger.js";
import { toast } from "@/components/ui/toast.js";

interface ConfigCommandBarrierLike {
  enqueue<T>(command: () => Promise<T>): Promise<T>;
}

export interface SessionPaneTaskConfigHandlersInput {
  sessionId: string | null;
  dispatchCommand: (
    type: CommandType,
    payload: Record<string, unknown>,
    targetSessionId: string | null,
  ) => Promise<CommandAck>;
  configCommandBarrier: ConfigCommandBarrierLike;
  prewarmBindingRef: { current: { sessionId?: string | null } | null | undefined };
  handleDraftSetFastMode: (enabled: boolean) => void;
  handleDraftSetTaskServiceTier: (selection: TaskServiceTierSelection) => void;
}

export function useSessionPaneTaskConfigHandlers({
  sessionId,
  dispatchCommand,
  configCommandBarrier,
  prewarmBindingRef,
  handleDraftSetFastMode,
  handleDraftSetTaskServiceTier,
}: SessionPaneTaskConfigHandlersInput) {
  const handleCancelBackgroundWork = useCallback(
    (workId: string) => {
      if (!sessionId) return;
      void dispatchCommand("cancelBackgroundWork", { workId }, sessionId).then((ack) => {
        if (ack.status !== "accepted" && ack.status !== "noop") {
          logger.warn(
            `[v4-pane] cancelBackgroundWork being rejected: ${ack.status} ${ack.reasonCode ?? ""}`,
          );
        }
      });
    },
    [dispatchCommand, sessionId],
  );

  // Connectors for this task (specs/composer-controls.md): the runtime owns the set; the snapshot's
  // config.disabledMcpServers shows the result.
  const handleSetTaskMcpServerEnabled = useCallback(
    async (server: string, enabled: boolean) => {
      if (!sessionId) return;
      const ack = await dispatchCommand("setTaskMcpServerEnabled", { server, enabled }, sessionId);
      if (ack.status !== "accepted" && ack.status !== "noop" && ack.status !== "duplicate") {
        throw new Error(`Could not change the connector: ${ack.reasonCode ?? ack.status}`);
      }
    },
    [dispatchCommand, sessionId],
  );

  // Context size of this task (row 2624): the runtime owns the limit; config.contextLimit shows the result.
  const handleSetContextLimit = useCallback(
    async (tokens: number | null) => {
      if (!sessionId) return;
      const ack = await dispatchCommand("switchContextLimit", { tokens }, sessionId);
      if (ack.status !== "accepted" && ack.status !== "noop" && ack.status !== "duplicate") {
        throw new Error(`Could not change the context size: ${ack.reasonCode ?? ack.status}`);
      }
    },
    [dispatchCommand, sessionId],
  );

  // Fast mode is task-owned; draft state stays local until its prewarm session exists.
  const handleSetTaskFastMode = useCallback(
    (enabled: boolean) => {
      if (!sessionId) handleDraftSetFastMode(enabled);
      const targetSessionId = sessionId ?? prewarmBindingRef.current?.sessionId ?? null;
      if (!targetSessionId) return;
      void configCommandBarrier
        .enqueue(async () => {
          const ack = await dispatchCommand("setTaskFastMode", { enabled }, targetSessionId);
          if (ack.status === "accepted" || ack.status === "noop" || ack.status === "duplicate")
            return;
          throw new Error(ack.reasonCode ?? ack.status);
        })
        .catch((error: unknown) => {
          logger.warn(`[v4-pane] setTaskFastMode failed: ${String(error)}`);
          toast("Fast mode could not be saved for this task.", { variant: "warning" });
        });
    },
    [configCommandBarrier, dispatchCommand, handleDraftSetFastMode, sessionId],
  );

  const handleSetTaskServiceTier = useCallback(
    (selection: TaskServiceTierSelection) => {
      if (!sessionId) handleDraftSetTaskServiceTier(selection);
      const targetSessionId = sessionId ?? prewarmBindingRef.current?.sessionId ?? null;
      if (!targetSessionId) return;
      void configCommandBarrier
        .enqueue(async () => {
          const ack = await dispatchCommand("setTaskServiceTier", { selection }, targetSessionId);
          if (ack.status === "accepted" || ack.status === "noop" || ack.status === "duplicate")
            return;
          throw new Error(ack.reasonCode ?? ack.status);
        })
        .catch((error: unknown) => {
          logger.warn(`[v4-pane] setTaskServiceTier failed: ${String(error)}`);
          toast("Task processing tier could not be saved.", { variant: "warning" });
        });
    },
    [configCommandBarrier, dispatchCommand, handleDraftSetTaskServiceTier, sessionId],
  );
  return {
    handleCancelBackgroundWork,
    handleSetTaskMcpServerEnabled,
    handleSetContextLimit,
    handleSetTaskFastMode,
    handleSetTaskServiceTier,
  };
}
