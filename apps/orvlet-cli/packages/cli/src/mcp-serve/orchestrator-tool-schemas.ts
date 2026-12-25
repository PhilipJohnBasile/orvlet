// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Zod validation schemas and bridge dispatcher for WS-2A orchestrator MCP tools
// (specs/mcp-server-mode.md). Split from orchestrator-tools.ts to keep modules compact.
import {
  MCP_BRIDGE_ATTACHMENT_INLINE_MAX_BYTES,
  MCP_BRIDGE_ATTACHMENT_MAX_BYTES,
  MCP_BRIDGE_ATTACHMENT_MAX_MESSAGE_CHARS,
  MCP_BRIDGE_ATTACHMENT_MAX_MIME_CHARS,
  MCP_BRIDGE_ATTACHMENT_MAX_NAME_CHARS,
  MCP_BRIDGE_MAX_ATTACHMENTS_PER_SEND,
  MCP_BRIDGE_SEND_TO_USER_MAX_BYTES,
  MCP_BRIDGE_TASK_QUEUE_EDIT_MAX_CHARS,
  mcpBridgeAttachmentIdSchema,
  mcpBridgeParamsSchemas,
  normalizeAttachmentMimeType,
  sanitizeAttachmentFileName,
  utf8ByteLength,
  type McpBridgeClientInfo,
  type McpBridgeMethod,
  type McpBridgeParams,
  type McpBridgeResult,
} from "@orvlet/shared/mcp-bridge";
import { z } from "zod";
import { McpBridgeClientError } from "./bridge-client.js";
import type { ProjectToolResult } from "./project-tools.js";
import { describeTask } from "./task-view.js";

export const BACKGROUND_WAIT_MAX_TASK_IDS = 20;
export const BACKGROUND_WAIT_MAX_TIMEOUT_SECONDS = 120;
export const BACKGROUND_WAIT_DEFAULT_TIMEOUT_SECONDS = 30;
const BACKGROUND_WAIT_POLL_MS = 2_000;

export interface BackgroundWaitResult {
  readonly waiting: boolean;
  readonly matched: readonly string[];
  readonly unmatched: readonly string[];
  readonly settled: readonly Record<string, unknown>[];
  readonly pending: readonly { readonly task_id: string; readonly title: string; readonly status: string }[];
  readonly timed_out: boolean;
}

export type BackgroundWaitHandler = (input: {
  readonly taskIds: readonly string[];
  readonly waiting: boolean;
  readonly timeoutSeconds: number;
  readonly callerTaskId?: string;
  readonly client: McpBridgeClientInfo;
}) => Promise<BackgroundWaitResult>;

type Bridge = <M extends McpBridgeMethod>(
  method: M,
  params: McpBridgeParams<M>,
  client: McpBridgeClientInfo,
) => Promise<McpBridgeResult<M>>;

export interface OrchestratorToolContext {
  ownerId: string;
  defaultTaskId?: string;
  defaultWorkspace?: string;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  backgroundWait?: BackgroundWaitHandler;
}

const attachmentNameZod = z
  .string()
  .min(1)
  .max(MCP_BRIDGE_ATTACHMENT_MAX_NAME_CHARS)
  .refine((v) => sanitizeAttachmentFileName(v) !== null, { message: "Invalid attachment file name." });

const attachmentMimeZod = z
  .string()
  .min(3)
  .max(MCP_BRIDGE_ATTACHMENT_MAX_MIME_CHARS)
  .refine((v) => normalizeAttachmentMimeType(v) !== null, { message: "Unsupported or invalid MIME type." });

export const orchestratorInputSchemas = {
  send_to_user: z
    .object({
      task_id: z.string().trim().min(1).max(512).optional(),
      workspace: z.string().trim().min(1).max(4096).optional(),
      message: z
        .string()
        .min(1)
        .max(MCP_BRIDGE_SEND_TO_USER_MAX_BYTES)
        .superRefine((value, ctx) => {
          if (value.trim().length === 0) ctx.addIssue({ code: "custom", message: "message must not be blank." });
          if (utf8ByteLength(value) > MCP_BRIDGE_SEND_TO_USER_MAX_BYTES) {
            ctx.addIssue({ code: "custom", message: "message exceeds the 64 KiB UTF-8 byte limit." });
          }
        }),
    })
    .strict(),
  attachment_prepare_upload: z
    .object({
      name: attachmentNameZod,
      mime_type: attachmentMimeZod,
      size_bytes: z.number().int().min(1).max(MCP_BRIDGE_ATTACHMENT_MAX_BYTES),
      type: z.enum(["image", "file"]).optional(),
      content_base64: z.string().max(Math.ceil((MCP_BRIDGE_ATTACHMENT_INLINE_MAX_BYTES * 4) / 3) + 16).optional(),
    })
    .strict()
    .superRefine((value, ctx) => {
      const mime = normalizeAttachmentMimeType(value.mime_type);
      if (mime && value.type === "image" && !mime.startsWith("image/")) {
        ctx.addIssue({ code: "custom", path: ["type"], message: 'type "image" requires an image/* mime_type.' });
      }
      if (value.content_base64 !== undefined && value.size_bytes > MCP_BRIDGE_ATTACHMENT_INLINE_MAX_BYTES) {
        ctx.addIssue({ code: "custom", path: ["content_base64"], message: "Inline content_base64 is limited to 512 KiB." });
      }
    }),
  attachment_discard: z.object({ attachment_id: mcpBridgeAttachmentIdSchema }).strict(),
  send_task_attachments: z
    .object({
      task_id: z.string().trim().min(1).max(512).optional(),
      workspace: z.string().trim().min(1).max(4096).optional(),
      message: z.string().max(MCP_BRIDGE_ATTACHMENT_MAX_MESSAGE_CHARS).optional(),
      attachments: z
        .array(
          z
            .object({
              attachment_id: mcpBridgeAttachmentIdSchema,
              name: attachmentNameZod.optional(),
              mime_type: attachmentMimeZod.optional(),
            })
            .strict(),
        )
        .min(1)
        .max(MCP_BRIDGE_MAX_ATTACHMENTS_PER_SEND)
        .superRefine((items, ctx) => {
          const seen = new Set<string>();
          for (const item of items) {
            if (seen.has(item.attachment_id)) {
              ctx.addIssue({ code: "custom", message: `Duplicate attachment_id: ${item.attachment_id}` });
              return;
            }
            seen.add(item.attachment_id);
          }
        }),
    })
    .strict(),
  edit_task_queue_item: z
    .object({
      task_id: z.string().trim().min(1).max(512),
      queue_item_id: z.string().trim().min(1).max(256),
      text: z.string().trim().min(1).max(MCP_BRIDGE_TASK_QUEUE_EDIT_MAX_CHARS),
    })
    .strict(),
  reorder_task_queue_item: z
    .object({
      task_id: z.string().trim().min(1).max(512),
      queue_item_id: z.string().trim().min(1).max(256),
      before_queue_item_id: z.string().trim().min(1).max(256).nullable(),
    })
    .strict()
    .superRefine((value, ctx) => {
      if (value.before_queue_item_id !== null && value.before_queue_item_id === value.queue_item_id) {
        ctx.addIssue({
          code: "custom",
          path: ["before_queue_item_id"],
          message: "before_queue_item_id cannot equal queue_item_id.",
        });
      }
    }),
  promote_task_queue_item_to_steer: z
    .object({
      task_id: z.string().trim().min(1).max(512),
      queue_item_id: z.string().trim().min(1).max(256),
    })
    .strict(),
  background_wait: z
    .object({
      task_ids: z
        .array(z.string().trim().min(1).max(512))
        .min(1)
        .max(BACKGROUND_WAIT_MAX_TASK_IDS)
        .superRefine((ids, ctx) => {
          const seen = new Set<string>();
          for (const id of ids) {
            if (seen.has(id)) {
              ctx.addIssue({ code: "custom", message: `Duplicate task_id: ${id}` });
              return;
            }
            seen.add(id);
          }
        }),
      waiting: z.boolean().default(true),
      timeout_seconds: z
        .number()
        .int()
        .min(0)
        .max(BACKGROUND_WAIT_MAX_TIMEOUT_SECONDS)
        .default(BACKGROUND_WAIT_DEFAULT_TIMEOUT_SECONDS),
    })
    .strict(),
} as const;

export type OrchestratorToolName = keyof typeof orchestratorInputSchemas;

export function isOrchestratorToolName(name: string): name is OrchestratorToolName {
  return Object.hasOwn(orchestratorInputSchemas, name);
}

export async function runOrchestratorTool(
  name: OrchestratorToolName,
  input: unknown,
  client: McpBridgeClientInfo,
  bridge: Bridge,
  context: OrchestratorToolContext,
): Promise<ProjectToolResult> {
  switch (name) {
    case "send_to_user": {
      const args = input as z.infer<(typeof orchestratorInputSchemas)["send_to_user"]>;
      const taskId = args.task_id ?? context.defaultTaskId;
      if (!taskId) return { error: "Pass task_id (or start orvlet mcp serve with --task-id)." };
      const workspace = args.workspace ?? context.defaultWorkspace;
      const result = await bridge(
        "tasks.sendToUser",
        mcpBridgeParamsSchemas["tasks.sendToUser"].parse({
          taskId,
          ...(workspace ? { workspace } : {}),
          message: args.message,
        }),
        client,
      );
      return {
        value: {
          task_id: result.taskId,
          workspace: result.workspace,
          message_id: result.messageId,
          delivered: result.delivered,
          sentMessage: result.sentMessage,
          message: result.message,
        },
      };
    }
    case "attachment_prepare_upload": {
      const args = input as z.infer<(typeof orchestratorInputSchemas)["attachment_prepare_upload"]>;
      const result = await bridge(
        "attachments.prepareUpload",
        mcpBridgeParamsSchemas["attachments.prepareUpload"].parse({
          ownerId: context.ownerId,
          name: args.name,
          mimeType: args.mime_type,
          sizeBytes: args.size_bytes,
          ...(args.type !== undefined ? { type: args.type } : {}),
          ...(args.content_base64 !== undefined ? { contentBase64: args.content_base64 } : {}),
        }),
        client,
      );
      return {
        value: {
          attachment_id: result.attachmentId,
          upload_path: result.uploadPath,
          name: result.name,
          mime_type: result.mimeType,
          size_bytes: result.sizeBytes,
          type: result.type,
          expires_at: result.expiresAt,
          uploaded: result.uploaded,
        },
      };
    }
    case "attachment_discard": {
      const args = input as z.infer<(typeof orchestratorInputSchemas)["attachment_discard"]>;
      const result = await bridge(
        "attachments.discard",
        mcpBridgeParamsSchemas["attachments.discard"].parse({
          ownerId: context.ownerId,
          attachmentId: args.attachment_id,
        }),
        client,
      );
      return { value: { attachment_id: result.attachmentId, discarded: result.discarded } };
    }
    case "send_task_attachments": {
      const args = input as z.infer<(typeof orchestratorInputSchemas)["send_task_attachments"]>;
      const taskId = args.task_id ?? context.defaultTaskId;
      if (!taskId) return { error: "Pass task_id (or start orvlet mcp serve with --task-id)." };
      const workspace = args.workspace ?? context.defaultWorkspace;
      const result = await bridge(
        "tasks.sendAttachments",
        mcpBridgeParamsSchemas["tasks.sendAttachments"].parse({
          ownerId: context.ownerId,
          taskId,
          ...(workspace ? { workspace } : {}),
          ...(args.message !== undefined ? { message: args.message } : {}),
          attachments: args.attachments.map((item) => ({
            attachmentId: item.attachment_id,
            ...(item.name !== undefined ? { name: item.name } : {}),
            ...(item.mime_type !== undefined ? { mimeType: item.mime_type } : {}),
          })),
        }),
        client,
      );
      return {
        value: {
          task_id: result.taskId,
          workspace: result.workspace,
          attachment_ids: result.attachmentIds,
          sent: result.sent,
        },
      };
    }
    case "edit_task_queue_item": {
      const args = input as z.infer<(typeof orchestratorInputSchemas)["edit_task_queue_item"]>;
      return {
        value: await bridge(
          "tasks.queue",
          { taskId: args.task_id, action: "edit", queueItemId: args.queue_item_id, text: args.text },
          client,
        ),
      };
    }
    case "reorder_task_queue_item": {
      const args = input as z.infer<(typeof orchestratorInputSchemas)["reorder_task_queue_item"]>;
      return {
        value: await bridge(
          "tasks.queue",
          {
            taskId: args.task_id,
            action: "reorder",
            queueItemId: args.queue_item_id,
            beforeQueueItemId: args.before_queue_item_id,
          },
          client,
        ),
      };
    }
    case "promote_task_queue_item_to_steer": {
      const args = input as z.infer<(typeof orchestratorInputSchemas)["promote_task_queue_item_to_steer"]>;
      return {
        value: await bridge(
          "tasks.queue",
          { taskId: args.task_id, action: "promote_to_steer", queueItemId: args.queue_item_id },
          client,
        ),
      };
    }
    case "background_wait": {
      const args = input as z.infer<(typeof orchestratorInputSchemas)["background_wait"]>;
      if (context.backgroundWait) {
        return {
          value: await context.backgroundWait({
            taskIds: args.task_ids,
            waiting: args.waiting,
            timeoutSeconds: args.timeout_seconds,
            ...(context.defaultTaskId ? { callerTaskId: context.defaultTaskId } : {}),
            client,
          }),
        };
      }
      const sleep = context.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
      const now = context.now ?? Date.now;
      const deadline = now() + args.timeout_seconds * 1_000;
      const matched: string[] = [];
      const unmatched: string[] = [];
      const settledMap = new Map<string, Record<string, unknown>>();
      const pendingMap = new Map<string, { task_id: string; title: string; status: string }>();

      const pollIds = async (ids: readonly string[], firstPass: boolean): Promise<void> => {
        for (const taskId of ids) {
          try {
            const { task } = await bridge("tasks.read", { taskId }, client);
            if (firstPass) matched.push(taskId);
            if (task.status === "running") {
              pendingMap.set(taskId, { task_id: task.taskId, title: task.title, status: task.status });
            } else {
              pendingMap.delete(taskId);
              settledMap.set(taskId, describeTask(task));
            }
          } catch (error) {
            if (error instanceof McpBridgeClientError && error.code === "not_found") {
              if (firstPass) unmatched.push(taskId);
              pendingMap.delete(taskId);
              continue;
            }
            throw error;
          }
        }
      };

      await pollIds(args.task_ids, true);
      while (args.waiting && pendingMap.size > 0 && now() + BACKGROUND_WAIT_POLL_MS <= deadline) {
        await sleep(BACKGROUND_WAIT_POLL_MS);
        await pollIds([...pendingMap.keys()], false);
      }

      return {
        value: {
          waiting: args.waiting,
          matched,
          unmatched,
          settled: [...settledMap.values()],
          pending: [...pendingMap.values()],
          timed_out: args.waiting && pendingMap.size > 0,
        } satisfies BackgroundWaitResult,
      };
    }
  }
}
