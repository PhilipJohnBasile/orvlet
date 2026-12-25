// ============================================================
// Plan Mode Tools - plan approval flow
// ============================================================

import { z } from "zod";
import { contractInteger } from "../schema-integer.js";
import type { CollaborationMode } from "../interfaces/session.port.js";
import type { TraceContext } from "../tracing/tracer.js";
import { lazyToolJsonSchema } from "./json-schema.js";
import { TodoItemSchema } from "./todo.js";

export const ENTER_PLAN_MODE_TOOL_NAME = "EnterPlanMode";
export const EXIT_PLAN_MODE_TOOL_NAME = "ExitPlanMode";

export const PLAN_MODE_MAX_PLAN_CHARS = 20_000;

export const EnterPlanModeInputSchema = z.object({}).strict();
export type EnterPlanModeInput = z.infer<typeof EnterPlanModeInputSchema>;
export const EnterPlanModeInputJsonSchema = lazyToolJsonSchema(EnterPlanModeInputSchema);

export const EnterPlanModeOutputSchema = z
  .object({
    message: z.string().min(1).describe("Confirmation that plan mode was entered."),
    previousMode: z
      .enum(["plan", "build", "edit", "yolo", "turbo", "auto"])
      .describe("Session mode before EnterPlanMode ran."),
    mode: z.enum(["plan", "build", "edit", "yolo", "turbo", "auto"]).describe("Current permission mode."),
    planEnabled: z.boolean().optional(),
    previousPlanEnabled: z.boolean().optional(),
  })
  .strict();
export type EnterPlanModeOutput = z.infer<typeof EnterPlanModeOutputSchema>;
export const EnterPlanModeOutputJsonSchema = lazyToolJsonSchema(EnterPlanModeOutputSchema);

export const ExitPlanModeAllowedPromptSchema = z
  .object({
    tool: z.enum(["Bash"]).describe("The tool this prompt applies to"),
    prompt: z
      .string()
      .describe('Semantic description of the action, e.g. "run tests", "install dependencies"'),
  })
  .strict();
export type ExitPlanModeAllowedPrompt = z.infer<typeof ExitPlanModeAllowedPromptSchema>;

// The plan file must retain the final approved original string; an empty scan is only considered after trimming. The following is not a schema-transform stage of the plan rewrite.
const ExitPlanModePlanSchema = z
  .string()
  .min(1)
  .max(PLAN_MODE_MAX_PLAN_CHARS)
  .refine((value) => value.trim().length > 0, {
    message: "String must contain at least 1 character(s)",
  })
  .describe("The implementation plan to present to the user for approval.");

/**
 * A comment the user left on one block of the plan while approving or revising it
 * (specs/plan-approval.md). `blockExcerpt` is the start of the commented block, so the model can
 * tell which part is meant even when block numbering drifts.
 */
export const PlanApprovalCommentSchema = z
  .object({
    blockIndex: contractInteger().nonnegative(),
    blockExcerpt: z.string().max(300),
    comment: z.string().trim().min(1).max(2_000),
  })
  .strict();
export type PlanApprovalComment = z.infer<typeof PlanApprovalCommentSchema>;
export const PLAN_APPROVAL_MAX_COMMENTS = 50;

/** One line per comment, quoting the start of the block it is about (specs/plan-approval.md). */
export function formatPlanApprovalComments(
  comments: readonly PlanApprovalComment[] | undefined,
): string {
  if (!comments || comments.length === 0) return "";
  return comments
    .map((entry) => {
      const excerpt = entry.blockExcerpt.replace(/\s+/g, " ").trim();
      const where = excerpt ? `On block ${entry.blockIndex + 1} ("${excerpt}")` : `On block ${entry.blockIndex + 1}`;
      return `- ${where}: ${entry.comment.trim()}`;
    })
    .join("\n");
}

export const ExitPlanModeInputSchema = z
  .object({
    plan: ExitPlanModePlanSchema,
    allowedPrompts: z
      .array(ExitPlanModeAllowedPromptSchema)
      .optional()
      .describe(
        "Prompt-based permissions needed to implement the plan. These describe categories of actions rather than specific commands.",
      ),
  })
  .catchall(z.unknown());
export type ExitPlanModeInput = z.infer<typeof ExitPlanModeInputSchema>;
export const ExitPlanModeInputJsonSchema = lazyToolJsonSchema(ExitPlanModeInputSchema);

export const ExitPlanModeOutputSchema = z
  .object({
    plan: z.string().nullable().describe("The plan that was approved by the user."),
    approved: z.literal(true).describe("True when the user approved exiting plan mode."),
    previousMode: z
      .enum(["plan", "build", "edit", "yolo", "turbo", "auto"])
      .describe("Previous permission mode."),
    planEnabled: z.boolean().optional(),
    previousPlanEnabled: z.boolean().optional(),
    mode: z
      .enum(["build", "edit", "yolo", "turbo", "auto"])
      .describe("Current session mode after exiting plan mode."),
    allowedPrompts: z.array(ExitPlanModeAllowedPromptSchema).optional(),
    /** Comments the user attached when approving (specs/plan-approval.md). */
    approvalComments: z.array(PlanApprovalCommentSchema).max(PLAN_APPROVAL_MAX_COMMENTS).optional(),
    /** The short note the user typed with the approval (specs/app-ui-refresh-2026-10.md §9). */
    approvalNote: z.string().max(500).optional(),
    /** The user edited the plan before approving it; `plan` is the edited version. */
    planEditedByUser: z.boolean().optional(),
    /** The user chose to implement the plan in a fresh task that carries only the plan (row 1839). */
    implementInFreshContext: z.boolean().optional(),
    /** The todo list seeded from the approved plan's steps (specs/plan-approval.md). */
    todos: z.array(TodoItemSchema).max(50).optional(),
  })
  .strict();
export type ExitPlanModeOutput = z.infer<typeof ExitPlanModeOutputSchema>;
export const ExitPlanModeOutputJsonSchema = lazyToolJsonSchema(ExitPlanModeOutputSchema);

export interface SessionModeTransitionInput {
  toolCallId?: string;
  traceContext?: TraceContext;
}

export interface EnterPlanModeTransitionResult {
  mode: CollaborationMode;
  previousMode: CollaborationMode;
  planEnabled?: boolean;
  previousPlanEnabled?: boolean;
}

export interface ExitPlanModeTransitionResult {
  mode: Exclude<CollaborationMode, "plan">;
  previousMode: CollaborationMode;
  planEnabled?: boolean;
  previousPlanEnabled?: boolean;
}

export interface SessionModePort {
  supportsPermissionFullAccess?(): boolean;
  isPlanEnabled?(): boolean;
  /** Name of a read-only main-agent profile (specs/agent-profiles.md), or undefined. */
  getReadOnlyProfileName?(): string | undefined;
  getMode(): CollaborationMode;
  getPrePlanMode(): Exclude<CollaborationMode, "plan"> | undefined;
  enterPlanMode(input?: SessionModeTransitionInput): Promise<EnterPlanModeTransitionResult>;
  exitPlanMode(input?: SessionModeTransitionInput): Promise<ExitPlanModeTransitionResult>;
}
