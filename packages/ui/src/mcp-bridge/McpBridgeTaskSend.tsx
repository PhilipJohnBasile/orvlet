// `tasks.send` on the window's side (specs/mcp-server-mode.md, "Sending a message to a task"): after
// the user confirmed the message in Main, send it to the task through the task's own conversation
// lease, exactly as the composer sends plain text (no mode, model, plan flag or delivery override),
// so CommandInbox ordering and the task's own settings apply.
import { useEffect, useRef } from "react";
import { mcpBridgeError, type McpBridgeError } from "@orvlet/shared";
import type { ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import { logger } from "@/logger.js";
import { createCommandEnvelope } from "@/v4/commandFactory.js";
import { pendingCommandRegistry } from "@/v4/pendingCommandRegistry.js";
import { useV4Conversation } from "@/v4/V4ConversationContext.js";

const SNAPSHOT_TIMEOUT_MS = 15_000;
const SEND_ADVANCE_TIMEOUT_MS = 5_000;

export interface SendSnapshotBaseline {
  taskId: string;
  totalRows: number;
  queueLength: number;
  wasRunning: boolean;
}

export function captureSendSnapshotBaseline(snapshot: ConversationSnapshot): SendSnapshotBaseline {
  return {
    taskId: snapshot.sessionId,
    totalRows: snapshot.rows.totalCount,
    queueLength: snapshot.queue?.items.length ?? 0,
    wasRunning: snapshot.control.phase === "running" || snapshot.control.phase === "prewarming",
  };
}

/**
 * Returns true once the live conversation snapshot reflects an accepted `sendText` command so an
 * immediate follow-up `tasks.read` (`orvlet thread send --wait`, MCP `get_task`) cannot observe
 * the previous turn's stale `"done"` status and structured output.
 */
export function hasSendReflectedInSnapshot(
  snapshot: ConversationSnapshot | null | undefined,
  baseline: SendSnapshotBaseline,
): boolean {
  if (!snapshot || snapshot.sessionId !== baseline.taskId) return false;
  if (snapshot.rows.totalCount > baseline.totalRows) return true;
  if ((snapshot.queue?.items.length ?? 0) > baseline.queueLength) return true;
  if (
    !baseline.wasRunning &&
    (snapshot.control.phase === "running" || snapshot.control.phase === "prewarming")
  ) {
    return true;
  }
  return false;
}

type Respond = (outcome: { ok: true; result: unknown } | { ok: false; error: McpBridgeError }) => void;

export function TaskSendWorker({
  taskId,
  text,
  outputSchema,
  respond,
  advanceTimeoutMs = SEND_ADVANCE_TIMEOUT_MS,
}: {
  taskId: string;
  text: string;
  outputSchema?: Record<string, unknown>;
  respond: Respond;
  advanceTimeoutMs?: number;
}) {
  const { layer, sendCommand } = useV4Conversation();
  const respondRef = useRef(respond);
  respondRef.current = respond;
  const outputSchemaRef = useRef(outputSchema);
  outputSchemaRef.current = outputSchema;
  const sentRef = useRef(false);

  useEffect(() => {
    const lease = layer.acquire(taskId);
    let settled = false;
    let awaitingBaseline: SendSnapshotBaseline | null = null;
    let advanceTimer: ReturnType<typeof setTimeout> | null = null;
    let unsubscribe: (() => void) | null = null;
    const clearAdvanceTimer = () => {
      if (advanceTimer !== null) {
        clearTimeout(advanceTimer);
        advanceTimer = null;
      }
    };
    const finish: Respond = (outcome) => {
      if (settled) return;
      settled = true;
      clearAdvanceTimer();
      respondRef.current(outcome);
    };
    const timer = setTimeout(
      () => finish({ ok: false, error: mcpBridgeError("unavailable", "The task could not be reached in Orvlet.") }),
      SNAPSHOT_TIMEOUT_MS,
    );
    const handleSnapshot = () => {
      const snapshot = lease.store.getState().snapshot;
      if (settled || !snapshot || snapshot.sessionId !== taskId) return;
      if (awaitingBaseline) {
        if (hasSendReflectedInSnapshot(snapshot, awaitingBaseline)) {
          finish({ ok: true, result: { taskId } });
        }
        return;
      }
      if (sentRef.current) return;
      sentRef.current = true;
      clearTimeout(timer);
      const baseline = captureSendSnapshotBaseline(snapshot);
      const envelope = createCommandEnvelope({
        type: "sendText",
        sessionId: taskId,
        payload: {
          text,
          // A remote-bridge turn (specs/dec-2026-audit-council-upgrades.md, "Remote entry points").
          turnOrigin: "remote-bridge",
          ...(outputSchemaRef.current ? { outputSchema: structuredClone(outputSchemaRef.current) } : {}),
        },
      });
      pendingCommandRegistry.record(envelope);
      void sendCommand(envelope)
        .then((ack) => {
          pendingCommandRegistry.applyAck(envelope, ack);
          if (ack.status === "duplicate") {
            finish({ ok: true, result: { taskId } });
            return;
          }
          if (ack.status === "accepted") {
            if (hasSendReflectedInSnapshot(lease.store.getState().snapshot, baseline)) {
              finish({ ok: true, result: { taskId } });
              return;
            }
            awaitingBaseline = baseline;
            advanceTimer = setTimeout(() => {
              finish({ ok: true, result: { taskId } });
            }, advanceTimeoutMs);
            return;
          }
          logger.warn("[mcp-bridge] sendText rejected", { status: ack.status, reasonCode: ack.reasonCode });
          finish({ ok: false, error: mcpBridgeError("refused", "Orvlet could not send the message to this task.") });
        })
        .catch((error: unknown) => {
          logger.warn("[mcp-bridge] sendText failed", { error });
          finish({ ok: false, error: mcpBridgeError("unavailable", "Orvlet could not send the message to this task.") });
        });
    };
    unsubscribe = lease.store.subscribe(handleSnapshot);
    handleSnapshot();
    return () => {
      clearTimeout(timer);
      clearAdvanceTimer();
      unsubscribe?.();
      lease.release();
    };
  }, [advanceTimeoutMs, layer, sendCommand, taskId, text]);

  return null;
}
