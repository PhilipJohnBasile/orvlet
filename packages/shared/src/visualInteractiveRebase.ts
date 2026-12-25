/**
 * Visual interactive rebase and hunk picking contracts (specs/visual-interactive-rebase.md).
 * The Host validates every request with these schemas and builds the rebase todo itself; plans only
 * carry commit ids the Host listed, actions and messages.
 */
import { z } from "zod";

export const REBASE_MAX_COMMITS = 100;
export const REBASE_MESSAGE_MAX_CHARS = 20_000;
export const COMMIT_HUNKS_MAX_FILES = 200;
export const COMMIT_HUNKS_MAX_HUNKS = 2_000;

const workspacePath = z
  .string()
  .min(1)
  .max(16_384)
  .refine((value) => !value.includes("\0"));
export const gitObjectIdSchema = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u);
const workspaceRequest = { workspacePath, workspaceIdentity: z.string().max(4096).optional() };

export type RebaseTodoAction = "pick" | "reword" | "edit" | "squash" | "fixup" | "drop";
export const rebaseTodoActionSchema = z.enum(["pick", "reword", "edit", "squash", "fixup", "drop"]);

export const rebaseTodoItemSchema = z
  .object({
    commitId: gitObjectIdSchema,
    shortId: z.string().min(4).max(64),
    author: z.string().max(256),
    subject: z.string().max(1024),
    action: rebaseTodoActionSchema,
    /** New message for reword (required) or squash (optional). */
    message: z.string().max(REBASE_MESSAGE_MAX_CHARS).optional(),
  })
  .strict();
export type RebaseTodoItem = z.infer<typeof rebaseTodoItemSchema>;

export const rebasePlanSchema = z
  .object({
    branch: z.string().min(1).max(1024),
    baseCommitId: gitObjectIdSchema,
    headCommitId: gitObjectIdSchema,
    todos: z.array(rebaseTodoItemSchema).min(1).max(REBASE_MAX_COMMITS),
  })
  .strict();
export type RebasePlan = z.infer<typeof rebasePlanSchema>;

export const gitRebasePlanRequestSchema = z
  .object({ ...workspaceRequest, baseCommit: gitObjectIdSchema })
  .strict();
export type GitRebasePlanRequest = z.infer<typeof gitRebasePlanRequestSchema>;

export const gitRebaseStartRequestSchema = z
  .object({ ...workspaceRequest, plan: rebasePlanSchema, confirmed: z.literal(true) })
  .strict();
export type GitRebaseStartRequest = z.infer<typeof gitRebaseStartRequestSchema>;

export const gitRebaseStateRequestSchema = z.object(workspaceRequest).strict();
export type GitRebaseStateRequest = z.infer<typeof gitRebaseStateRequestSchema>;

export const gitRebaseStatusSchema = z.enum([
  "idle",
  "in-progress",
  "conflicts",
  "stopped",
  "completed",
]);
export type GitRebaseStatus = z.infer<typeof gitRebaseStatusSchema>;

export const gitRebaseStateSchema = z
  .object({
    status: gitRebaseStatusSchema,
    branch: z.string().max(1024).nullable(),
    headCommitId: gitObjectIdSchema.nullable(),
    ontoCommitId: gitObjectIdSchema.nullable(),
    originalHeadCommitId: gitObjectIdSchema.nullable(),
    stoppedCommitId: gitObjectIdSchema.nullable(),
    doneCount: z.number().int().nonnegative(),
    remainingCount: z.number().int().nonnegative(),
    conflictedPaths: z.array(z.string().max(16_384)).max(1_000),
    backupRef: z.string().max(1024).nullable(),
    /** Plain-English description of what happened, bounded. */
    message: z.string().max(4096),
  })
  .strict();
export type GitRebaseState = z.infer<typeof gitRebaseStateSchema>;

export const gitOperationControlRequestSchema = z
  .object({
    ...workspaceRequest,
    operation: z.enum(["rebase", "cherry-pick"]),
    action: z.enum(["continue", "skip", "abort"]),
    confirmed: z.literal(true),
  })
  .strict();
export type GitOperationControlRequest = z.infer<typeof gitOperationControlRequestSchema>;
export const gitOperationControlResultSchema = z
  .object({
    operation: z.enum(["rebase", "cherry-pick"]),
    /** `completed` or `aborted` when the operation ended; otherwise it is still in progress. */
    status: z.enum(["completed", "aborted", "conflicts", "stopped"]),
    headCommitId: gitObjectIdSchema.nullable(),
    conflictedPaths: z.array(z.string().max(16_384)).max(1_000),
    message: z.string().max(4096),
  })
  .strict();
export type GitOperationControlResult = z.infer<typeof gitOperationControlResultSchema>;

export const gitCommitHunksRequestSchema = z
  .object({ ...workspaceRequest, commitId: gitObjectIdSchema })
  .strict();
export type GitCommitHunksRequest = z.infer<typeof gitCommitHunksRequestSchema>;

const hunkLineSchema = z
  .object({
    kind: z.enum(["context", "add", "remove"]),
    text: z.string(),
    noNewlineAtEnd: z.boolean(),
  })
  .strict();
const hunkSchema = z
  .object({
    oldStart: z.number().int().nonnegative(),
    oldLines: z.number().int().nonnegative(),
    newStart: z.number().int().nonnegative(),
    newLines: z.number().int().nonnegative(),
    section: z.string(),
    lines: z.array(hunkLineSchema),
    fingerprint: z.string().min(1).max(64),
  })
  .strict();
export const gitCommitHunkFileSchema = z
  .object({
    path: z.string().min(1).max(16_384),
    oldPath: z.string().max(16_384).nullable(),
    isBinary: z.boolean(),
    isNewFile: z.boolean(),
    isDeletedFile: z.boolean(),
    hunks: z.array(hunkSchema),
  })
  .strict();
export const gitCommitHunksResultSchema = z
  .object({
    commitId: gitObjectIdSchema,
    subject: z.string().max(1024),
    files: z.array(gitCommitHunkFileSchema).max(COMMIT_HUNKS_MAX_FILES),
    truncated: z.boolean(),
  })
  .strict();
export type GitCommitHunksResult = z.infer<typeof gitCommitHunksResultSchema>;
export type GitCommitHunkFile = z.infer<typeof gitCommitHunkFileSchema>;

export const gitHunkPickSelectionSchema = z
  .object({
    path: z.string().min(1).max(16_384),
    oldStart: z.number().int().nonnegative(),
    oldLines: z.number().int().nonnegative(),
    newStart: z.number().int().nonnegative(),
    newLines: z.number().int().nonnegative(),
    fingerprint: z.string().min(1).max(64),
  })
  .strict();
export const gitPickCommitHunksRequestSchema = z
  .object({
    ...workspaceRequest,
    commitId: gitObjectIdSchema,
    hunks: z.array(gitHunkPickSelectionSchema).min(1).max(COMMIT_HUNKS_MAX_HUNKS),
    message: z.string().trim().min(1).max(REBASE_MESSAGE_MAX_CHARS),
    confirmed: z.literal(true),
  })
  .strict();
export type GitPickCommitHunksRequest = z.infer<typeof gitPickCommitHunksRequestSchema>;
export const gitPickCommitHunksResultSchema = z
  .object({ commitId: gitObjectIdSchema, pickedHunks: z.number().int().positive() })
  .strict();
export type GitPickCommitHunksResult = z.infer<typeof gitPickCommitHunksResultSchema>;

/** Checks a plan's structure; the Host separately checks it against the live repository. */
export function validateRebasePlan(todos: readonly RebaseTodoItem[]): {
  ok: boolean;
  reason?: string;
} {
  if (todos.length === 0) return { ok: false, reason: "The plan has no commits." };
  const firstKept = todos.find((todo) => todo.action !== "drop");
  if (!firstKept) {
    return { ok: false, reason: "Every commit is dropped. Keep at least one commit." };
  }
  if (firstKept.action === "squash" || firstKept.action === "fixup") {
    return {
      ok: false,
      reason: "The first kept commit cannot be squashed or fixed up: it has no earlier commit in the plan.",
    };
  }
  const reword = todos.find((todo) => todo.action === "reword" && !todo.message?.trim());
  if (reword) {
    return { ok: false, reason: `Enter the new message for ${reword.shortId}.` };
  }
  const ids = new Set(todos.map((todo) => todo.commitId));
  if (ids.size !== todos.length) return { ok: false, reason: "A commit appears twice in the plan." };
  return { ok: true };
}

/** Moves one todo; out-of-range indexes return the list unchanged. */
export function reorderRebaseTodos<T>(todos: readonly T[], fromIndex: number, toIndex: number): T[] {
  if (fromIndex < 0 || fromIndex >= todos.length || toIndex < 0 || toIndex >= todos.length) {
    return [...todos];
  }
  const next = [...todos];
  const [moved] = next.splice(fromIndex, 1);
  next.splice(toIndex, 0, moved!);
  return next;
}

export function updateRebaseTodoAction(
  todos: readonly RebaseTodoItem[],
  commitId: string,
  action: RebaseTodoAction,
  message?: string,
): RebaseTodoItem[] {
  return todos.map((todo) =>
    todo.commitId === commitId ? { ...todo, action, ...(message !== undefined ? { message } : {}) } : todo,
  );
}

/** Counts of kept, squashed, dropped and edited commits after the plan runs. */
export function computeRebaseOutcomePreview(todos: readonly RebaseTodoItem[]): {
  preservedCommits: number;
  squashedCount: number;
  droppedCount: number;
  editedCount: number;
} {
  let preservedCommits = 0;
  let squashedCount = 0;
  let droppedCount = 0;
  let editedCount = 0;
  for (const todo of todos) {
    if (todo.action === "drop") droppedCount += 1;
    else if (todo.action === "squash" || todo.action === "fixup") squashedCount += 1;
    else {
      preservedCommits += 1;
      if (todo.action === "edit" || todo.action === "reword") editedCount += 1;
    }
  }
  return { preservedCommits, squashedCount, droppedCount, editedCount };
}
