// Answers `tasks.readReceipt` and `tasks.setReadReceipt` for the task this window holds (ledger row
// 1840; specs/task-quick-actions.md, "Read-state receipts"). The receipt belongs to the task's own Local
// Host (or the remote Host that serves its workspace): this worker only forwards the request there,
// with the revision the caller sent, and returns what the Host answered. A stale revision is a
// conflict that changes nothing.
import { useEffect, useRef } from "react";
import {
  mcpBridgeError,
  mcpBridgeParamsSchemas,
  type McpBridgeError,
  type McpBridgeWindowRequest,
} from "@orvlet/shared";
import type { AgentManagerEntry } from "@/agent-manager/agentManagerModel.js";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { applyTaskReadReceiptToCache } from "@/lib/taskReadReceiptClient.js";
import { logger } from "@/logger.js";

type Outcome = { ok: true; result: unknown } | { ok: false; error: McpBridgeError };
const HOST_READY_TIMEOUT_MS = 15_000;

export function McpBridgeReadReceipt({
  request,
  entry,
  respond,
}: {
  request: McpBridgeWindowRequest;
  entry: AgentManagerEntry;
  respond(outcome: Outcome): void;
}) {
  const resolution = useWorkspaceServicesResolution(
    entry.workspacePath,
    entry.remoteSessionId ?? null,
    entry.workspaceIdentity ?? null,
  );
  const latest = useRef({ respond });
  latest.current = { respond };
  const startedRef = useRef(false);
  const ready = resolution.rpcReady;
  const taskService = resolution.services.orvletTaskService;

  useEffect(() => {
    if (!ready) {
      const timer = setTimeout(
        () => latest.current.respond({ ok: false, error: mcpBridgeError("unavailable", "The task's workspace is not connected.") }),
        HOST_READY_TIMEOUT_MS,
      );
      return () => clearTimeout(timer);
    }
    if (startedRef.current) return undefined;
    startedRef.current = true;
    const target = {
      taskId: entry.taskId,
      workspacePath: entry.workspacePath,
      ...(entry.workspaceIdentity ? { workspaceIdentity: entry.workspaceIdentity } : {}),
    };
    const fail = (error: unknown) => {
      logger.warn("[mcp-bridge] read receipt request failed", { error });
      latest.current.respond({ ok: false, error: mcpBridgeError("unavailable", "Orvlet could not read or change the task's read state.") });
    };
    if (request.method === "tasks.readReceipt") {
      void taskService.getTaskReadReceipt(target).then((receipt) => latest.current.respond({ ok: true, result: { receipt } }), fail);
      return undefined;
    }
    const params = mcpBridgeParamsSchemas["tasks.setReadReceipt"].safeParse(request.params);
    if (!params.success) {
      latest.current.respond({ ok: false, error: mcpBridgeError("invalid_params", "Invalid parameters.") });
      return undefined;
    }
    void taskService.setTaskReadReceipt({ ...target, read: params.data.read, revision: params.data.revision }).then((result) => {
      // The window's own lists follow the Host's answer, a change or the current receipt after a conflict.
      applyTaskReadReceiptToCache(target, result);
      latest.current.respond({ ok: true, result: { status: result.status, receipt: result.receipt } });
    }, fail);
    return undefined;
  }, [entry, ready, request, taskService]);

  return null;
}
