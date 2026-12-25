import { z } from "zod";
import { orvletTaskModeSchema } from "./orvlet-task-mode-schema.js";

const taskIdSchema = z.string().trim().min(1).max(512);
const messageIdSchema = z.string().trim().min(1).max(256);

export const APP_CONTROL_CROSS_SESSION_MESSAGE_LIMIT = 8_000;
export const APP_CONTROL_CROSS_SESSION_INBOX_LIMIT = 50;
export const APP_CONTROL_WAIT_TASK_IDLE_MAX_MS = 20_000;

export const crossSessionInboundPolicySchema = z.enum(["accept", "hold", "refuse"]);
export type CrossSessionInboundPolicy = z.infer<typeof crossSessionInboundPolicySchema>;

export const crossSessionPendingMessageSchema = z
  .object({
    messageId: messageIdSchema,
    fromTaskId: taskIdSchema,
    fromTaskTitle: z.string().max(200).optional(),
    content: z.string().min(1).max(APP_CONTROL_CROSS_SESSION_MESSAGE_LIMIT),
    createdAt: z.number().int().nonnegative(),
  })
  .strict();
export type CrossSessionPendingMessage = z.infer<typeof crossSessionPendingMessageSchema>;

/** Additive operations for independent tasks; ordinary child-worker tools stay separately scoped. */
export const appControlCrossSessionOperationSchemas = [
  z
    .object({
      kind: z.literal("message_task"),
      taskId: taskIdSchema,
      messageId: messageIdSchema,
      message: z.string().trim().min(1).max(APP_CONTROL_CROSS_SESSION_MESSAGE_LIMIT),
    })
    .strict(),
  z.object({ kind: z.literal("set_inbound_message_policy"), policy: crossSessionInboundPolicySchema }).strict(),
  z.object({ kind: z.literal("list_pending_messages") }).strict(),
  z
    .object({
      kind: z.literal("resolve_pending_message"),
      messageId: messageIdSchema,
      fromTaskId: taskIdSchema,
      messagePreview: z.string().min(1).max(APP_CONTROL_CROSS_SESSION_MESSAGE_LIMIT),
      decision: z.enum(["accept", "refuse"]),
    })
    .strict(),
  z
    .object({
      kind: z.literal("wait_task_idle"),
      taskId: taskIdSchema,
      timeoutMs: z.number().int().min(1_000).max(APP_CONTROL_WAIT_TASK_IDLE_MAX_MS).optional(),
    })
    .strict(),
  z.object({ kind: z.literal("interrupt_task"), taskId: taskIdSchema }).strict(),
  z
    .object({
      kind: z.literal("search_tasks"),
      query: z.string().trim().min(1).max(200),
      includeArchived: z.boolean().optional(),
      limit: z.number().int().min(1).max(50).optional(),
    })
    .strict(),
  // Row 3176 (specs/app-control-tools.md, "Task-control tools"): at least one of model or mode is
  // enforced by the tool's input schema; a change that names nothing never reaches this operation.
  z
    .object({
      kind: z.literal("set_task_config"),
      taskId: taskIdSchema,
      model: z
        .object({
          providerId: z.string().trim().min(1).max(256),
          modelId: z.string().trim().min(1).max(512),
          reasoningLevel: z.string().trim().min(1).max(64).optional(),
        })
        .strict()
        .optional(),
      mode: orvletTaskModeSchema.optional(),
    })
    .strict(),
] as const;

export const appControlCrossSessionOperationSchema = z.discriminatedUnion(
  "kind",
  appControlCrossSessionOperationSchemas,
);
export type CrossSessionAppControlOperation = z.infer<typeof appControlCrossSessionOperationSchema>;
