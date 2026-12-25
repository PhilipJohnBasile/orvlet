// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Window-side handlers for WS-2A orchestrator MCP bridge methods (specs/mcp-server-mode.md):
// - `tasks.sendToUser`: appends verbatim mid-turn Markdown into this window's verbatimMessagesStore
//   keyed strictly by `(workspaceKey, taskId)`.
// - `tasks.sendAttachments`: acquires the local task's V4 conversation lease and dispatches
//   `sendText` carrying Main-verified local staged `AttachmentRef[]`.
import { useEffect, useRef } from "react";
import {
  mcpBridgeError,
  mcpBridgeParamsSchemas,
  mcpBridgeWindowSendAttachmentsParamsSchema,
  type McpBridgeError,
  type McpBridgeWindowRequest,
  type McpBridgeWindowSendAttachmentsParams,
} from "@orvlet/shared/mcp-bridge";
import type { AgentManagerEntry } from "@/agent-manager/agentManagerModel.js";
import { logger } from "@/logger.js";
import { mcpBridgeEntryScope, workspaceKeyOf } from "@/mcp-bridge/mcpBridgeProjection.js";
import { appendVerbatimMessage } from "@/mcp-bridge/verbatimMessagesStore.js";
import { createCommandEnvelope } from "@/v4/commandFactory.js";
import { pendingCommandRegistry } from "@/v4/pendingCommandRegistry.js";
import { V4PaneConversationProvider, useV4Conversation } from "@/v4/V4ConversationContext.js";

type Outcome = { ok: true; result: unknown } | { ok: false; error: McpBridgeError };
const SNAPSHOT_TIMEOUT_MS = 15_000;

export function isOrchestratorBridgeWindowMethod(
  method: string,
): method is "tasks.sendToUser" | "tasks.sendAttachments" {
  return method === "tasks.sendToUser" || method === "tasks.sendAttachments";
}

function ImmediateOutcome({ outcome, respond }: { outcome: Outcome; respond(outcome: Outcome): void }) {
  const respondRef = useRef(respond);
  respondRef.current = respond;
  const doneRef = useRef(false);
  useEffect(() => {
    if (doneRef.current) return;
    doneRef.current = true;
    respondRef.current(outcome);
  }, [outcome]);
  return null;
}

function SendToUserWorker({
  taskId,
  workspace,
  sender,
  message,
  respond,
}: {
  taskId: string;
  workspace: string;
  sender: string;
  message: string;
  respond(outcome: Outcome): void;
}) {
  const respondRef = useRef(respond);
  respondRef.current = respond;
  const deliveredRef = useRef(false);
  useEffect(() => {
    if (deliveredRef.current) return;
    deliveredRef.current = true;
    const saved = appendVerbatimMessage({ workspace, taskId, sender, message });
    respondRef.current({
      ok: true,
      result: {
        taskId,
        workspace,
        messageId: saved.messageId,
        delivered: true,
        sentMessage: saved.message,
        message: "Shown to the user. Don't repeat it.",
      },
    });
  }, [message, sender, taskId, workspace]);
  return null;
}

function TaskSendAttachmentsWorker({
  params,
  respond,
}: {
  params: McpBridgeWindowSendAttachmentsParams;
  respond(outcome: Outcome): void;
}) {
  const { layer, sendCommand } = useV4Conversation();
  const respondRef = useRef(respond);
  respondRef.current = respond;
  const sentRef = useRef(false);

  useEffect(() => {
    const lease = layer.acquire(params.taskId);
    let settled = false;
    const finish = (outcome: Outcome) => {
      if (settled) return;
      settled = true;
      respondRef.current(outcome);
    };
    const timer = setTimeout(
      () => finish({ ok: false, error: mcpBridgeError("unavailable", "The task could not be reached in Orvlet.") }),
      SNAPSHOT_TIMEOUT_MS,
    );
    const handleSnapshot = () => {
      const snapshot = lease.store.getState().snapshot;
      if (settled || sentRef.current || !snapshot || snapshot.sessionId !== params.taskId) return;
      sentRef.current = true;
      clearTimeout(timer);
      const envelope = createCommandEnvelope({
        type: "sendText",
        sessionId: params.taskId,
        payload: {
          text: params.text,
          // A remote-bridge turn (specs/dec-2026-audit-council-upgrades.md, "Remote entry points").
          turnOrigin: "remote-bridge",
          attachments: params.attachments.map((file) => ({
            ref: file.path,
            fileName: file.fileName,
            mime: file.mime,
            bytes: file.bytes,
          })),
        },
      });
      pendingCommandRegistry.record(envelope);
      void sendCommand(envelope)
        .then((ack) => {
          pendingCommandRegistry.applyAck(envelope, ack);
          if (ack.status === "accepted" || ack.status === "duplicate") {
            finish({
              ok: true,
              result: {
                taskId: params.taskId,
                workspace: params.workspace,
                attachmentIds: params.attachments.map((file) => file.attachmentId),
                sent: true,
              },
            });
            return;
          }
          logger.warn("[mcp-bridge] sendAttachments rejected", { status: ack.status, reasonCode: ack.reasonCode });
          finish({ ok: false, error: mcpBridgeError("refused", "Orvlet could not send attachments to this task.") });
        })
        .catch((error: unknown) => {
          logger.warn("[mcp-bridge] sendAttachments failed", { error });
          finish({ ok: false, error: mcpBridgeError("unavailable", "Orvlet could not send attachments to this task.") });
        });
    };
    const unsubscribe = lease.store.subscribe(handleSnapshot);
    handleSnapshot();
    return () => {
      clearTimeout(timer);
      unsubscribe();
      lease.release();
    };
  }, [layer, params, sendCommand]);

  return null;
}

export function McpBridgeOrchestratorRequest({
  request,
  entries,
  respond,
}: {
  request: McpBridgeWindowRequest;
  entries: ReadonlyMap<string, AgentManagerEntry>;
  respond(outcome: Outcome): void;
}) {
  if (request.method === "tasks.sendToUser") {
    const parsed = mcpBridgeParamsSchemas["tasks.sendToUser"].safeParse(request.params);
    if (!parsed.success) {
      return <ImmediateOutcome outcome={{ ok: false, error: mcpBridgeError("invalid_params", "Invalid parameters.") }} respond={respond} />;
    }
    const entry = entries.get(parsed.data.taskId);
    if (!entry) {
      return <ImmediateOutcome outcome={{ ok: false, error: mcpBridgeError("not_found", "No open Orvlet window has this task.") }} respond={respond} />;
    }
    const workspace = workspaceKeyOf(entry);
    if (parsed.data.workspace !== undefined && parsed.data.workspace !== workspace) {
      return <ImmediateOutcome outcome={{ ok: false, error: mcpBridgeError("refused", "The task belongs to a different workspace identity.") }} respond={respond} />;
    }
    return (
      <SendToUserWorker
        taskId={entry.taskId}
        workspace={workspace}
        sender={parsed.data.senderName ?? "Another app"}
        message={parsed.data.message}
        respond={respond}
      />
    );
  }

  const parsed = mcpBridgeWindowSendAttachmentsParamsSchema.safeParse(request.params);
  if (!parsed.success) {
    return <ImmediateOutcome outcome={{ ok: false, error: mcpBridgeError("invalid_params", "Invalid parameters.") }} respond={respond} />;
  }
  const entry = entries.get(parsed.data.taskId);
  if (!entry) {
    return <ImmediateOutcome outcome={{ ok: false, error: mcpBridgeError("not_found", "No open Orvlet window has this task.") }} respond={respond} />;
  }
  if (entry.remoteSessionId || workspaceKeyOf(entry) !== parsed.data.workspace) {
    return (
      <ImmediateOutcome
        outcome={{ ok: false, error: mcpBridgeError("refused", "Staged attachments can only be sent to tasks in matching local workspaces.") }}
        respond={respond}
      />
    );
  }
  return (
    <V4PaneConversationProvider scope={mcpBridgeEntryScope(entry)}>
      <TaskSendAttachmentsWorker params={parsed.data} respond={respond} />
    </V4PaneConversationProvider>
  );
}
