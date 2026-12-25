// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Runtime-validated MCP bridge schemas for WS-2A orchestrator extensions (specs/mcp-server-mode.md):
// mid-turn verbatim Markdown delivery (`tasks.sendToUser`) and staged attachment upload/discard/send
// (`attachments.prepareUpload`, `attachments.discard`, `tasks.sendAttachments`). Pure & Electron-free.
import { z } from "zod";

/** Maximum UTF-8 byte size for a verbatim `send_to_user` Markdown message (64 KiB). */
export const MCP_BRIDGE_SEND_TO_USER_MAX_BYTES = 65_536;
/** Maximum size of a single staged attachment (16 MiB). */
export const MCP_BRIDGE_ATTACHMENT_MAX_BYTES = 16 * 1024 * 1024;
/** Maximum decoded size of an inline base64 payload in `attachments.prepareUpload` (512 KiB). */
export const MCP_BRIDGE_ATTACHMENT_INLINE_MAX_BYTES = 512 * 1024;
/** Maximum number of staged attachments sent in one `tasks.sendAttachments` call. */
export const MCP_BRIDGE_MAX_ATTACHMENTS_PER_SEND = 8;
/** Maximum combined byte size of all attachments in one `tasks.sendAttachments` call (64 MiB). */
export const MCP_BRIDGE_MAX_ATTACHMENTS_TOTAL_BYTES = 64 * 1024 * 1024;
export const MCP_BRIDGE_ATTACHMENT_MAX_NAME_CHARS = 200;
export const MCP_BRIDGE_ATTACHMENT_MAX_MIME_CHARS = 200;
/** Pending staged uploads expire after 1 hour if unclaimed. */
export const MCP_BRIDGE_ATTACHMENT_PENDING_TTL_MS = 60 * 60 * 1000;
export const MCP_BRIDGE_ATTACHMENT_MAX_MESSAGE_CHARS = 20_000;

const idSchema = z.string().trim().min(1).max(512);
const workspaceKeySchema = z.string().trim().min(1).max(4096);
export const mcpBridgeAttachmentIdSchema = z.string().regex(/^[0-9a-f-]{16,64}$/u, "Invalid attachment id.");
export const mcpBridgeOwnerIdSchema = z.string().regex(/^[0-9A-Za-z_-]{8,128}$/u, "Invalid session owner id.");

const BLOCKED_ATTACHMENT_MIME_TYPES = new Set([
  "application/x-msdownload",
  "application/x-executable",
  "application/x-dosexec",
  "application/x-mach-binary",
  "application/x-sharedlib",
  "application/x-msdos-program",
  "application/x-sh",
  "application/x-bat",
]);

const MIME_PATTERN = /^[a-z0-9][a-z0-9.+-]{0,63}\/[a-z0-9][a-z0-9.+-]{0,127}$/u;
const textEncoder = new TextEncoder();

export function utf8ByteLength(text: string): number {
  return textEncoder.encode(text).byteLength;
}

/** Strict attachment basename validation: rejects paths, traversal, and control characters. */
export function sanitizeAttachmentFileName(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "." || trimmed === ".." || trimmed.length > MCP_BRIDGE_ATTACHMENT_MAX_NAME_CHARS) {
    return null;
  }
  if (trimmed.includes("/") || trimmed.includes("\\") || /[\u0000-\u001f\u007f]/u.test(trimmed)) {
    return null;
  }
  return trimmed;
}

/** Validates MIME syntax and blocks executable binary MIME types. */
export function normalizeAttachmentMimeType(raw: string): string | null {
  const normalized = raw.trim().toLowerCase().split(";", 1)[0]?.trim() ?? "";
  if (!normalized || normalized.length > MCP_BRIDGE_ATTACHMENT_MAX_MIME_CHARS) return null;
  if (!MIME_PATTERN.test(normalized) || BLOCKED_ATTACHMENT_MIME_TYPES.has(normalized)) return null;
  return normalized;
}

export function inferAttachmentKind(mimeType: string): "image" | "file" {
  return mimeType.startsWith("image/") ? "image" : "file";
}

export const mcpBridgeAttachmentKindSchema = z.enum(["image", "file"]);
export type McpBridgeAttachmentKind = z.infer<typeof mcpBridgeAttachmentKindSchema>;

const attachmentNameSchema = z
  .string()
  .min(1)
  .max(MCP_BRIDGE_ATTACHMENT_MAX_NAME_CHARS)
  .refine((value) => sanitizeAttachmentFileName(value) !== null, {
    message: "Attachment name must be a plain file name without path separators or control characters.",
  });

const attachmentMimeSchema = z
  .string()
  .min(3)
  .max(MCP_BRIDGE_ATTACHMENT_MAX_MIME_CHARS)
  .refine((value) => normalizeAttachmentMimeType(value) !== null, {
    message: "Unsupported or invalid attachment MIME type.",
  });

export const mcpBridgeSendToUserParamsSchema = z
  .object({
    taskId: idSchema,
    workspace: workspaceKeySchema.optional(),
    message: z
      .string()
      .min(1)
      .max(MCP_BRIDGE_SEND_TO_USER_MAX_BYTES)
      .superRefine((value, ctx) => {
        if (value.trim().length === 0) {
          ctx.addIssue({ code: "custom", message: "Message must not be blank." });
        }
        if (utf8ByteLength(value) > MCP_BRIDGE_SEND_TO_USER_MAX_BYTES) {
          ctx.addIssue({
            code: "custom",
            message: `Message exceeds the ${MCP_BRIDGE_SEND_TO_USER_MAX_BYTES.toLocaleString("en-US")}-byte limit.`,
          });
        }
      }),
    senderName: z.string().max(100).optional(),
  })
  .strict();

export const mcpBridgeSendToUserResultSchema = z
  .object({
    taskId: idSchema,
    workspace: workspaceKeySchema,
    messageId: idSchema,
    delivered: z.literal(true),
    sentMessage: z.string().max(MCP_BRIDGE_SEND_TO_USER_MAX_BYTES),
    message: z.string().max(200),
  })
  .strict();

export const mcpBridgeAttachmentPrepareParamsSchema = z
  .object({
    ownerId: mcpBridgeOwnerIdSchema,
    name: attachmentNameSchema,
    mimeType: attachmentMimeSchema,
    sizeBytes: z.number().int().min(1).max(MCP_BRIDGE_ATTACHMENT_MAX_BYTES),
    type: mcpBridgeAttachmentKindSchema.optional(),
    contentBase64: z.string().max(Math.ceil((MCP_BRIDGE_ATTACHMENT_INLINE_MAX_BYTES * 4) / 3) + 16).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const normalized = normalizeAttachmentMimeType(value.mimeType);
    if (normalized && value.type === "image" && !normalized.startsWith("image/")) {
      ctx.addIssue({
        code: "custom",
        path: ["type"],
        message: 'Attachment type "image" requires an image/* MIME type.',
      });
    }
    if (value.contentBase64 !== undefined && value.sizeBytes > MCP_BRIDGE_ATTACHMENT_INLINE_MAX_BYTES) {
      ctx.addIssue({
        code: "custom",
        path: ["contentBase64"],
        message: `Inline contentBase64 is limited to ${MCP_BRIDGE_ATTACHMENT_INLINE_MAX_BYTES.toLocaleString("en-US")} bytes; omit it and write bytes to uploadPath for larger files.`,
      });
    }
  });

export const mcpBridgeAttachmentPrepareResultSchema = z
  .object({
    attachmentId: mcpBridgeAttachmentIdSchema,
    uploadPath: z.string().min(1).max(4096),
    name: z.string().min(1).max(MCP_BRIDGE_ATTACHMENT_MAX_NAME_CHARS),
    mimeType: z.string().min(3).max(MCP_BRIDGE_ATTACHMENT_MAX_MIME_CHARS),
    sizeBytes: z.number().int().min(1).max(MCP_BRIDGE_ATTACHMENT_MAX_BYTES),
    type: mcpBridgeAttachmentKindSchema,
    expiresAt: z.number().int().positive(),
    uploaded: z.boolean(),
  })
  .strict();

export const mcpBridgeAttachmentDiscardParamsSchema = z
  .object({
    ownerId: mcpBridgeOwnerIdSchema,
    attachmentId: mcpBridgeAttachmentIdSchema,
  })
  .strict();

export const mcpBridgeAttachmentDiscardResultSchema = z
  .object({
    attachmentId: mcpBridgeAttachmentIdSchema,
    discarded: z.literal(true),
  })
  .strict();

export const mcpBridgeSendAttachmentRefSchema = z
  .object({
    attachmentId: mcpBridgeAttachmentIdSchema,
    name: attachmentNameSchema.optional(),
    mimeType: attachmentMimeSchema.optional(),
  })
  .strict();

export const mcpBridgeSendAttachmentsParamsSchema = z
  .object({
    ownerId: mcpBridgeOwnerIdSchema,
    taskId: idSchema,
    workspace: workspaceKeySchema.optional(),
    message: z.string().max(MCP_BRIDGE_ATTACHMENT_MAX_MESSAGE_CHARS).optional(),
    attachments: z
      .array(mcpBridgeSendAttachmentRefSchema)
      .min(1)
      .max(MCP_BRIDGE_MAX_ATTACHMENTS_PER_SEND)
      .superRefine((items, ctx) => {
        const seen = new Set<string>();
        for (const item of items) {
          if (seen.has(item.attachmentId)) {
            ctx.addIssue({ code: "custom", message: `Duplicate attachmentId: ${item.attachmentId}` });
            return;
          }
          seen.add(item.attachmentId);
        }
      }),
  })
  .strict();

export const mcpBridgeSendAttachmentsResultSchema = z
  .object({
    taskId: idSchema,
    workspace: workspaceKeySchema,
    attachmentIds: z.array(mcpBridgeAttachmentIdSchema).min(1).max(MCP_BRIDGE_MAX_ATTACHMENTS_PER_SEND),
    sent: z.literal(true),
  })
  .strict();

/** Internal Main -> window payload for `tasks.sendAttachments` (paths resolved exclusively by Main). */
export const mcpBridgeResolvedAttachmentSchema = z
  .object({
    attachmentId: mcpBridgeAttachmentIdSchema,
    path: z.string().min(1).max(4096),
    fileName: z.string().min(1).max(MCP_BRIDGE_ATTACHMENT_MAX_NAME_CHARS),
    mime: z.string().min(3).max(MCP_BRIDGE_ATTACHMENT_MAX_MIME_CHARS),
    bytes: z.number().int().min(1).max(MCP_BRIDGE_ATTACHMENT_MAX_BYTES),
  })
  .strict();
export type McpBridgeResolvedAttachment = z.infer<typeof mcpBridgeResolvedAttachmentSchema>;

export const mcpBridgeWindowSendAttachmentsParamsSchema = z
  .object({
    taskId: idSchema,
    workspace: workspaceKeySchema,
    text: z.string().max(MCP_BRIDGE_ATTACHMENT_MAX_MESSAGE_CHARS),
    attachments: z.array(mcpBridgeResolvedAttachmentSchema).min(1).max(MCP_BRIDGE_MAX_ATTACHMENTS_PER_SEND),
  })
  .strict();
export type McpBridgeWindowSendAttachmentsParams = z.infer<typeof mcpBridgeWindowSendAttachmentsParamsSchema>;

export const mcpBridgeOrchestratorParamsSchemas = {
  "tasks.sendToUser": mcpBridgeSendToUserParamsSchema,
  "attachments.prepareUpload": mcpBridgeAttachmentPrepareParamsSchema,
  "attachments.discard": mcpBridgeAttachmentDiscardParamsSchema,
  "tasks.sendAttachments": mcpBridgeSendAttachmentsParamsSchema,
} as const;

export const mcpBridgeOrchestratorResultSchemas = {
  "tasks.sendToUser": mcpBridgeSendToUserResultSchema,
  "attachments.prepareUpload": mcpBridgeAttachmentPrepareResultSchema,
  "attachments.discard": mcpBridgeAttachmentDiscardResultSchema,
  "tasks.sendAttachments": mcpBridgeSendAttachmentsResultSchema,
} as const;

export type McpBridgeOrchestratorMethod = keyof typeof mcpBridgeOrchestratorParamsSchemas;

export const MCP_BRIDGE_ORCHESTRATOR_METHODS = Object.keys(
  mcpBridgeOrchestratorParamsSchemas,
) as McpBridgeOrchestratorMethod[];

export function isMcpBridgeOrchestratorMethod(method: string): method is McpBridgeOrchestratorMethod {
  return Object.hasOwn(mcpBridgeOrchestratorParamsSchemas, method);
}
