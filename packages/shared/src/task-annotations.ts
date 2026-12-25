import { z } from "zod";
import { orvletWorkspaceRefSchema } from "./orvlet-protocol-legacy-types.js";

// Task annotations stored by the owning Host with a task, keyed by workspace identity and task id:
// user-pinned chapters (specs/session-chapters.md) and agent-suggested follow-up tasks
// (specs/suggested-tasks.md). Agent → Host reverse requests are validated here; UI → Host calls use
// the same record shapes.

export const SUGGESTED_TASK_TITLE_LIMIT = 80;
export const SUGGESTED_TASK_PROMPT_LIMIT = 8_000;
export const SUGGESTED_TASK_REASON_LIMIT = 300;
/** Open suggestions a task may hold; the Host refuses more. */
export const SUGGESTED_TASK_OPEN_LIMIT = 5;
export const CHAPTER_PIN_TITLE_LIMIT = 80;
/** Pinned chapters a task may hold; the Host refuses more. */
export const CHAPTER_PIN_LIMIT = 100;

export const orvletSuggestTaskRequestParamsSchema = z
  .object({
    requestId: z.string().trim().min(1).max(256),
    /** The asking session; the suggestion is stored with this task. */
    sessionId: z.string().trim().min(1).max(256),
    /** Must equal the runtime's own workspace; the Host refuses any other. */
    workspace: orvletWorkspaceRefSchema,
    toolCallId: z.string().trim().min(1).max(256),
    title: z.string().trim().min(1).max(SUGGESTED_TASK_TITLE_LIMIT),
    prompt: z.string().trim().min(1).max(SUGGESTED_TASK_PROMPT_LIMIT),
    reason: z.string().trim().min(1).max(SUGGESTED_TASK_REASON_LIMIT),
  })
  .strict();
export type OrvletSuggestTaskRequestParams = z.infer<typeof orvletSuggestTaskRequestParamsSchema>;

export const orvletSuggestTaskResponseSchema = z.union([
  z.object({ ok: z.literal(true), suggestionId: z.string().min(1) }).strict(),
  z.object({ ok: z.literal(false), errorMessage: z.string() }).strict(),
]);
export type OrvletSuggestTaskResponse = z.infer<typeof orvletSuggestTaskResponseSchema>;

export const orvletDismissSuggestedTaskRequestParamsSchema = z
  .object({
    requestId: z.string().trim().min(1).max(256),
    sessionId: z.string().trim().min(1).max(256),
    workspace: orvletWorkspaceRefSchema,
    suggestionId: z.string().trim().min(1).max(200),
    reason: z.string().trim().max(SUGGESTED_TASK_REASON_LIMIT).optional(),
  })
  .strict();
export type OrvletDismissSuggestedTaskRequestParams = z.infer<
  typeof orvletDismissSuggestedTaskRequestParamsSchema
>;

export const orvletDismissSuggestedTaskResponseSchema = z.union([
  z
    .object({ ok: z.literal(true), status: z.enum(["dismissed", "already_closed", "not_found"]) })
    .strict(),
  z.object({ ok: z.literal(false), errorMessage: z.string() }).strict(),
]);
export type OrvletDismissSuggestedTaskResponse = z.infer<
  typeof orvletDismissSuggestedTaskResponseSchema
>;

export type SuggestedTaskStatus = "open" | "started" | "dismissed";

/** A suggestion as the Host stores it with its task. */
export interface SuggestedTaskRecord {
  suggestionId: string;
  taskId: string;
  toolCallId: string;
  title: string;
  prompt: string;
  reason: string;
  status: SuggestedTaskStatus;
  /** Who closed it: the user (Start task / Dismiss) or the agent (DismissSuggestedTask). */
  closedBy?: "user" | "agent";
  /** The task Start task created. */
  startedTaskId?: string;
  createdAt: number;
  updatedAt: number;
}

/** A message the user pinned as a chapter. */
export interface ChapterPinRecord {
  taskId: string;
  /** Stable key of the pinned conversation row (see specs/session-chapters.md). */
  rowKey: string;
  title: string;
  createdAt: number;
}

/**
 * The account a task uses for one provider (specs/provider-account-switcher.md, "Per-task account").
 * Only names and hints of the provider's accounts; never a key, header value or credential reference.
 */
export interface TaskProviderAccountView {
  providerId: string;
  /** The provider's accounts in the owning Host's provider file; empty when it has none. */
  accounts: Array<{ id: string; name: string; hint?: string }>;
  /** The provider's active account, or null without accounts. */
  activeAccountId: string | null;
  /** The task's own account, or null when the task follows the active account. */
  taskAccountId: string | null;
  /**
   * The account the quota policy started this task on (row 3073), when the user pinned none. It is decided once,
   * at the task's first request, and never changes while the task runs.
   */
  policyAccount?: { accountId: string; reason: string };
}

/** Opaque provider account id (`a-` and 12 hexadecimal characters). */
export const taskProviderAccountIdSchema = z.string().regex(/^a-[0-9a-f]{12}$/u);

export const chapterPinInputSchema = z
  .object({
    rowKey: z.string().trim().min(1).max(256),
    title: z.string().trim().min(1).max(CHAPTER_PIN_TITLE_LIMIT),
  })
  .strict();
