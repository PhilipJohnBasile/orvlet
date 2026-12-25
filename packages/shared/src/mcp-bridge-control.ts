// Task-control and automation bridge methods (specs/remote-mcp-access-modes.md row 3061,
// specs/mcp-server-mode.md row 3176): stop a run, change a task, and manage scheduled tasks.
// Outside-agent grants keep answering them in process after the grant's mode and scope admitted
// the call. Since row 3176 the socket may name the two task-control methods too, but only through
// Main's per-call confirmation sheet; the automations methods stay window-only.
import { z } from "zod";
import { taskWorkspaceMoveResultSchema, taskMoveRecoveryIdentitySchema } from "./task-workspace-move.js";
import { orvletTaskModeSchema } from "./orvlet-task-mode-schema.js";
import { orvletTaskTagsSchema } from "./orvlet-task-tags.js";
import { remoteTaskStatusSchema } from "./remoteControl.js";

const shortText = (max: number) => z.string().max(max);
const idSchema = z.string().min(1).max(512);
const workspaceKeySchema = z.string().trim().min(1).max(4096);

/** One task row, as the windows list it for `tasks.list` and `tasks.search`. */
export const mcpBridgeTaskSchema = z
  .object({
    taskId: idSchema,
    createdAt: z.number().int().nonnegative().optional(),
    title: shortText(200),
    project: shortText(200),
    workspace: z.string().min(1).max(4096),
    remote: z.boolean(),
    status: remoteTaskStatusSchema,
    since: z.number().int().nonnegative(),
    model: shortText(200).optional(),
    step: shortText(200).optional(),
    /** The task's worktree branch, when it has one (row 3176). */
    branch: shortText(200).optional(),
  })
  .strict();
export type McpBridgeTask = z.infer<typeof mcpBridgeTaskSchema>;

/** Stops the run a task has now (the conversation's own Stop command); nothing else changes. */
export const mcpBridgeTaskInterruptParamsSchema = z.object({ taskId: idSchema }).strict();
export const mcpBridgeTaskInterruptResultSchema = z.object({ taskId: idSchema, interrupted: z.boolean() }).strict();
/** Scheduled tasks of one project (row 3061): list them, enable or disable one, or queue a run now. */
export const mcpBridgeAutomationListParamsSchema = z.object({ workspace: workspaceKeySchema }).strict();
export const mcpBridgeAutomationListResultSchema = z
  .object({
    automations: z
      .array(z.object({ id: idSchema, title: shortText(200), schedule: shortText(200), enabled: z.boolean() }).strict())
      .max(200),
  })
  .strict();
export const mcpBridgeAutomationManageParamsSchema = z
  .object({ workspace: workspaceKeySchema, automationId: idSchema, action: z.enum(["enable", "disable", "run_now"]) })
  .strict();
export const mcpBridgeAutomationManageResultSchema = z
  .object({ automationId: idSchema, action: z.enum(["enable", "disable", "run_now"]), done: z.boolean() })
  .strict();

/** Title, pin, archive and tags of one task, through the same task service calls the task menu uses. */
export const mcpBridgeTaskUpdateParamsSchema = z
  .object({
    taskId: idSchema,
    title: z.string().trim().min(1).max(200).optional(),
    pinned: z.boolean().optional(),
    archived: z.boolean().optional(),
    // Row 3176: replaces the task's tags outright; an empty list clears them.
    tags: orvletTaskTagsSchema.optional(),
  })
  .strict()
  .refine((value) => value.title !== undefined || value.pinned !== undefined || value.archived !== undefined || value.tags !== undefined, {
    message: "Nothing to update.",
  });
/** The native sheet receives the same validated update fields as the eventual writer. */
export const mcpBridgeTaskUpdateConfirmationSchema = z.object({
  title: mcpBridgeTaskUpdateParamsSchema.shape.title,
  pinned: mcpBridgeTaskUpdateParamsSchema.shape.pinned,
  archived: mcpBridgeTaskUpdateParamsSchema.shape.archived,
  tags: mcpBridgeTaskUpdateParamsSchema.shape.tags,
}).strict();
export type McpBridgeTaskUpdateConfirmation = z.infer<typeof mcpBridgeTaskUpdateConfirmationSchema>;
export const mcpBridgeTaskUpdateResultSchema = z
  .object({ taskId: idSchema, title: z.string().max(200).optional(), pinned: z.boolean().optional(), archived: z.boolean().optional(), tags: orvletTaskTagsSchema.optional() })
  .strict();

/** Row 3176 (specs/mcp-server-mode.md "Controlling a task from another app"): the model must be one
 * `models.list` returns; `set_task_config` checks that before anything changes, and the task's own
 * service refuses a provider or model it cannot run. */
export const MCP_BRIDGE_TASK_MODES = orvletTaskModeSchema.options;
export const mcpBridgeTaskConfigModelSchema = z
  .object({
    providerId: z.string().trim().min(1).max(256),
    modelId: z.string().trim().min(1).max(512),
    reasoningLevel: z.string().trim().min(1).max(64).optional(),
  })
  .strict();
export const mcpBridgeTaskSetConfigParamsSchema = z
  .object({
    taskId: idSchema,
    model: mcpBridgeTaskConfigModelSchema.optional(),
    mode: orvletTaskModeSchema.optional(),
  })
  .strict()
  .refine((value) => value.model !== undefined || value.mode !== undefined, {
    message: "Nothing to change.",
  });
/** What the task has now, read back from the task service after the change. */
export const mcpBridgeTaskSetConfigResultSchema = z
  .object({
    taskId: idSchema,
    model: z.object({ providerId: z.string().max(256), modelId: z.string().max(512) }).strict().optional(),
    mode: orvletTaskModeSchema.optional(),
  })
  .strict();

/** Row 3176 + WS-2A (specs/mcp-server-mode.md): the composer queue.
 * `list` reads queued messages; `drain` empties up to 20 (`send` delivers via Join, `discard` deletes);
 * `edit` replaces one queued item's text (preserving attachments); `reorder` moves one item before
 * `beforeQueueItemId` (or to the end when `null`); `promote_to_steer` promotes one queued item
 * immediately as steering into the active turn. */
export const MCP_BRIDGE_TASK_QUEUE_MAX = 20;
export const MCP_BRIDGE_TASK_QUEUE_EDIT_MAX_CHARS = 20_000;
export const mcpBridgeTaskQueueActionSchema = z.enum(["list", "drain", "edit", "reorder", "promote_to_steer"]);
export type McpBridgeTaskQueueAction = z.infer<typeof mcpBridgeTaskQueueActionSchema>;
export const mcpBridgeTaskQueueParamsSchema = z
  .object({
    taskId: idSchema,
    action: mcpBridgeTaskQueueActionSchema,
    mode: z.enum(["send", "discard"]).optional(),
    queueItemId: z.string().trim().min(1).max(256).optional(),
    text: z.string().trim().min(1).max(MCP_BRIDGE_TASK_QUEUE_EDIT_MAX_CHARS).optional(),
    beforeQueueItemId: z.string().trim().min(1).max(256).nullable().optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const reject = (field: string, message: string) =>
      ctx.addIssue({ code: "custom", path: [field], message });
    if (value.action === "list") {
      if (value.mode !== undefined) reject("mode", "list does not accept mode.");
      if (value.queueItemId !== undefined) reject("queueItemId", "list does not accept queueItemId.");
      if (value.text !== undefined) reject("text", "list does not accept text.");
      if (value.beforeQueueItemId !== undefined) reject("beforeQueueItemId", "list does not accept beforeQueueItemId.");
      return;
    }
    if (value.action === "drain") {
      if (value.queueItemId !== undefined) reject("queueItemId", "drain does not accept queueItemId.");
      if (value.text !== undefined) reject("text", "drain does not accept text.");
      if (value.beforeQueueItemId !== undefined) reject("beforeQueueItemId", "drain does not accept beforeQueueItemId.");
      return;
    }
    if (value.mode !== undefined) reject("mode", `${value.action} does not accept mode.`);
    if (!value.queueItemId) reject("queueItemId", `${value.action} requires queueItemId.`);
    if (value.action === "edit") {
      if (!value.text) reject("text", "edit requires non-empty text.");
      if (value.beforeQueueItemId !== undefined) reject("beforeQueueItemId", "edit does not accept beforeQueueItemId.");
      return;
    }
    if (value.text !== undefined) reject("text", `${value.action} does not accept text.`);
    if (value.action === "reorder") {
      if (value.beforeQueueItemId === undefined) reject("beforeQueueItemId", "reorder requires beforeQueueItemId (a queueItemId or null).");
      if (value.beforeQueueItemId !== null && value.beforeQueueItemId === value.queueItemId) {
        reject("beforeQueueItemId", "beforeQueueItemId cannot equal queueItemId.");
      }
      return;
    }
    if (value.beforeQueueItemId !== undefined) {
      reject("beforeQueueItemId", "promote_to_steer does not accept beforeQueueItemId.");
    }
  });
/** One queued message, oldest first; the window caps the list like the queue panel. */
export const mcpBridgeTaskQueueItemSchema = z
  .object({
    queueItemId: z.string().max(256),
    text: z.string().max(300),
    kind: z.enum(["sendText", "sendGoalCommand", "compact"]),
  })
  .strict();
export const mcpBridgeTaskQueueResultSchema = z
  .object({
    taskId: idSchema,
    action: mcpBridgeTaskQueueActionSchema,
    mode: z.enum(["send", "discard"]).optional(),
    /** Only for `list`. */
    messages: z.array(mcpBridgeTaskQueueItemSchema).max(MCP_BRIDGE_TASK_QUEUE_MAX).optional(),
    /** How many messages the queue holds after the call. */
    total: z.number().int().nonnegative(),
    /** Only for `drain`: how many the call took out of the queue. */
    drained: z.number().int().nonnegative().optional(),
    /** Present for per-item actions (`edit`, `reorder`, `promote_to_steer`). */
    queueItemId: z.string().max(256).optional(),
    beforeQueueItemId: z.string().max(256).nullable().optional(),
    updated: z.boolean().optional(),
  })
  .strict();


/** Task writes and queue reads share one runtime schema registry on every transport. */
export const mcpBridgeTaskControlParamsSchemas = {
  "tasks.interrupt": mcpBridgeTaskInterruptParamsSchema,
  "tasks.update": mcpBridgeTaskUpdateParamsSchema,
  "tasks.setConfig": mcpBridgeTaskSetConfigParamsSchema,
  "tasks.queue": mcpBridgeTaskQueueParamsSchema,
  "tasks.move": z.object({ taskId: idSchema, workspace: z.string().min(1).max(4096), sourceWorkspace: z.string().min(1).max(4096).optional(), recoveryIdentity: taskMoveRecoveryIdentitySchema.optional() }).strict(),
} as const;
export const mcpBridgeTaskControlResultSchemas = {
  "tasks.interrupt": mcpBridgeTaskInterruptResultSchema,
  "tasks.update": mcpBridgeTaskUpdateResultSchema,
  "tasks.setConfig": mcpBridgeTaskSetConfigResultSchema,
  "tasks.queue": mcpBridgeTaskQueueResultSchema,
  "tasks.move": taskWorkspaceMoveResultSchema,
} as const;
