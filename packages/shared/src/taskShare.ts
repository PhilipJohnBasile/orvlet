// Read-only task links (specs/task-share-read-only-link-row3152.md): the scope Main owns, the
// projection a window reports to Main's loopback listener, and the validated request/answer pair.
// Runtime-validated on both sides of every boundary.
import { z } from "zod";
import {
  REMOTE_CONTROL_MAX_ROWS,
  REMOTE_CONTROL_MAX_TEXT_CHARS,
  REMOTE_CONTROL_MAX_TITLE_CHARS,
  REMOTE_CONTROL_MAX_WORKSPACE_CHARS,
  remoteConversationItemSchema,
  remoteStartTargetProblem,
} from "./remoteControl.js";

export const TASK_SHARE_MAX_ATTACHMENTS = 20;
export const TASK_SHARE_MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;
export const TASK_SHARE_MAX_FILE_NAME_CHARS = 200;
export const TASK_SHARE_MAX_ROWS = REMOTE_CONTROL_MAX_ROWS;
export const TASK_SHARE_MAX_TEXT_CHARS = REMOTE_CONTROL_MAX_TEXT_CHARS;
export const TASK_SHARE_MAX_TITLE_CHARS = REMOTE_CONTROL_MAX_TITLE_CHARS;
/** The attachment MIME types a reader may download; anything else is an opaque octet-stream. */
export const TASK_SHARE_ATTACHMENT_MIME_ALLOWLIST: readonly string[] = [
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "text/plain",
  "application/pdf",
];

const idSchema = z.string().min(1).max(512).regex(/^[^\u0000]+$/u);
export const attachmentIdSchema = z.string().regex(/^r[0-9]{1,12}-[0-9]{1,4}$/u);

/** Stateless continuation; any owner content sequence change requires an explicit restart. */
export const taskShareCursorSchema = z.object({
  epoch: z.string().min(1).max(512), revision: z.number().int().nonnegative(), seq: z.number().int().nonnegative(),
  upperRowId: z.number().int().nonnegative(), rowId: z.number().int().nonnegative(),
  textOffset: z.number().int().nonnegative(), attachmentOffset: z.number().int().nonnegative(),
}).strict();
export type TaskShareCursor = z.infer<typeof taskShareCursorSchema>;
export const TASK_SHARE_CHUNK_BYTES = 512 * 1024;

/** The exact task a link names: workspace key, remote flag and task id. */
export const taskShareScopeSchema = z
  .object({
    workspace: z.string().min(1).max(REMOTE_CONTROL_MAX_WORKSPACE_CHARS).regex(/^[^\u0000]+$/u),
    remote: z.boolean(),
    remoteSessionId: idSchema.optional(),
    taskId: idSchema,
  })
  .strict()
  .superRefine((value, context) => {
    const problem = remoteStartTargetProblem({ workspace: value.workspace, remote: value.remote });
    if (problem)
      context.addIssue({ code: z.ZodIssueCode.custom, path: ["workspace"], message: problem });
  });
export type TaskShareScope = z.infer<typeof taskShareScopeSchema>;

/** Renderer → Main: create the link for one open task after the owner's explicit consent. */
export const taskShareCreateInputSchema = taskShareScopeSchema
  .extend({ title: z.string().trim().min(1).max(TASK_SHARE_MAX_TITLE_CHARS) })
  .strict();
export type TaskShareCreateInput = z.infer<typeof taskShareCreateInputSchema>;

/** How a reader's allowed copy was obtained; never a path or local artifact reference. */
export const taskShareAttachmentProvenanceSchema = z.enum(["stored", "recovered-legacy"]);
export type TaskShareAttachmentProvenance = z.infer<typeof taskShareAttachmentProvenanceSchema>;

/**
 * One attachment a reader may download; no reference or path to the local file. An unavailable
 * descriptor is shown honestly without a link. Unknown size stays absent, never zero.
 */
export const taskShareAttachmentSchema = z
  .object({
    id: attachmentIdSchema,
    fileName: z.string().min(1).max(TASK_SHARE_MAX_FILE_NAME_CHARS),
    mime: z.string().min(1).max(200),
    bytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
    available: z.boolean().optional(),
    provenance: taskShareAttachmentProvenanceSchema.optional(),
    prepared: z.boolean().optional(),
  })
  .strict();
export type TaskShareAttachment = z.infer<typeof taskShareAttachmentSchema>;

/** What the task's window reports for a link: the redacted transcript and allowed attachments. */
export const taskShareSnapshotSchema = z
  .object({
    taskId: idSchema,
    title: z.string().min(1).max(TASK_SHARE_MAX_TITLE_CHARS),
    takenAt: z.number().int().nonnegative(),
    items: z.array(remoteConversationItemSchema).max(TASK_SHARE_MAX_ROWS),
    olderItemsOmitted: z.boolean(),
    cursor: taskShareCursorSchema.optional(),
    nextCursor: taskShareCursorSchema.nullable().optional(),
    attachments: z.array(taskShareAttachmentSchema).max(TASK_SHARE_MAX_ATTACHMENTS),
  })
  .strict();
export type TaskShareSnapshot = z.infer<typeof taskShareSnapshotSchema>;

/** Main → Renderer: read the current projection, or one attachment's bytes, for one share. */
export const taskShareReadRequestSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("snapshot"),
      cursor: taskShareCursorSchema.optional(),
      requestId: idSchema,
      shareId: idSchema,
      scope: taskShareScopeSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("attachment"),
      requestId: idSchema,
      shareId: idSchema,
      scope: taskShareScopeSchema,
      attachmentId: attachmentIdSchema,
      cursor: taskShareCursorSchema.optional(),
      offset: z.number().int().nonnegative().optional(),
      binding: z.string().max(512).optional(),
    })
    .strict(),
]);
export type TaskShareReadRequest = z.infer<typeof taskShareReadRequestSchema>;

export const taskShareOutcomeSchema = z.enum(["done", "unavailable", "failed"]);
export type TaskShareOutcome = z.infer<typeof taskShareOutcomeSchema>;

/** Renderer → Main: the answer to a read. Bytes travel base64 so the boundary stays JSON. */
export const taskShareReadResultSchema = z
  .object({
    requestId: idSchema,
    outcome: taskShareOutcomeSchema,
    message: z.string().max(300).optional(),
    snapshot: taskShareSnapshotSchema.optional(),
    bytesBase64: z
      .string()
      .max(Math.ceil(TASK_SHARE_MAX_ATTACHMENT_BYTES / 3) * 4)
      .optional(),
    totalBytes: z.number().int().nonnegative().optional(),
    binding: z.string().max(512).optional(),
    nextOffset: z.number().int().nonnegative().nullable().optional(),
    mime: z.string().max(200).optional(),
    fileName: z.string().max(TASK_SHARE_MAX_FILE_NAME_CHARS).optional(),
  })
  .strict();
export type TaskShareReadResult = z.infer<typeof taskShareReadResultSchema>;

/** One enabled link, as the owner's task sheet reads it. The capability URL stays in Main memory. */
export const taskShareViewSchema = z
  .object({
    id: idSchema,
    taskId: idSchema,
    title: z.string().max(TASK_SHARE_MAX_TITLE_CHARS),
    workspace: z.string().max(REMOTE_CONTROL_MAX_WORKSPACE_CHARS),
    remote: z.boolean(),
    remoteSessionId: idSchema.optional(),
    url: z.string().max(2_048),
    createdAt: z.number().int().nonnegative(),
  })
  .strict();
export type TaskShareView = z.infer<typeof taskShareViewSchema>;

export const taskShareStateSchema = z
  .object({ shares: z.array(taskShareViewSchema).max(20) })
  .strict();
export type TaskShareState = z.infer<typeof taskShareStateSchema>;

/** The MIME a reader may receive for an attachment, or the opaque download type. */
export function taskShareAttachmentMime(mime: string): string {
  const normalized = mime.split(";")[0]?.trim().toLowerCase() ?? "";
  return TASK_SHARE_ATTACHMENT_MIME_ALLOWLIST.includes(normalized)
    ? normalized
    : "application/octet-stream";
}

/** `Content-Disposition` value for a file name; never a path and never header syntax. */
export function taskShareContentDisposition(fileName: string): string {
  const cleaned =
    fileName
      .replace(/[\u0000-\u001f\u007f/\\"]/gu, "_")
      .trim()
      .slice(0, TASK_SHARE_MAX_FILE_NAME_CHARS) || "attachment";
  return `attachment; filename="${cleaned.replace(/[^\x20-\x7e]/gu, "_")}"; filename*=UTF-8''${encodeURIComponent(cleaned)}`;
}

