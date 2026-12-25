import {
  MCP_BRIDGE_TASK_QUEUE_MAX,
  mcpBridgeTaskQueueParamsSchema,
} from "@orvlet/shared/mcp-bridge";
import { mcpBridgeError, type McpBridgeError } from "@orvlet/shared";
import type { V4ConversationContextValue } from "@/v4/V4ConversationContext.js";
import { createCommandEnvelope } from "@/v4/commandFactory.js";
import { pendingCommandRegistry } from "@/v4/pendingCommandRegistry.js";
import { runTaskQueueItemOp } from "@/v4/taskQueueItemOps.js";

type Outcome = { ok: true; result: unknown } | { ok: false; error: McpBridgeError };

/** Both agent surfaces borrow the existing live conversation owner; no queue projection is cached. */
export async function runTaskQueueControl(
  { layer, sendCommand }: Pick<V4ConversationContextValue, "layer" | "sendCommand">,
  raw: unknown,
  signal?: AbortSignal,
): Promise<Outcome> {
  const { taskId, action, mode, queueItemId, text, beforeQueueItemId } = mcpBridgeTaskQueueParamsSchema.parse(raw);
  const lease = layer.acquire(taskId);
  const snapshotNow = () => {
    const state = lease.store.getState();
    const snapshot = state.status === "live" ? state.snapshot : null;
    return snapshot && snapshot.sessionId === taskId ? snapshot : null;
  };
  try {
    // Wait for the task's snapshot, like the interrupt worker's subscribe loop does.
    let snapshot = snapshotNow();
    for (let waited = 0; !snapshot && waited < 15_000; waited += 250) {
      if (signal?.aborted) throw new Error("The queue request was cancelled.");
      await new Promise((resolve) => setTimeout(resolve, 250));
      snapshot = snapshotNow();
    }
    if (signal?.aborted) throw new Error("The queue request was cancelled.");
    if (!snapshot) {
      return {
        ok: false,
        error: mcpBridgeError("unavailable", "The task could not be reached in Orvlet."),
      };
    }
    if (action === "list") {
      return {
        ok: true,
        result: {
          taskId,
          action,
          total: snapshot.queue.items.length,
          messages: snapshot.queue.items.slice(0, MCP_BRIDGE_TASK_QUEUE_MAX).map((item) => ({
            queueItemId: item.queueItemId,
            text: item.text.replace(/\s+/gu, " ").trim().slice(0, 300),
            kind: item.kind,
          })),
        },
      };
    }
    if (action === "edit" || action === "reorder" || action === "promote_to_steer") {
      return await runTaskQueueItemOp(
        sendCommand,
        snapshotNow,
        {
          taskId,
          action,
          queueItemId: queueItemId!,
          ...(text !== undefined ? { text } : {}),
          ...(beforeQueueItemId !== undefined ? { beforeQueueItemId } : {}),
        },
        signal,
      );
    }
    const drainMode = mode ?? "send";
    const deadline = Date.now() + 15_000;
    let drained = 0;
    const seen = new Set<string>();
    for (let step = 0; step < MCP_BRIDGE_TASK_QUEUE_MAX; step += 1) {
      if (signal?.aborted) throw new Error("The queue request was cancelled.");
      if (Date.now() >= deadline) throw new Error("The live queue confirmation timed out. Read the queue again before continuing.");
      const current = snapshotNow();
      if (!current) throw new Error("The live task snapshot became unavailable.");
      const item = current.queue.items.find(
        (candidate) =>
          candidate.dispatch.state === "queued" &&
          // Join publishes a pending guide under a new row id until the turn consumes it.
          (drainMode !== "send" || candidate.delivery.admitted !== "guide") &&
          !seen.has(candidate.queueItemId) &&
          candidate.kind !== "compact",
      );
      if (!item) break;
      seen.add(item.queueItemId);
      const baseRevision = current.revision;
      const envelope =
        drainMode === "send"
          ? createCommandEnvelope({
              type: "sendQueuedNow",
              sessionId: taskId,
              payload: { queueItemId: item.queueItemId, sendNowMode: "join" },
              baseRevision,
            })
          : createCommandEnvelope({
              type: "deleteQueueItem",
              sessionId: taskId,
              payload: { queueItemId: item.queueItemId },
              baseRevision,
            });
      pendingCommandRegistry.record(envelope);
      const ack = await sendCommand(envelope);
      pendingCommandRegistry.applyAck(envelope, ack);
      const accepted = ack.status === "accepted" || ack.status === "duplicate";
      const decisionRevision = typeof ack.revisionAtDecision === "number" && Number.isSafeInteger(ack.revisionAtDecision)
        ? ack.revisionAtDecision
        : baseRevision;
      const minimumRevision = accepted
        ? Math.max(baseRevision + 1, decisionRevision)
        : decisionRevision;
      // ACK and projection frames travel independently. Observe this command's effect
      // in the same owner store before reporting a count or selecting the next CAS.
      for (;;) {
        if (signal?.aborted) throw new Error("The queue request was cancelled.");
        const confirmed = snapshotNow();
        if (!confirmed) throw new Error("The live task snapshot became unavailable.");
        const pending = confirmed.queue.items.find(candidate => candidate.queueItemId === item.queueItemId);
        if (confirmed.revision >= minimumRevision && (!accepted || !pending || pending.dispatch.state !== "queued")) break;
        if (Date.now() >= deadline) throw new Error("The queue command was acknowledged but its live projection was not confirmed. Read the queue again before continuing.");
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      if (!accepted) break;
      drained += 1;
    }
    const after = snapshotNow();
    if (!after) throw new Error("The live task snapshot became unavailable after the queue command.");
    return {
      ok: true,
      result: { taskId, action, mode: drainMode, total: after.queue.items.length, drained },
    };
  } finally {
    lease.release();
  }
}
