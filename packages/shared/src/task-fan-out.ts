import { z } from "zod";
import { submissionModeSchema } from "./orvlet-protocol-v4/submission.js";
import { permissionProfileRequestSchema } from "./permission-profiles.js";
import { modelSelectionSchema, type ModelSelection } from "./model-selection.js";

/** Row 3141 (specs/task-fan-out-row3141.md): one ordinary task per selected model. */
export const TASK_FAN_OUT_MIN_MODELS = 2;
export const TASK_FAN_OUT_MAX_PROMPT_CHARS = 100_000;
export const TASK_FAN_OUT_MAX_REQUEST_BYTES = 4 * 1024 * 1024;
export const TASK_FAN_OUT_MAX_ATTACHMENTS = 100;

const BATCH_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{7,63}$/;
const ENTRY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export const taskFanOutModeSchema = submissionModeSchema;
export type TaskFanOutMode = z.infer<typeof taskFanOutModeSchema>;

export const taskFanOutAttachmentSchema = z
  .object({
    /** A reference the owning Host prepared; a local Host uses the file's path. */
    ref: z.string().trim().min(1),
    fileName: z.string().trim().min(1),
    mime: z.string().trim().min(1),
    bytes: z.number().int().nonnegative(),
  })
  .strict();
export type TaskFanOutAttachment = z.infer<typeof taskFanOutAttachmentSchema>;

export const taskFanOutEntryRequestSchema = z
  .object({
    /** Stable for this model in this batch; retries reuse it. */
    entryId: z.string().regex(ENTRY_ID_PATTERN),
    modelSelection: modelSelectionSchema,
  })
  .strict();
export type TaskFanOutEntryRequest = z.infer<typeof taskFanOutEntryRequestSchema>;

export const taskFanOutRequestSchema = z
  .object({
    /** The idempotency key of the whole fan-out. A retry sends the same id. */
    batchId: z.string().regex(BATCH_ID_PATTERN),
    workspacePath: z.string().trim().min(1),
    workspaceIdentity: z.string().trim().min(1).optional(),
    remoteSessionId: z.string().trim().min(1).optional(),
    prompt: z.string().min(1).max(TASK_FAN_OUT_MAX_PROMPT_CHARS).refine((text) => text.trim().length > 0),
    /** Worktree branch/task title; the prompt's first line when absent. */
    title: z.string().trim().min(1).max(200).optional(),
    /** Empty or absent means the Host's configured worktree base. */
    baseRef: z.string().trim().min(1).max(200).optional(),
    mode: taskFanOutModeSchema,
    permissionProfile: permissionProfileRequestSchema.optional(),
    toolDenylist: z.array(z.string().trim().min(1).max(200)).max(1000).optional(),
    agentProfile: z.string().trim().min(1).max(200).optional(),
    attachments: z.array(taskFanOutAttachmentSchema).max(TASK_FAN_OUT_MAX_ATTACHMENTS).optional(),
    entries: z.array(taskFanOutEntryRequestSchema).min(TASK_FAN_OUT_MIN_MODELS),
  })
  .strict()
  .superRefine((value, context) => {
    if (new TextEncoder().encode(JSON.stringify(value)).byteLength > TASK_FAN_OUT_MAX_REQUEST_BYTES) {
      context.addIssue({ code: "custom", message: "The fan-out request exceeds 4 MiB." });
    }
  });
export type TaskFanOutRequest = z.infer<typeof taskFanOutRequestSchema>;

export const taskFanOutEntryStatusSchema = z.enum(["pending", "created", "failed"]);
export type TaskFanOutEntryStatus = z.infer<typeof taskFanOutEntryStatusSchema>;

export const taskFanOutEntryResultSchema = z
  .object({
    entryId: z.string().regex(ENTRY_ID_PATTERN),
    providerId: z.string().trim().min(1),
    modelId: z.string().trim().min(1),
    status: taskFanOutEntryStatusSchema,
    taskId: z.string().trim().min(1).optional(),
    creationOperationId: z.string().trim().min(1).optional(),
    creationPending: z.enum(["worktree", "task"]).optional(),
    worktreePath: z.string().trim().min(1).optional(),
    branch: z.string().trim().min(1).optional(),
    error: z.string().min(1).optional(),
  })
  .strict();
export type TaskFanOutEntryResult = z.infer<typeof taskFanOutEntryResultSchema>;

export const taskFanOutStatusSchema = z.enum(["started", "partial", "failed"]);
export type TaskFanOutStatus = z.infer<typeof taskFanOutStatusSchema>;

export const taskFanOutResultSchema = z
  .object({
    batchId: z.string().regex(BATCH_ID_PATTERN),
    workspacePath: z.string().trim().min(1),
    workspaceIdentity: z.string().trim().min(1).optional(),
    status: taskFanOutStatusSchema,
    request: taskFanOutRequestSchema.optional(),
    createdAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative(),
    entries: z.array(taskFanOutEntryResultSchema).min(TASK_FAN_OUT_MIN_MODELS),
  })
  .strict();
export type TaskFanOutResult = z.infer<typeof taskFanOutResultSchema>;

export type TaskFanOutValidation<T> = { ok: true; value: T } | { ok: false; message: string };

function firstIssue(error: z.ZodError): string {
  const issue = error.issues[0];
  return issue?.message ?? "The request is not valid.";
}

export function validateTaskFanOutRequest(input: unknown): TaskFanOutValidation<TaskFanOutRequest> {
  const parsed = taskFanOutRequestSchema.safeParse(input);
  if (!parsed.success) return { ok: false, message: firstIssue(parsed.error) };
  const value = parsed.data;
  const entryIds = new Set<string>();
  const models = new Set<string>();
  for (const entry of value.entries) {
    if (entryIds.has(entry.entryId)) return { ok: false, message: "Each model in a fan-out needs its own entry id." };
    entryIds.add(entry.entryId);
    const modelKey = `${entry.modelSelection.providerId}/${entry.modelSelection.modelId}`;
    if (models.has(modelKey)) return { ok: false, message: "Select each model once." };
    models.add(modelKey);
  }
  if (value.workspaceIdentity !== undefined && !value.workspaceIdentity.trim()) {
    return { ok: false, message: "A workspace identity cannot be blank." };
  }
  return { ok: true, value };
}

export function validateTaskFanOutResult(input: unknown): TaskFanOutValidation<TaskFanOutResult> {
  const parsed = taskFanOutResultSchema.safeParse(input);
  if (!parsed.success) return { ok: false, message: firstIssue(parsed.error) };
  return { ok: true, value: parsed.data };
}

/** The ordinary task title used for the worktree slug and the task list. */
export function defaultTaskFanOutTitle(prompt: string): string {
  const firstLine = prompt
    .split("\n")
    .map((line) => line.trim())
    .find(Boolean);
  return (firstLine ?? "Several models").slice(0, 80);
}

/** A model's short label for the dialog and the worktree branch title. */
export function taskFanOutModelLabel(selection: ModelSelection): string {
  return selection.modelId;
}
