// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Per-item queue control (`edit`, `reorder`, `promote_to_steer`) over the live V4 conversation owner
// (specs/mcp-server-mode.md, WS-2A). Reuses existing CAS commands (`editQueueItem`, `reorderQueueItem`,
// `sendQueuedNow` with `sendNowMode: "join"`) and waits for the live projection barrier before answering.
import { mcpBridgeError, type McpBridgeError } from "@orvlet/shared";
import type { ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import type { V4ConversationContextValue } from "@/v4/V4ConversationContext.js";
import { createCommandEnvelope } from "@/v4/commandFactory.js";
import { pendingCommandRegistry } from "@/v4/pendingCommandRegistry.js";

type Outcome = { ok: true; result: unknown } | { ok: false; error: McpBridgeError };

export interface TaskQueueItemOpParams {
  taskId: string;
  action: "edit" | "reorder" | "promote_to_steer";
  queueItemId: string;
  text?: string;
  beforeQueueItemId?: string | null;
}

const PROJECTION_WAIT_MS = 15_000;

function refused(message: string): Outcome {
  return { ok: false, error: mcpBridgeError("refused", message) };
}

export async function runTaskQueueItemOp(
  sendCommand: V4ConversationContextValue["sendCommand"],
  snapshotNow: () => ConversationSnapshot | null,
  params: TaskQueueItemOpParams,
  signal?: AbortSignal,
): Promise<Outcome> {
  const { taskId, action, queueItemId } = params;
  const current = snapshotNow();
  if (!current) {
    return { ok: false, error: mcpBridgeError("unavailable", "The task could not be reached in Orvlet.") };
  }
  const item = current.queue.items.find((candidate) => candidate.queueItemId === queueItemId);
  if (!item || item.dispatch.state !== "queued") {
    return refused("That queued message is no longer queued.");
  }
  if (action === "edit" && item.kind === "compact") {
    return refused("A queued /compact maintenance item cannot be edited.");
  }
  if (action === "promote_to_steer") {
    if (item.kind === "compact") {
      return refused("A queued /compact maintenance item cannot be promoted to steer.");
    }
    if (item.delivery.admitted === "guide") {
      return refused("That queued message is already steering the active turn.");
    }
  }
  if (action === "reorder" && params.beforeQueueItemId !== null && params.beforeQueueItemId !== undefined) {
    const anchor = current.queue.items.find((candidate) => candidate.queueItemId === params.beforeQueueItemId);
    if (!anchor || anchor.dispatch.state !== "queued") {
      return refused("The target beforeQueueItemId is no longer queued.");
    }
  }

  const baseRevision = current.revision;
  const envelope =
    action === "edit"
      ? createCommandEnvelope({
          type: "editQueueItem",
          sessionId: taskId,
          payload: { queueItemId, newText: params.text! },
          baseRevision,
        })
      : action === "reorder"
        ? createCommandEnvelope({
            type: "reorderQueueItem",
            sessionId: taskId,
            payload: { queueItemId, beforeQueueItemId: params.beforeQueueItemId ?? null },
            baseRevision,
          })
        : createCommandEnvelope({
            type: "sendQueuedNow",
            sessionId: taskId,
            payload: { queueItemId, sendNowMode: "join" },
            baseRevision,
          });

  pendingCommandRegistry.record(envelope);
  const ack = await sendCommand(envelope);
  pendingCommandRegistry.applyAck(envelope, ack);
  const accepted = ack.status === "accepted" || ack.status === "duplicate";
  if (!accepted) {
    return refused(
      action === "edit"
        ? "Orvlet could not edit that queued message (it may no longer be queued)."
        : action === "reorder"
          ? "Orvlet could not reorder that queued message (it may no longer be queued)."
          : "Orvlet could not promote that queued message to steer (it may no longer be queued or no active turn can be steered).",
    );
  }

  const decisionRevision =
    typeof ack.revisionAtDecision === "number" && Number.isSafeInteger(ack.revisionAtDecision)
      ? ack.revisionAtDecision
      : baseRevision;
  const minimumRevision = Math.max(baseRevision + 1, decisionRevision);
  const deadline = Date.now() + PROJECTION_WAIT_MS;
  for (;;) {
    if (signal?.aborted) throw new Error("The queue request was cancelled.");
    const confirmed = snapshotNow();
    if (!confirmed) throw new Error("The live task snapshot became unavailable.");
    if (confirmed.revision >= minimumRevision) {
      if (action === "promote_to_steer") {
        const pending = confirmed.queue.items.find((candidate) => candidate.queueItemId === queueItemId);
        if (!pending || pending.dispatch.state !== "queued") break;
      } else {
        break;
      }
    }
    if (Date.now() >= deadline) {
      throw new Error("The queue command was acknowledged but its live projection was not confirmed. Read the queue again before continuing.");
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }

  const after = snapshotNow();
  if (!after) throw new Error("The live task snapshot became unavailable after the queue command.");
  return {
    ok: true,
    result: {
      taskId,
      action,
      queueItemId,
      ...(action === "reorder" ? { beforeQueueItemId: params.beforeQueueItemId ?? null } : {}),
      total: after.queue.items.length,
      updated: true,
    },
  };
}
