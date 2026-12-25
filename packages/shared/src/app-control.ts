import { appControlReadSessionOperationSchema, appControlSessionPageSchema } from "./app-control-read-session.js";
export * from "./app-control-read-session.js";
import { appControlTaskPendingReadResultSchema } from "./app-control-task-pending.js";
import { appControlCallerPolicySchema } from "./app-control-caller-policy.js";
export { appControlCallerPolicySchema, appControlModesAtOrBelow, validateAppControlTargetConfig, type AppControlCallerPolicy } from "./app-control-caller-policy.js";
import { z } from "zod";
import { taskWorkspaceMoveResultSchema } from "./task-workspace-move.js";
import { mcpBridgeTaskQueueResultSchema } from "./mcp-bridge-control.js";
import { orvletWorkspaceRefSchema } from "./orvlet-protocol-legacy-types.js";
import { orvletTaskModeSchema } from "./orvlet-task-mode-schema.js";
import { orvletTaskTagsSchema } from "./orvlet-task-tags.js";
import {
  APP_CONTROL_SETTING_KEYS,
  appControlSettingsSchema,
  validateAppControlSetting,
  type AppControlSettingKey,
} from "./app-control-settings.js";
import {
  APP_CONTROL_START_PROMPT_LIMIT,
  APP_CONTROL_TASK_TITLE_LIMIT,
  APP_CONTROL_WORKER_LIST_LIMIT,
  APP_CONTROL_WORKER_RESULT_LIMIT,
  appControlTaskSummarySchema,
  appControlWorkerModelSchema,
  appControlWorkerOperationSchemas,
} from "./app-control-workers.js";
import {
  APP_CONTROL_CROSS_SESSION_INBOX_LIMIT,
  appControlCrossSessionOperationSchemas,
  crossSessionInboundPolicySchema,
  crossSessionPendingMessageSchema,
} from "./app-control-cross-session.js";
import {
  APP_CONTROL_FEEDBACK_REPORT_BODY_LIMIT,
  APP_CONTROL_FEEDBACK_REPORT_TITLE_LIMIT,
} from "./app-control-tool-registry.js";

import { trainingAgentJobSchema, trainingAgentPlanSchema } from "./training-agent.js";

export * from "./app-control-settings.js";

export { appControlTaskPendingReadResultSchema, type AppControlTaskPendingReadResult } from "./app-control-task-pending.js";

export {
  APP_CONTROL_FEEDBACK_REPORT_BODY_LIMIT,
  APP_CONTROL_FEEDBACK_REPORT_TITLE_LIMIT,
  APP_CONTROL_PERMISSION_RULE_KEY,
  APP_CONTROL_TOOL_NAMES,
  appControlToolGroup,
  isAppControlToolName,
  type AppControlGroup,
  type AppControlToolName,
} from "./app-control-tool-registry.js";

export {
  APP_CONTROL_START_PROMPT_LIMIT,
  APP_CONTROL_TASK_TITLE_LIMIT,
  APP_CONTROL_WORKER_LIMIT,
  APP_CONTROL_WORKER_LIST_LIMIT,
  APP_CONTROL_WORKER_MESSAGE_LIMIT,
  APP_CONTROL_WORKER_RESULT_LIMIT,
  appControlTaskSummarySchema,
  appControlWorkerModelSchema,
  type AppControlTaskSummary,
  type AppControlWorkerModel,
} from "./app-control-workers.js";
export {
  APP_CONTROL_CROSS_SESSION_INBOX_LIMIT,
  APP_CONTROL_CROSS_SESSION_MESSAGE_LIMIT,
  APP_CONTROL_WAIT_TASK_IDLE_MAX_MS,
  crossSessionInboundPolicySchema,
  crossSessionPendingMessageSchema,
  type CrossSessionInboundPolicy,
  type CrossSessionPendingMessage,
} from "./app-control-cross-session.js";

// ── Commands the Host relays to its window ──

export const APP_CONTROL_PANES = ["diff", "terminal", "browser", "plan", "files"] as const;
export type AppControlPane = (typeof APP_CONTROL_PANES)[number];
export const APP_CONTROL_SIDEBAR_VIEWS = ["folders", "collections", "timeline"] as const;
export const APP_CONTROL_SPLIT_ACTIONS = ["right", "down", "close", "focus_next", "focus_previous"] as const;

const idSchema = z.string().trim().min(1).max(256);

export const appControlLayoutSchema = z
  .object({
    sidebarVisible: z.boolean().optional(),
    sidebarView: z.enum(APP_CONTROL_SIDEBAR_VIEWS).optional(),
    sidebarNeedsAttention: z.boolean().optional(),
    split: z.enum(APP_CONTROL_SPLIT_ACTIONS).optional(),
    focusWindow: z.boolean().optional(),
  })
  .strict()
  .refine((value) => Object.values(value).some((entry) => entry !== undefined), {
    message: "Change at least one part of the layout.",
  });
export type AppControlLayout = z.infer<typeof appControlLayoutSchema>;

/** Row 3027: start a task on a linked environment; the window asks Main's delegation service and the parent is woken later. */
const appControlDelegateTaskFields = {
  /** The linked environment's name or id. */
  environment: z.string().trim().min(1).max(200),
  /** The project's id on that machine; otherwise the local project's name is matched against the machine's allowed projects. */
  projectId: z.string().trim().min(1).max(128).optional(),
  projectName: z.string().trim().min(1).max(200).optional(),
  prompt: z.string().trim().min(1).max(APP_CONTROL_START_PROMPT_LIMIT),
  parentTaskId: idSchema,
};

export const appControlUiCommandSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("drain_task_queue"), taskId: idSchema, mode: z.enum(["send", "discard"]) }).strict(),
  z.object({ kind: z.literal("read_task_queue"), taskId: idSchema }).strict(),
  z.object({ kind: z.literal("read_task_pending"), taskId: idSchema }).strict(),
  z.object({ kind: z.literal("move_task"), taskId: idSchema, workspace: z.string().min(1).max(4096) }).strict(),
  z.object({ kind: z.literal("delegate_task"), ...appControlDelegateTaskFields }).strict(),
  z.object({ kind: z.literal("open_task"), taskId: idSchema }).strict(),
  z.object({ kind: z.literal("show_pane"), pane: z.enum(APP_CONTROL_PANES) }).strict(),
  z
    .object({
      kind: z.literal("draft_feedback_report"),
      title: z.string().trim().min(1).max(APP_CONTROL_FEEDBACK_REPORT_TITLE_LIMIT),
      body: z.string().trim().min(1).max(APP_CONTROL_FEEDBACK_REPORT_BODY_LIMIT),
    })
    .strict(),
  z
    .object({
      kind: z.literal("open_file"),
      /** Absolute path inside the workspace; the Host resolved and checked it. */
      path: z.string().min(1).max(4096),
      line: z.number().int().min(1).max(10_000_000).optional(),
    })
    .strict(),
  z.object({ kind: z.literal("set_layout"), layout: appControlLayoutSchema }).strict(),
  z
    .object({
      kind: z.literal("change_setting"),
      key: z.enum(APP_CONTROL_SETTING_KEYS as [AppControlSettingKey, ...AppControlSettingKey[]]),
      value: z.union([z.string(), z.number(), z.boolean()]),
    })
    .strict()
    .refine((command) => validateAppControlSetting(command.key, command.value).ok, {
      message: "Not a safe setting value.",
    }),
  z.object({ kind: z.literal("read_settings") }).strict(),
  z
    .object({
      kind: z.literal("open_in_editor"),
      /** Absolute, existing path inside the workspace; the Host resolved and checked it. */
      path: z.string().min(1).max(4096),
      /** Editor id or name the model asked for; the window picks the user's editor otherwise. */
      editor: z.string().min(1).max(100).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("reveal_path"),
      /** Absolute, existing path inside the workspace; the Host resolved and checked it. */
      path: z.string().min(1).max(4096),
    })
    .strict(),
  /** Opens the saved MCP preset `name` in Settings → MCP, ready for the user to confirm (specs/mcp-presets.md). */
  z.object({ kind: z.literal("install_mcp_preset"), name: z.string().trim().min(1).max(200) }).strict(),
]);
export type AppControlUiCommand = z.infer<typeof appControlUiCommandSchema>;

/** Renderer answer to a relayed command (IOrvletTaskService.completeAppControlCommand). */
export const appControlCommandResultSchema = z
  .object({
    commandId: idSchema,
    workspacePath: z.string().min(1).max(4096),
    workspaceIdentity: z.string().min(1).max(4096).optional(),
    ok: z.boolean(),
    message: z.string().max(500),
    settings: appControlSettingsSchema.optional(),
    taskQueue: mcpBridgeTaskQueueResultSchema.optional(),
    taskPending: appControlTaskPendingReadResultSchema.optional(),
    taskWorkspace: taskWorkspaceMoveResultSchema.optional(),
  })
  .strict();
export type AppControlCommandResult = z.infer<typeof appControlCommandResultSchema>;

// ── Agent → Host request ──

export const appControlOperationSchema = z.discriminatedUnion("kind", [
  appControlReadSessionOperationSchema,
  z.object({ kind: z.literal("drain_task_queue"), taskId: idSchema, mode: z.enum(["send", "discard"]) }).strict(),
  z.object({ kind: z.literal("read_task_queue"), taskId: idSchema }).strict(),
  z.object({ kind: z.literal("read_task_pending"), taskId: idSchema }).strict(),
  z.object({ kind: z.literal("move_task"), taskId: idSchema, workspace: z.string().min(1).max(4096) }).strict(),
  z
    .object({
      kind: z.literal("list_tasks"),
      query: z.string().trim().max(200).optional(),
      includeArchived: z.boolean().optional(),
      limit: z.number().int().min(1).max(100).optional(),
    })
    .strict(),
  z.object({ kind: z.literal("get_settings") }).strict(),
  z.object({ kind: z.literal("open_task"), taskId: idSchema }).strict(),
  z
    .object({
      kind: z.literal("create_task"),
      title: z.string().trim().min(1).max(APP_CONTROL_TASK_TITLE_LIMIT).optional(),
      open: z.boolean(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("update_task"),
      taskId: idSchema,
      title: z.string().trim().min(1).max(APP_CONTROL_TASK_TITLE_LIMIT).optional(),
      pinned: z.boolean().optional(),
      archived: z.boolean().optional(),
      // Row 3176: replaces the task's tags outright; an empty list clears them.
      tags: orvletTaskTagsSchema.optional(),
    })
    .strict()
    .refine((value) => value.title !== undefined || value.pinned !== undefined || value.archived !== undefined || value.tags !== undefined, {
      message: "Pass title, pinned, archived or tags.",
    }),
  z.object({ kind: z.literal("show_pane"), pane: z.enum(APP_CONTROL_PANES) }).strict(),
  z
    .object({
      kind: z.literal("draft_feedback_report"),
      title: z.string().trim().min(1).max(APP_CONTROL_FEEDBACK_REPORT_TITLE_LIMIT),
      body: z.string().trim().min(1).max(APP_CONTROL_FEEDBACK_REPORT_BODY_LIMIT),
    })
    .strict(),
  z
    .object({
      kind: z.literal("open_file"),
      path: z.string().trim().min(1).max(4096),
      line: z.number().int().min(1).max(10_000_000).optional(),
    })
    .strict(),
  z.object({ kind: z.literal("set_layout"), layout: appControlLayoutSchema }).strict(),
  z
    .object({
      kind: z.literal("change_setting"),
      key: z.string().trim().min(1).max(100),
      value: z.union([z.string().max(100), z.number(), z.boolean()]),
    })
    .strict(),
  z
    .object({
      kind: z.literal("open_in_editor"),
      path: z.string().trim().min(1).max(4096).optional(),
      editor: z.string().trim().min(1).max(100).optional(),
    })
    .strict(),
  z.object({ kind: z.literal("reveal_path"), path: z.string().trim().min(1).max(4096).optional() }).strict(),
  z.object({ kind: z.literal("install_mcp_preset"), name: z.string().trim().min(1).max(200) }).strict(),
  z.object({ kind: z.literal("storage_usage") }).strict(),
  z
    .object({
      kind: z.literal("delegate_task"),
      environment: appControlDelegateTaskFields.environment,
      projectId: appControlDelegateTaskFields.projectId,
      prompt: appControlDelegateTaskFields.prompt,
    })
    .strict(),
  z
    .object({
      kind: z.literal("start_task"),
      prompt: z.string().trim().min(1).max(APP_CONTROL_START_PROMPT_LIMIT),
      title: z.string().trim().min(1).max(APP_CONTROL_TASK_TITLE_LIMIT).optional(),
      open: z.boolean(),
      /** Run the new task in a new throwaway worktree on its own branch (specs/app-control-tools.md). */
      isolation: z.literal("worktree").optional(),
    })
    .strict(),
  ...appControlWorkerOperationSchemas,
  ...appControlCrossSessionOperationSchemas,
  z
    .object({
      kind: z.literal("add_project_folder"),
      path: z.string().trim().min(1).max(4096),
      reason: z.string().trim().min(1).max(500).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("create_branch"),
      name: z.string().trim().min(1).max(250),
      switch: z.boolean(),
    })
    .strict(),
  z.object({ kind: z.literal("training_plan"), job: trainingAgentJobSchema, successCriteria: z.array(z.string().trim().min(1).max(300)).min(1).max(6) }).strict(),
  z.object({ kind: z.literal("training_start"), plan: trainingAgentPlanSchema }).strict(),
  z.object({ kind: z.literal("list_worktrees") }).strict(),
  z.object({ kind: z.literal("worktree_status") }).strict(),
  z
    .object({
      kind: z.literal("worktree_handoff"),
      /** `auto` follows where the task runs: from a managed worktree to the checkout, from the checkout to a new worktree. */
      direction: z.enum(["auto", "to_worktree", "to_checkout"]).optional(),
      /** To the checkout only: how the worktree branch is applied. */
      mode: z.enum(["merge", "cherry-pick", "squash"]).optional(),
      squashMessage: z.string().trim().min(1).max(500).optional(),
      /** To a worktree only: what the work is called. */
      name: z.string().trim().min(1).max(100).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("create_worktree"),
      /** What the work is called; the branch name is derived from it. */
      name: z.string().trim().min(1).max(100).optional(),
      /** Start point (branch, tag or commit); the project's HEAD by default. */
      baseRef: z.string().trim().min(1).max(250).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("start_review_guides"),
      pullRequests: z.array(z.number().int().min(1).max(10_000_000)).min(1).max(10),
      instructions: z.string().trim().min(1).max(4_000).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("clean_worktrees"),
      /** Only list what would be pruned; the default. */
      dryRun: z.boolean(),
      /** Prune only records older than this many days (--expire of the worktree prune command). */
      olderThanDays: z.number().int().min(0).max(365).optional(),
    })
    .strict(),
]);
export type AppControlOperation = z.infer<typeof appControlOperationSchema>;

/** A bounded, single-line key safe to copy verbatim from a tool diagnostic. */
export const appControlRetryKeySchema = z.string().min(1).max(256).regex(/^[a-zA-Z0-9_.:-]+$/u);

const appControlRequestFields = z
  .object({
    requestId: idSchema,
    retryOf: appControlRetryKeySchema.optional(),
    /** The asking session; it must be a task of the runtime's own workspace. */
    sessionId: idSchema,
    /** Must equal the runtime's own workspace; the Host refuses any other. */
    workspace: orvletWorkspaceRefSchema,
    operation: appControlOperationSchema,
    callerPolicy: appControlCallerPolicySchema.optional(),
  })
  .strict();

export const orvletAppControlRequestParamsSchema = appControlRequestFields.refine(
  ({ retryOf, requestId, operation }) => retryOf === undefined ||
    (requestId === retryOf && (operation.kind === "start_task" || operation.kind === "message_task")),
  { message: "A retry must identify the original start or message request." },
);
export type OrvletAppControlRequestParams = z.infer<typeof orvletAppControlRequestParamsSchema>;

export const orvletAppControlCancelledSchema = appControlRequestFields
  .pick({ requestId: true, sessionId: true, workspace: true })
  .strict();


export const APP_CONTROL_FAILURE_CODES = [
  "stale_cursor",
  "refused",
  "not_found",
  "not_applied",
  "unavailable",
  "failed",
] as const;

export const orvletAppControlResponseSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      message: z.string().max(2_000),
      project: z.string().max(512).optional(),
      tasks: z.array(appControlTaskSummarySchema).max(200).optional(),
      task: appControlTaskSummarySchema.optional(),
      workers: z.array(appControlTaskSummarySchema).max(APP_CONTROL_WORKER_LIST_LIMIT).optional(),
      workerModels: z.array(appControlWorkerModelSchema).max(100).optional(),
      workerContent: z.string().max(APP_CONTROL_WORKER_RESULT_LIMIT + 2_000).optional(),
      messageId: z.string().trim().min(1).max(256).optional(),
      inboundMessagePolicy: crossSessionInboundPolicySchema.optional(),
      pendingMessages: z.array(crossSessionPendingMessageSchema).max(APP_CONTROL_CROSS_SESSION_INBOX_LIMIT).optional(),
      sessionPage: appControlSessionPageSchema.optional(),
      taskIdle: z.boolean().optional(),
      /** Row 3176 (set_task_config): what the task's model and permission mode are
       * now, read back from the task service after the change. */
      taskModel: z
        .object({
          providerId: z.string().max(256),
          modelId: z.string().max(512),
          reasoningLevel: z.string().max(64).optional(),
        })
        .strict()
        .optional(),
      taskMode: orvletTaskModeSchema.optional(),
      taskQueue: mcpBridgeTaskQueueResultSchema.optional(),
    taskPending: appControlTaskPendingReadResultSchema.optional(),
    taskWorkspace: taskWorkspaceMoveResultSchema.optional(),
      settings: appControlSettingsSchema.optional(),
      /** Row 2814: the plan Main issued for a training job; only an unchanged plan can be started. */
      trainingPlan: trainingAgentPlanSchema.optional(),
      storage: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
      worktrees: z
        .array(z.object({ path: z.string(), branch: z.string().optional(), status: z.string().optional() }))
        .max(500)
        .optional(),
    })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      code: z.enum(APP_CONTROL_FAILURE_CODES),
      message: z.string().max(2_000),
    })
    .strict(),
]);
export type OrvletAppControlResponse = z.infer<typeof orvletAppControlResponseSchema>;

/** Seconds the Host waits for the window to apply a relayed command. */
export const APP_CONTROL_WINDOW_ANSWER_TIMEOUT_MS = 5_000;
