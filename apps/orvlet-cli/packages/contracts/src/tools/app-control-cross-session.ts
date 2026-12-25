import { z } from "zod";
import { appControlRetryKeySchema } from "@orvlet/shared";
import { orvletTaskModeSchema } from "@orvlet/shared/orvlet-task-mode-schema";
import { contractInteger } from "../schema-integer.js";
import { lazyToolJsonSchema } from "./json-schema.js";

const TASK_ID = z.string().trim().min(1).max(512);
const MESSAGE_ID = z.string().trim().min(1).max(256);
const MESSAGE = z.string().min(1).max(8_000);

export const AppControlMessageTaskInputSchema = z
  .object({
    retryOf: appControlRetryKeySchema.optional().describe(
      "Copy the idempotency_key from this same call if its receipt was lost. Repeat all other arguments exactly. Omit for new work.",
    ),
    task_id: TASK_ID.describe("A live task id from app_list_tasks, in this task's exact workspace."),
    message: z.string().trim().min(1).max(8_000).describe("The message to send; it is shown in the approval prompt."),
  })
  .strict();
export const AppControlMessageTaskInputJsonSchema = lazyToolJsonSchema(AppControlMessageTaskInputSchema);

export const AppControlSetInboundMessagePolicyInputSchema = z
  .object({
    policy: z.enum(["accept", "hold", "refuse"]).describe("How this task handles messages from other tasks."),
  })
  .strict();
export const AppControlSetInboundMessagePolicyInputJsonSchema = lazyToolJsonSchema(
  AppControlSetInboundMessagePolicyInputSchema,
);

export const AppControlListPendingMessagesInputSchema = z.object({}).strict();
export const AppControlListPendingMessagesInputJsonSchema = lazyToolJsonSchema(
  AppControlListPendingMessagesInputSchema,
);

export const AppControlResolvePendingMessageInputSchema = z
  .object({
    message_id: MESSAGE_ID.describe("A message id returned by app_list_pending_messages."),
    from_task_id: TASK_ID.describe("The exact sender task id shown in the held message."),
    message_preview: z
      .string()
      .trim()
      .min(1)
      .max(8_000)
      .describe("Copy the full message content from app_list_pending_messages so the user can review the exact message before accepting or refusing it."),
    decision: z.enum(["accept", "refuse"]).describe("Accept the held message into this task or refuse it."),
  })
  .strict();
export const AppControlResolvePendingMessageInputJsonSchema = lazyToolJsonSchema(
  AppControlResolvePendingMessageInputSchema,
);

export const AppControlWaitTaskIdleInputSchema = z
  .object({
    task_id: TASK_ID.describe("A live task id from app_list_tasks, in this task's exact workspace."),
    timeout_ms: contractInteger().min(1_000).max(20_000).optional(),
  })
  .strict();
export const AppControlWaitTaskIdleInputJsonSchema = lazyToolJsonSchema(AppControlWaitTaskIdleInputSchema);

export const AppControlInterruptTaskInputSchema = z
  .object({ task_id: TASK_ID.describe("A live task id from app_list_tasks, in this task's exact workspace. Not this task.") })
  .strict();
export const AppControlInterruptTaskInputJsonSchema = lazyToolJsonSchema(AppControlInterruptTaskInputSchema);

export const AppControlSearchTasksInputSchema = z
  .object({
    query: z.string().trim().min(1).max(200).describe("Text to find in task titles, branches and the latest messages."),
    include_archived: z.boolean().optional(),
    limit: contractInteger().min(1).max(50).optional(),
  })
  .strict();
export const AppControlSearchTasksInputJsonSchema = lazyToolJsonSchema(AppControlSearchTasksInputSchema);

// Row 3176 (specs/app-control-tools.md "Task-control tools"): change another task's model or
// permission mode. At least one of model and mode is required; the task's own config options are
// the ceiling and the Host checks them before anything changes.
export const AppControlSetTaskConfigInputSchema = z
  .object({
    task_id: TASK_ID.describe("A live task id from app_list_tasks, in this task's exact workspace. Not this task."),
    model: z
      .object({
        provider: z.string().trim().min(1).max(256).describe("The provider id, exactly as the task's model list spells it."),
        model: z.string().trim().min(1).max(512).describe("The model id, exactly as the task's model list spells it."),
        reasoning_level: z.string().trim().min(1).max(64).optional().describe("A reasoning level that model offers."),
      })
      .strict()
      .optional()
      .describe("The model to switch the task to; it must be a model that task itself offers."),
    mode: orvletTaskModeSchema.optional().describe("The permission mode to switch the task to; it must be one the task offers."),
  })
  .strict()
  .refine((value) => value.model !== undefined || value.mode !== undefined, {
    message: "Pass at least one of model or mode.",
  });
export const AppControlSetTaskConfigInputJsonSchema = lazyToolJsonSchema(AppControlSetTaskConfigInputSchema);

export const AppControlPendingMessageSchema = z
  .object({
    messageId: MESSAGE_ID,
    fromTaskId: TASK_ID,
    fromTaskTitle: z.string().max(200).optional(),
    content: MESSAGE,
    createdAt: contractInteger().nonnegative(),
  })
  .strict();

export const AppControlDelegateTaskInputSchema = z
  .object({
    environment: z.string().trim().min(1).max(200).describe("The linked environment's name or id, as listed in Settings → Environments."),
    project_id: z.string().trim().min(1).max(128).optional().describe("The project's id on that environment. Omit to use the project with this task's project name."),
    prompt: z.string().trim().min(1).max(20_000).describe("Everything the delegated task needs; it does not see this conversation."),
  })
  .strict();
export const AppControlDelegateTaskInputJsonSchema = lazyToolJsonSchema(AppControlDelegateTaskInputSchema);
