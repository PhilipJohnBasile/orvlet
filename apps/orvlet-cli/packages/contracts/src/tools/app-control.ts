import { taskWorkspaceMoveResultSchema } from "@orvlet/shared/task-workspace-move";
import { mcpBridgeTaskQueueResultSchema } from "@orvlet/shared/mcp-bridge";
import { externalAgentIdSchema } from "@orvlet/shared/external-agents";
/* oxlint-disable eslint(max-lines) -- One catalog of app-control operations, prompts and schemas; a split would scatter the tool list. */
import { z } from "zod";
import { contractInteger } from "../schema-integer.js";
import {
  appControlRetryKeySchema,
  appControlTaskPendingReadResultSchema,
  APP_CONTROL_FEEDBACK_REPORT_BODY_LIMIT,
  APP_CONTROL_FEEDBACK_REPORT_TITLE_LIMIT,
  APP_CONTROL_WORKFLOW_EVIDENCE_LIMIT,
  APP_CONTROL_WORKFLOW_GATES,
  APP_CONTROL_WORKFLOW_REQUEST_ID_LIMIT,
  appControlReadSessionInputSchema,
  appControlSessionPageSchema,
  trainingAgentJobSchema,
  trainingAgentPlanSchema,
  type AppControlWorkerWorkflow,
} from "@orvlet/shared";
import { lazyToolJsonSchema } from "./json-schema.js";
import { AppControlPendingMessageSchema } from "./app-control-cross-session.js";

// App control tools (specs/app-control-tools.md): the agent operates Orvlet itself through the Host
// that runs its task. Tool names, groups and the safe-settings allowlist are defined once in
// @orvlet/shared (`app-control.ts`); these are the model-facing input and output shapes.

export const AppControlReadSessionInputSchema = appControlReadSessionInputSchema;
export const AppControlReadSessionInputJsonSchema = lazyToolJsonSchema(AppControlReadSessionInputSchema);

const TASK_ID = z.string().trim().min(1).max(256).describe("Task id from app_list_tasks.");

export const AppControlListTasksInputSchema = z
  .object({
    query: z.string().trim().max(200).optional().describe("Only tasks whose title contains this text."),
    include_archived: z.boolean().optional().describe("Also list archived tasks."),
    limit: contractInteger().min(1).max(100).optional().describe("At most this many tasks (default 30)."),
  })
  .strict();
export const AppControlListTasksInputJsonSchema = lazyToolJsonSchema(AppControlListTasksInputSchema);

export const AppControlGetSettingsInputSchema = z.object({}).strict();
export const AppControlGetSettingsInputJsonSchema = lazyToolJsonSchema(AppControlGetSettingsInputSchema);

export const AppControlOpenTaskInputSchema = z.object({ task_id: TASK_ID }).strict();
export const AppControlOpenTaskInputJsonSchema = lazyToolJsonSchema(AppControlOpenTaskInputSchema);

/** `project` is set by the runtime for the approval prompt; a value from the model is replaced. */
const PROJECT = z.string().max(512).optional().describe("Set by Orvlet; leave it out.");

export const AppControlCreateTaskInputSchema = z
  .object({
    title: z.string().trim().min(1).max(200).optional().describe("Title of the new task."),
    open: z.boolean().optional().describe("Open the new task in the window (default true)."),
    project: PROJECT,
  })
  .strict();
export const AppControlCreateTaskInputJsonSchema = lazyToolJsonSchema(AppControlCreateTaskInputSchema);

export const AppControlUpdateTaskInputSchema = z
  .object({
    task_id: TASK_ID,
    title: z.string().trim().min(1).max(200).optional().describe("New title."),
    pinned: z.boolean().optional().describe("Pin (true) or unpin (false)."),
    archived: z.boolean().optional().describe("Archive (true) or restore (false)."),
    tags: z
      .array(z.string().trim().min(1).max(40))
      .max(20)
      .optional()
      .describe("Replace the task's tags outright; an empty list clears them."),
    project: PROJECT,
  })
  .strict();
export const AppControlUpdateTaskInputJsonSchema = lazyToolJsonSchema(AppControlUpdateTaskInputSchema);

export const AppControlShowPaneInputSchema = z
  .object({
    pane: z
      .enum(["diff", "terminal", "browser", "plan", "files"])
      .describe(
        "diff: review changes; terminal: a terminal tab; browser: the built-in browser; plan: the latest plan of the open task; files: the project's file tree.",
      ),
  })
  .strict();
export const AppControlShowPaneInputJsonSchema = lazyToolJsonSchema(AppControlShowPaneInputSchema);

export const AppControlDraftFeedbackReportInputSchema = z
  .object({
    title: z.string().trim().min(1).max(APP_CONTROL_FEEDBACK_REPORT_TITLE_LIMIT).describe("Short issue title drafted from this task."),
    body: z.string().trim().min(1).max(APP_CONTROL_FEEDBACK_REPORT_BODY_LIMIT).describe("Factual issue description drafted from this task for the user to review."),
  })
  .strict();
export const AppControlDraftFeedbackReportInputJsonSchema = lazyToolJsonSchema(AppControlDraftFeedbackReportInputSchema);

export const AppControlOpenFileInputSchema = z
  .object({
    path: z.string().trim().min(1).max(4096).describe("File inside this project, relative to its root or absolute."),
    line: contractInteger().min(1).max(10_000_000).optional().describe("Line to show (1-based)."),
  })
  .strict();
export const AppControlOpenFileInputJsonSchema = lazyToolJsonSchema(AppControlOpenFileInputSchema);

export const AppControlSetLayoutInputSchema = z
  .object({
    sidebar_visible: z.boolean().optional().describe("Show or hide the sidebar."),
    sidebar_view: z.enum(["folders", "collections", "timeline"]).optional().describe("Sidebar arrangement."),
    sidebar_needs_attention: z.boolean().optional().describe("Turn the sidebar's Needs attention filter on or off."),
    split: z
      .enum(["right", "down", "close", "focus_next", "focus_previous"])
      .optional()
      .describe("Split View: open a new session pane to the right or below, close the focused pane, or focus another pane."),
    focus_window: z.boolean().optional().describe("Bring this task's window forward inside Orvlet."),
  })
  .strict();
export const AppControlSetLayoutInputJsonSchema = lazyToolJsonSchema(AppControlSetLayoutInputSchema);

export const AppControlChangeSettingInputSchema = z
  .object({
    key: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .describe("One of: theme, font_size, task_notifications, notification_sound, sidebar_sort."),
    value: z
      .union([z.string().max(100), z.number(), z.boolean()])
      .describe(
        "theme: system|light|dark; font_size: 12-20; task_notifications and notification_sound: true|false; sidebar_sort: updated|created|attention|manual.",
      ),
  })
  .strict();
export const AppControlChangeSettingInputJsonSchema = lazyToolJsonSchema(AppControlChangeSettingInputSchema);

export const AppControlOpenInEditorInputSchema = z
  .object({
    path: z
      .string()
      .trim()
      .min(1)
      .max(4096)
      .optional()
      .describe("File or folder inside this project, relative to its root or absolute. Defaults to the project folder."),
    editor: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .optional()
      .describe("An installed editor by name or id (for example VS Code, Cursor, Zed). Defaults to the user's editor."),
  })
  .strict();
export const AppControlOpenInEditorInputJsonSchema = lazyToolJsonSchema(AppControlOpenInEditorInputSchema);

export const AppControlRevealPathInputSchema = z
  .object({
    path: z
      .string()
      .trim()
      .min(1)
      .max(4096)
      .optional()
      .describe("File or folder inside this project, relative to its root or absolute. Defaults to the project folder."),
  })
  .strict();
export const AppControlRevealPathInputJsonSchema = lazyToolJsonSchema(AppControlRevealPathInputSchema);

export const AppControlInstallMcpPresetInputSchema = z
  .object({
    name: z.string().trim().min(1).max(200).describe("Name or title of a saved MCP preset (Settings → MCP → Presets)."),
  })
  .strict();
export const AppControlInstallMcpPresetInputJsonSchema = lazyToolJsonSchema(AppControlInstallMcpPresetInputSchema);

export const AppControlStartTaskInputSchema = z
  .object({
    retryOf: appControlRetryKeySchema.optional().describe(
      "Copy the idempotency_key from this same call if its receipt was lost. Repeat all other arguments exactly. Omit for new work.",
    ),
    prompt: z
      .string()
      .trim()
      .min(1)
      .max(20_000)
      .describe(
        "The first message of the new task, written for an agent that has not seen this conversation: the goal, what is already done, relevant files and decisions, and what to do next.",
      ),
    title: z.string().trim().min(1).max(200).optional().describe("Short title for the new task."),
    open: z.boolean().optional().describe("Open the new task in this window (default false)."),
    isolation: z
      .enum(["none", "worktree"])
      .optional()
      .describe(
        "worktree: run the new task in a new throwaway Git worktree on its own branch, for risky or experimental changes. The user reviews it and applies it with Squash (optionally removing the worktree) from the Git pane, or removes it. Default none: the task works in this project folder.",
      ),
  })
  .strict();
export const AppControlStartTaskInputJsonSchema = lazyToolJsonSchema(AppControlStartTaskInputSchema);

export const AppControlListWorkerModelsInputSchema = z.object({}).strict();
export const AppControlListWorkerModelsInputJsonSchema = lazyToolJsonSchema(AppControlListWorkerModelsInputSchema);

export const AppControlListWorkersInputSchema = z.object({}).strict();
export const AppControlListWorkersInputJsonSchema = lazyToolJsonSchema(AppControlListWorkersInputSchema);

export const AppControlStartWorkerInputSchema = z
  .object({
    prompt: z
      .string()
      .trim()
      .min(1)
      .max(20_000)
      .describe("The assignment for a new independent worker task, written with the needed context and next steps."),
    title: z.string().trim().min(1).max(200).optional().describe("Short title for the worker task."),
    provider_id: z.string().trim().min(1).max(256).optional().describe("Exact providerId from app_list_worker_models."),
    model_id: z.string().trim().min(1).max(512).optional().describe("Exact modelId from app_list_worker_models."),
    external_agent_id: externalAgentIdSchema.optional().describe("Exact installed external-agent instance id; mutually exclusive with provider/model."),
    external_worktree: z.boolean().optional().describe("Run the external child in its own managed worktree."),
    reasoning_level: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .optional()
      .describe("Optional exact reasoning level listed for this model; omitted uses its provider default."),
    open: z.boolean().optional().describe("Open the worker task in the window (default false)."),
  })
  .strict().superRefine((value, context) => {
    const external = value.external_agent_id !== undefined;
    if (external ? value.provider_id !== undefined || value.model_id !== undefined || value.reasoning_level !== undefined
      : !value.provider_id || !value.model_id || value.external_worktree !== undefined) {
      context.addIssue({ code: "custom", message: "Choose an external agent or a complete provider/model pair, with only that target's options." });
    }
  });
export const AppControlStartWorkerInputJsonSchema = lazyToolJsonSchema(AppControlStartWorkerInputSchema);

export const AppControlReadWorkerInputSchema = z
  .object({
    task_id: TASK_ID.describe("Direct child worker task id from app_list_workers."),
    character_limit: contractInteger().min(1).max(8_000).optional().describe("Maximum assistant content to return (default 8,000)."),
  })
  .strict();
export const AppControlReadWorkerInputJsonSchema = lazyToolJsonSchema(AppControlReadWorkerInputSchema);

export const AppControlMessageWorkerInputSchema = z
  .object({
    task_id: TASK_ID.describe("Direct child worker task id from app_list_workers."),
    message: z.string().trim().min(1).max(8_000).describe("A follow-up message to send to the existing worker task."),
  })
  .strict();
export const AppControlMessageWorkerInputJsonSchema = lazyToolJsonSchema(AppControlMessageWorkerInputSchema);

export const AppControlStopWorkerInputSchema = z
  .object({ task_id: TASK_ID.describe("Direct child worker task id from app_list_workers.") })
  .strict();
export const AppControlStopWorkerInputJsonSchema = lazyToolJsonSchema(AppControlStopWorkerInputSchema);

export const AppControlRecordWorkerGateInputSchema = z
  .object({
    task_id: TASK_ID.describe("Direct child worker task id from app_list_workers."),
    gate: z.enum(APP_CONTROL_WORKFLOW_GATES).describe("The next gate shown by app_list_workers or app_read_worker."),
    result: z.enum(["passed", "not_required", "changes_requested"]).describe("User-reviewed result for the selected gate."),
    evidence: z.string().trim().min(1).max(APP_CONTROL_WORKFLOW_EVIDENCE_LIMIT).describe("Short evidence reference shown to the user before approval."),
  })
  .strict()
  .superRefine((value, context) => {
    const valid = value.gate === "review"
      ? value.result === "passed" || value.result === "changes_requested"
      : value.gate === "fix"
        ? value.result === "passed" || value.result === "not_required"
        : value.result === "passed";
    if (!valid) context.addIssue({ code: z.ZodIssueCode.custom, path: ["result"], message: `Result ${value.result} is not valid for the ${value.gate} gate.` });
  });
export const AppControlRecordWorkerGateInputJsonSchema = lazyToolJsonSchema(AppControlRecordWorkerGateInputSchema);

export const AppControlCompleteWorkerInputSchema = z
  .object({ task_id: TASK_ID.describe("Direct child worker task id from app_list_workers.") })
  .strict();
export const AppControlCompleteWorkerInputJsonSchema = lazyToolJsonSchema(AppControlCompleteWorkerInputSchema);

export const AppControlArchiveWorkerInputSchema = z
  .object({ task_id: TASK_ID.describe("Direct child worker task id from app_list_workers.") })
  .strict();
export const AppControlArchiveWorkerInputJsonSchema = lazyToolJsonSchema(AppControlArchiveWorkerInputSchema);

export const AppControlAddProjectFolderInputSchema = z
  .object({
    path: z
      .string()
      .trim()
      .min(1)
      .max(4096)
      .describe("Absolute path of the folder to add to this project, on the machine where the project is."),
    reason: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .optional()
      .describe("Why the work needs this folder, shown to the user in the approval."),
  })
  .strict();
export const AppControlAddProjectFolderInputJsonSchema = lazyToolJsonSchema(AppControlAddProjectFolderInputSchema);

export const AppControlCreateBranchInputSchema = z
  .object({
    name: z.string().trim().min(1).max(250).describe("The proposed Git branch name, for example fix/login-timeout."),
    switch: z
      .boolean()
      .optional()
      .describe("Switch to the new branch after creating it (default true). Uncommitted changes stay in the working tree."),
  })
  .strict();
export const AppControlCreateBranchInputJsonSchema = lazyToolJsonSchema(AppControlCreateBranchInputSchema);

export const AppControlStorageUsageInputSchema = z.object({}).strict();
export const AppControlStorageUsageInputJsonSchema = lazyToolJsonSchema(AppControlStorageUsageInputSchema);

export const AppControlCleanWorktreesInputSchema = z
  .object({
    dry_run: z
      .boolean()
      .optional()
      .describe("Only list the stale worktree records that would be pruned (default true). Pass false to prune them."),
    older_than_days: contractInteger()
      .min(0)
      .max(365)
      .optional()
      .describe("Prune only records older than this many days."),
  })
  .strict();
export const AppControlCleanWorktreesInputJsonSchema = lazyToolJsonSchema(AppControlCleanWorktreesInputSchema);

export const AppControlListWorktreesInputSchema = z.object({}).strict();
export const AppControlListWorktreesInputJsonSchema = lazyToolJsonSchema(AppControlListWorktreesInputSchema);

export const AppControlWorktreeStatusInputSchema = z.object({}).strict();
export const AppControlWorktreeStatusInputJsonSchema = lazyToolJsonSchema(AppControlWorktreeStatusInputSchema);

export const AppControlWorktreeHandoffInputSchema = z
  .object({
    direction: z
      .enum(["auto", "to_worktree", "to_checkout"])
      .optional()
      .describe(
        "auto (default) follows where this task runs: from a managed worktree the branch is applied to the project checkout; from the project checkout the uncommitted changes move to a new worktree. to_worktree and to_checkout force one way.",
      ),
    mode: z
      .enum(["merge", "cherry-pick", "squash"])
      .optional()
      .describe("Moving to the checkout: how the worktree branch is applied. Default merge."),
    squash_message: z.string().trim().min(1).max(500).optional().describe("Moving to the checkout with squash: the commit message."),
    name: z.string().trim().min(1).max(100).optional().describe("Moving to a worktree: what the work is called. The branch name is derived from it."),
  })
  .strict();
export const AppControlWorktreeHandoffInputJsonSchema = lazyToolJsonSchema(AppControlWorktreeHandoffInputSchema);

export const AppControlCreateWorktreeInputSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .optional()
      .describe("What the work is called, for example fix-login-timeout. The branch name is derived from it."),
    base_ref: z
      .string()
      .trim()
      .min(1)
      .max(250)
      .optional()
      .describe("Branch, tag or commit to start from. Default: the project's current commit (HEAD)."),
  })
  .strict();
export const AppControlCreateWorktreeInputJsonSchema = lazyToolJsonSchema(AppControlCreateWorktreeInputSchema);


/**
 * Package-local schema for the shared workflow domain shape. Its existing CLI runtime validation
 * and provider projection remain independent of the shared Host schema; tests compare both parse boundaries.
 */
export const AppControlWorkerWorkflowContractSchema: z.ZodType<AppControlWorkerWorkflow> = z
  .object({
    version: z.literal(1),
    records: z
      .array(
        z
          .object({
            gate: z.enum(APP_CONTROL_WORKFLOW_GATES),
            result: z.enum(["passed", "not_required", "changes_requested"]),
            evidence: z.string().trim().min(1).max(APP_CONTROL_WORKFLOW_EVIDENCE_LIMIT),
            requestId: z.string().trim().min(1).max(APP_CONTROL_WORKFLOW_REQUEST_ID_LIMIT),
            verifiedAt: contractInteger().nonnegative(),
          })
          .strict(),
      )
      .max(APP_CONTROL_WORKFLOW_GATES.length),
  })
  .strict()
  .superRefine((workflow, context) => {
    const gates = new Set<string>();
    const requestIds = new Set<string>();
    for (const [index, record] of workflow.records.entries()) {
      if (gates.has(record.gate)) {
        context.addIssue({ code: z.ZodIssueCode.custom, path: ["records", index, "gate"], message: "Gate is already recorded." });
      }
      gates.add(record.gate);
      if (requestIds.has(record.requestId)) {
        context.addIssue({ code: z.ZodIssueCode.custom, path: ["records", index, "requestId"], message: "Request id is already recorded." });
      }
      requestIds.add(record.requestId);
      if (record.gate !== APP_CONTROL_WORKFLOW_GATES[index]) {
        context.addIssue({ code: z.ZodIssueCode.custom, path: ["records", index, "gate"], message: "Gates must be recorded in order." });
      }
      if (record.gate !== "fix" && record.result === "not_required") {
        context.addIssue({ code: z.ZodIssueCode.custom, path: ["records", index, "result"], message: "Only fix may be marked not required." });
      }
      if (record.gate !== "review" && record.result === "changes_requested") {
        context.addIssue({ code: z.ZodIssueCode.custom, path: ["records", index, "result"], message: "Only review can request changes." });
      }
      if (record.gate === "fix" && record.result === "not_required" && workflow.records[0]?.result !== "passed") {
        context.addIssue({ code: z.ZodIssueCode.custom, path: ["records", index, "result"], message: "Fix cannot be skipped when review requested changes." });
      }
    }
  });

const TaskSummarySchema = z
  .object({
    taskId: z.string(),
    title: z.string(),
    pinned: z.boolean(),
    archived: z.boolean(),
    status: z.string().optional(),
    // The Host's summary carries the git branch whenever the task has one (appControlTaskSummarySchema);
    // this strict mirror must accept it or every task listing through a git workspace would fail validation.
    branch: z.string().max(300).optional(),
    updatedAt: z.number().optional(),
    current: z.boolean(),
    workerWorkflow: AppControlWorkerWorkflowContractSchema.optional(),
    workerCanComplete: z.boolean().optional(),
    workerCanArchive: z.boolean().optional(),
    // Row 3176 (specs/app-control-tools.md): the task is waiting on its user.
    pending: z.object({ kind: z.enum(["permission", "userInput"]), toolName: z.string().max(300).optional() }).strict().optional(),
    // Row 3176: organizational tags; the Host sends them normalized, this strict mirror accepts them.
    tags: z.array(z.string().min(1).max(40)).max(20).optional(),
  })
  .strict();

const WorkerModelSchema = z
  .object({
    providerId: z.string(),
    modelId: z.string(),
    providerName: z.string(),
    name: z.string(),
    reasoningLevels: z.array(z.string()).optional(),
    defaultReasoningLevel: z.string().optional(),
  })
  .strict();

export const AppControlOutputSchema = z
  .object({
    status: z.enum(["done", "stale_cursor", "refused", "not_found", "not_applied", "unavailable", "failed"]),
    message: z.string(),
    project: z.string().optional(),
    tasks: z.array(TaskSummarySchema).optional(),
    task: TaskSummarySchema.optional(),
    workers: z.array(TaskSummarySchema).max(100).optional(),
    workerModels: z.array(WorkerModelSchema).max(100).optional(),
    workerContent: z.string().max(10_000).optional(),
    messageId: z.string().max(256).optional(),
    inboundMessagePolicy: z.enum(["accept", "hold", "refuse"]).optional(),
    pendingMessages: z.array(AppControlPendingMessageSchema).max(50).optional(),
    sessionPage: appControlSessionPageSchema.optional(),
    taskIdle: z.boolean().optional(),
    // Row 3176 (`app_set_task_config`): what the task's model and permission mode are now.
    taskModel: z
      .object({ providerId: z.string().max(256), modelId: z.string().max(512), reasoningLevel: z.string().max(64).optional() })
      .strict()
      .optional(),
    taskMode: z.string().max(64).optional(),
    taskQueue: mcpBridgeTaskQueueResultSchema.optional(),
    taskPending: appControlTaskPendingReadResultSchema.optional(),
    taskWorkspace: taskWorkspaceMoveResultSchema.optional(),
    settings: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
    trainingPlan: trainingAgentPlanSchema.optional(),
    storage: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
    worktrees: z.array(z.object({ path: z.string(), branch: z.string().optional(), status: z.string().optional() })).optional(),
  })
  .strict();
export type AppControlOutput = z.infer<typeof AppControlOutputSchema>;
export const AppControlOutputJsonSchema = lazyToolJsonSchema(AppControlOutputSchema);

export * from "./app-control-cross-session.js";

export const AppControlPlanTrainingJobInputSchema = z
  .object({
    job: trainingAgentJobSchema.describe("The job to plan: fine_tune (model, datasetPath, name, iterations), merge_adapters (adapterIds, weights, name) or quantize (model, name, bits). Nothing starts."),
    success_criteria: z.array(z.string().trim().min(1).max(300)).min(1).max(6).describe("What would make this job a success, in measurable terms (for example a held-out loss threshold)."),
  })
  .strict();
export const AppControlPlanTrainingJobInputJsonSchema = lazyToolJsonSchema(AppControlPlanTrainingJobInputSchema);

export const AppControlStartTrainingJobInputSchema = z
  .object({ plan: trainingAgentPlanSchema.describe("The exact plan app_plan_training_job returned, unchanged. A changed or old plan is refused.") })
  .strict();
export const AppControlStartTrainingJobInputJsonSchema = lazyToolJsonSchema(AppControlStartTrainingJobInputSchema);

export const AppControlMoveTaskInputSchema = z.object({
  task_id: z.string().trim().min(1).max(200),
  workspace: z.string().min(1).max(4096).describe("Exact key of an already open destination workspace; use its full remote identity, never a remote path alone."),
}).strict();
export const AppControlMoveTaskInputJsonSchema = lazyToolJsonSchema(AppControlMoveTaskInputSchema);

export const AppControlDrainTaskQueueInputSchema = z.object({ task_id: z.string().trim().min(1).max(200), mode: z.enum(["send", "discard"]).default("send") }).strict();
export const AppControlDrainTaskQueueInputJsonSchema = lazyToolJsonSchema(AppControlDrainTaskQueueInputSchema);
