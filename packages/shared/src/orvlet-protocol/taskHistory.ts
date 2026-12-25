// Deleting a task's history (specs/task-history-deletion.md): Host → CLI method answered by the agent
// process that owns the task's workspace. It closes the tasks if open, deletes their session trees
// from the session store with freed pages zeroed, and removes their per-session files.
import { z } from "zod";

export const orvletTaskHistoryMethods = {
  delete: "task/deleteHistory",
} as const;

export const orvletTaskHistoryDeleteParamsSchema = z
  .object({
    workspacePath: z.string().min(1).max(4096),
    workspaceIdentity: z.string().trim().min(1).max(4096).optional(),
    taskIds: z.array(z.string().trim().min(1).max(200)).min(1).max(500),
  })
  .strict();
export type OrvletTaskHistoryDeleteParams = z.infer<typeof orvletTaskHistoryDeleteParamsSchema>;

export const orvletTaskHistoryDeleteResultSchema = z
  .object({
    /** Tasks whose history is gone: deleted now, or already absent from this store. */
    deletedTaskIds: z.array(z.string().max(200)).max(500),
    /** Every session removed now (the tasks and their child sessions). */
    deletedSessionIds: z.array(z.string().max(200)).max(50_000),
    /** Tasks the store refused (open in another process, another workspace); kept for a retry. */
    refused: z.array(z.object({ taskId: z.string().max(200), reason: z.string().max(500) }).strict()).max(500),
    /** False when another process kept reading the database and its log could not be cleared yet. */
    walCleared: z.boolean(),
    /**
     * Git step checkpoints (row 3408) of the deleted tasks that could not be removed now. They are in
     * Orvlet's own checkpoint store, never the user's repository, and the background sweep retries them.
     */
    checkpointRefsKept: z.number().int().min(0).max(1_000_000).optional(),
  })
  .strict();
export type OrvletTaskHistoryDeleteResult = z.infer<typeof orvletTaskHistoryDeleteResultSchema>;
