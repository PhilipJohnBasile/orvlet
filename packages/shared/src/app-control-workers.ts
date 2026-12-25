import { z } from "zod";
import { externalAgentIdSchema } from "./external-agents.js";
import { orvletTaskTagsSchema } from "./orvlet-task-tags.js";
import {
  APP_CONTROL_WORKFLOW_EVIDENCE_LIMIT,
  APP_CONTROL_WORKFLOW_GATES,
  appControlWorkerWorkflowSchema,
} from "./app-control-workflow.js";

const taskIdSchema = z.string().trim().min(1).max(256);

export const APP_CONTROL_TASK_TITLE_LIMIT = 200;
/** Longest first message the agent may start a task with. */
export const APP_CONTROL_START_PROMPT_LIMIT = 20_000;
export const APP_CONTROL_WORKER_MESSAGE_LIMIT = 8_000;
export const APP_CONTROL_WORKER_RESULT_LIMIT = 8_000;
export const APP_CONTROL_WORKER_LIMIT = 8;
export const APP_CONTROL_WORKER_LIST_LIMIT = 100;

export const appControlWorkerStartReceiptSchema = z
  .object({
    requestId: z.string().trim().min(1).max(256),
    fingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
    traceId: z.string().trim().min(1).max(256),
    assignment: z.object({ prompt: z.string().min(1).max(APP_CONTROL_START_PROMPT_LIMIT), parentBranchGeneration: z.number().int().nonnegative(), completionDelivered: z.literal(true).optional() }).strict().optional(),
  })
  .strict();
export type AppControlWorkerStartReceipt = z.infer<typeof appControlWorkerStartReceiptSchema>;

export const appControlWorkerModelSchema = z
  .object({
    providerId: z.string().min(1).max(256),
    modelId: z.string().min(1).max(512),
    providerName: z.string().max(256),
    name: z.string().max(512),
    /** Missing means this model's reasoning choices are unknown, while an empty list is known to have none. */
    reasoningLevels: z.array(z.string().min(1).max(64)).max(100).optional(),
    defaultReasoningLevel: z.string().min(1).max(64).optional(),
  })
  .strict();
export type AppControlWorkerModel = z.infer<typeof appControlWorkerModelSchema>;

/** Row 3176: what a task is waiting on, from `OrvletTaskMeta.pendingInteraction`. */
export const appControlTaskPendingSchema = z
  .object({
    kind: z.enum(["permission", "userInput"]),
    /** The tool the permission approval is for, when the sessions index carried one. */
    toolName: z.string().min(1).max(300).optional(),
  })
  .strict();
export type AppControlTaskPending = z.infer<typeof appControlTaskPendingSchema>;

export const appControlTaskSummarySchema = z
  .object({
    taskId: z.string().min(1),
    title: z.string(),
    pinned: z.boolean(),
    archived: z.boolean(),
    status: z.string().optional(),
    branch: z.string().max(300).optional(),
    updatedAt: z.number().optional(),
    current: z.boolean(),
    workerWorkflow: appControlWorkerWorkflowSchema.optional(),
    workerCanComplete: z.boolean().optional(),
    workerCanArchive: z.boolean().optional(),
    /**
     * Row 3176 (specs/app-control-tools.md, "Task-control tools"): the task is waiting on its user.
     * The thin Host-side projection of `OrvletTaskMeta.pendingInteraction` — which kind of wait it is
     * and, when the sessions index carried one, the tool the approval is for. The user answers in the
     * task's own window; no tool answers it from outside.
     */
    pending: appControlTaskPendingSchema.optional(),
    /** Row 3176: the task's organizational tags, when it has any. */
    tags: orvletTaskTagsSchema.optional(),
  })
  .strict();
export type AppControlTaskSummary = z.infer<typeof appControlTaskSummarySchema>;

export const appControlWorkerOperationSchemas = [
  z.object({ kind: z.literal("list_worker_models") }).strict(),
  z.object({ kind: z.literal("list_workers") }).strict(),
  z
    .object({
      kind: z.literal("start_worker"),
      prompt: z.string().trim().min(1).max(APP_CONTROL_START_PROMPT_LIMIT),
      title: z.string().trim().min(1).max(APP_CONTROL_TASK_TITLE_LIMIT).optional(),
      externalAgent: z.object({ agentId: externalAgentIdSchema, useWorktree: z.boolean() }).strict().optional(),
      modelSelection: z
        .object({
          providerId: z.string().trim().min(1).max(256),
          modelId: z.string().trim().min(1).max(512),
          options: z
            .object({ reasoningLevel: z.string().trim().min(1).max(64).optional() })
            .strict()
            .optional(),
        })
        .strict().optional(),
      open: z.boolean(),
    })
    .strict()
    .refine(value => Boolean(value.modelSelection) !== Boolean(value.externalAgent), { message: "Choose exactly one model or external agent target." }),
  z
    .object({
      kind: z.literal("read_worker"),
      taskId: taskIdSchema,
      characterLimit: z.number().int().min(1).max(APP_CONTROL_WORKER_RESULT_LIMIT).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("message_worker"),
      taskId: taskIdSchema,
      message: z.string().trim().min(1).max(APP_CONTROL_WORKER_MESSAGE_LIMIT),
    })
    .strict(),
  z.object({ kind: z.literal("stop_worker"), taskId: taskIdSchema }).strict(),
  z
    .object({
      kind: z.literal("record_worker_gate"),
      taskId: taskIdSchema,
      gate: z.enum(APP_CONTROL_WORKFLOW_GATES),
      result: z.enum(["passed", "not_required", "changes_requested"]),
      evidence: z.string().trim().min(1).max(APP_CONTROL_WORKFLOW_EVIDENCE_LIMIT),
    })
    .strict()
    .superRefine((value, context) => {
      const valid = value.gate === "review"
        ? value.result === "passed" || value.result === "changes_requested"
        : value.gate === "fix"
          ? value.result === "passed" || value.result === "not_required"
          : value.result === "passed";
      if (!valid) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["result"],
          message: `Result ${value.result} is not valid for the ${value.gate} gate.`,
        });
      }
    }),
  z.object({ kind: z.literal("complete_worker"), taskId: taskIdSchema }).strict(),
  z.object({ kind: z.literal("archive_worker"), taskId: taskIdSchema }).strict(),
] as const;
