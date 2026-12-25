// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Main-side MCP bridge handler for WS-2A orchestrator extensions (specs/mcp-server-mode.md):
// `tasks.sendToUser`, `attachments.prepareUpload`, `attachments.discard`, and `tasks.sendAttachments`.
// Enforces workspace-identity disambiguation, local-task attachment boundaries, private staging,
// native confirmation sheets before attachment delivery, and zero-secret logging. Electron-free.
import {
  mcpBridgeError,
  mcpBridgeResultSchemas,
  utf8ByteLength,
  type McpBridgeClientInfo,
  type McpBridgeOrchestratorMethod,
  type McpBridgeParams,
  type McpBridgeResolvedAttachment,
  type McpBridgeTask,
} from "@orvlet/shared/mcp-bridge";
import type { McpBridgeAttachmentStore } from "./mcpBridgeAttachments.js";
import type { McpBridgePendingLimit } from "./mcpBridgePendingLimit.js";
import type { McpBridgeRelay, McpBridgeWindowOutcome } from "./mcpBridgeRelay.js";
import { McpBridgeRequestError } from "./mcpBridgeServer.js";

const PROMPT_PREVIEW_CHARS = 600;

export interface McpBridgeAttachmentsConfirmation {
  client: McpBridgeClientInfo;
  taskId: string;
  taskTitle: string;
  projectName: string;
  text: string;
  attachments: ReadonlyArray<{ fileName: string; mime: string; bytes: number }>;
}

export interface McpBridgeOrchestratorDeps {
  relay: Pick<McpBridgeRelay, "windows" | "ask">;
  pending: McpBridgePendingLimit;
  attachments: McpBridgeAttachmentStore;
  askAll(
    method: "tasks.list",
    params: Record<string, never>,
    signal: AbortSignal,
  ): Promise<Array<{ windowId: number; outcome: McpBridgeWindowOutcome }>>;
  confirmOnce(
    ask: (signal: AbortSignal) => Promise<boolean>,
    signal: AbortSignal,
    refusals: { declined: string; unanswered: string },
  ): Promise<void>;
  confirmAttachments?(
    windowId: number,
    request: McpBridgeAttachmentsConfirmation,
    signal: AbortSignal,
  ): Promise<boolean>;
  log(message: string, details?: Record<string, unknown>): void;
}

function fail(code: Parameters<typeof mcpBridgeError>[0], message: string): never {
  throw new McpBridgeRequestError(mcpBridgeError(code, message));
}

function clientLabel(name: string): string {
  const trimmed = name.replace(/\s+/gu, " ").trim().slice(0, 60);
  return trimmed && trimmed !== "unknown" ? `An app that calls itself “${trimmed}”` : "Another app";
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

export function describeMcpBridgeAttachmentsSheet(
  request: McpBridgeAttachmentsConfirmation,
): { message: string; detail: string } {
  const title = request.taskTitle.replace(/\s+/gu, " ").trim().slice(0, 80) || request.taskId;
  const count = request.attachments.length;
  const lines = [
    "The task keeps its current mode. If it is in Full access, this message can lead to changes without asking.",
    "",
    `Attachments (${count}):`,
    ...request.attachments.map((item) => `• ${item.fileName} (${item.mime}, ${formatBytes(item.bytes)})`),
  ];
  const trimmedText = request.text.trim();
  if (trimmedText) {
    const chars = [...request.text];
    const shortened = chars.length > PROMPT_PREVIEW_CHARS;
    const preview = shortened
      ? `${chars.slice(0, PROMPT_PREVIEW_CHARS - 1).join("")}…`
      : request.text;
    lines.push("", preview);
    if (shortened) {
      lines.push(
        "",
        `The message is shortened here: it has ${chars.length.toLocaleString("en-US")} characters and only the first ${PROMPT_PREVIEW_CHARS} are shown. Send Attachments sends the whole message.`,
      );
    }
  }
  return {
    message: `${clientLabel(request.client.name)} wants to send ${count === 1 ? "1 attachment" : `${count} attachments`} to “${title}” in ${request.projectName}`,
    detail: lines.join("\n"),
  };
}

/**
 * Resolves a task across open windows without ever merging distinct workspace identities.
 * Refuses when the same taskId appears under more than one workspace identity and no workspace key
 * was pinned by the caller.
 */
async function resolveScopedTask(
  deps: McpBridgeOrchestratorDeps,
  taskId: string,
  workspace: string | undefined,
  signal: AbortSignal,
): Promise<{ windowId: number; task: McpBridgeTask }> {
  const byWorkspace = new Map<string, { windowId: number; task: McpBridgeTask }>();
  for (const { windowId, outcome } of await deps.askAll("tasks.list", {}, signal)) {
    if (!outcome.ok) continue;
    const parsed = mcpBridgeResultSchemas["tasks.list"].safeParse(outcome.result);
    if (!parsed.success) continue;
    for (const task of parsed.data.tasks) {
      if (task.taskId !== taskId) continue;
      if (workspace !== undefined && task.workspace !== workspace) continue;
      if (!byWorkspace.has(task.workspace)) {
        byWorkspace.set(task.workspace, { windowId, task });
      }
    }
  }
  if (byWorkspace.size === 0) {
    fail("not_found", "No open Orvlet window has this task.");
  }
  if (byWorkspace.size > 1) {
    fail(
      "refused",
      "Multiple open workspaces list this task id. Pass workspace (from list_workspaces) to target one workspace identity.",
    );
  }
  return [...byWorkspace.values()][0]!;
}

export async function handleOrchestratorBridgeMethod(
  deps: McpBridgeOrchestratorDeps,
  method: McpBridgeOrchestratorMethod,
  params: unknown,
  client: McpBridgeClientInfo,
  signal: AbortSignal,
  connectionId: number,
): Promise<unknown> {
  switch (method) {
    case "attachments.prepareUpload":
      return await deps.attachments.prepareUpload(params as McpBridgeParams<"attachments.prepareUpload">);
    case "attachments.discard":
      return await deps.attachments.discard(params as McpBridgeParams<"attachments.discard">);
    case "tasks.sendToUser": {
      const request = params as McpBridgeParams<"tasks.sendToUser">;
      const target = await resolveScopedTask(deps, request.taskId, request.workspace, signal);
      const senderName = client.name.replace(/\s+/gu, " ").trim().slice(0, 100) || "Another app";
      const outcome = await deps.relay.ask(
        target.windowId,
        "tasks.sendToUser",
        {
          taskId: request.taskId,
          workspace: target.task.workspace,
          message: request.message,
          senderName,
        },
        signal,
      );
      if (!outcome.ok) throw new McpBridgeRequestError(outcome.error);
      deps.log("[mcp-bridge] sendToUser delivered", { bytes: utf8ByteLength(request.message) });
      return outcome.result;
    }
    case "tasks.sendAttachments": {
      const request = params as McpBridgeParams<"tasks.sendAttachments">;
      return await deps.pending.run("send", connectionId, async () => {
        const confirmAttachments = deps.confirmAttachments;
        if (!confirmAttachments) {
          fail("unavailable", "This Orvlet cannot receive attachments for tasks.");
        }
        const target = await resolveScopedTask(deps, request.taskId, request.workspace, signal);
        if (target.task.remote) {
          fail("refused", "Staged attachments can only be sent to tasks in local projects.");
        }
        const initialResolved = await deps.attachments.validateForSend(request.attachments, request.ownerId);
        await deps.confirmOnce(
          (confirmSignal) =>
            confirmAttachments(
              target.windowId,
              {
                client,
                taskId: request.taskId,
                taskTitle: target.task.title,
                projectName: target.task.project,
                text: request.message ?? "",
                attachments: initialResolved.map((item) => ({
                  fileName: item.fileName,
                  mime: item.mime,
                  bytes: item.bytes,
                })),
              },
              confirmSignal,
            ),
          signal,
          {
            unanswered: "Nobody confirmed sending the attachments in Orvlet. Nothing was sent.",
            declined: "The user did not send the attachments in Orvlet. Nothing was sent.",
          },
        );
        // Re-verify files on disk after confirmation and atomically lock them before relaying.
        const verified: McpBridgeResolvedAttachment[] = await deps.attachments.validateForSend(
          request.attachments,
          request.ownerId,
        );
        const ids = verified.map((item) => item.attachmentId);
        deps.attachments.beginSendClaim(ids, request.ownerId);
        try {
          const outcome = await deps.relay.ask(
            target.windowId,
            "tasks.sendAttachments",
            {
              taskId: request.taskId,
              workspace: target.task.workspace,
              text: request.message ?? "",
              attachments: verified,
            },
            signal,
          );
          if (!outcome.ok) {
            deps.attachments.releaseSendClaim(ids);
            throw new McpBridgeRequestError(outcome.error);
          }
          deps.attachments.finalizeSendClaim(ids);
          deps.log("[mcp-bridge] attachments sent", { count: verified.length });
          return outcome.result;
        } catch (error) {
          deps.attachments.releaseSendClaim(ids);
          throw error;
        }
      });
    }
  }
}
