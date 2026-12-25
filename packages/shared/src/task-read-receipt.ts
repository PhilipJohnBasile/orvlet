// The read/unread receipt of a local task (ledger row 1840; specs/task-quick-actions.md, "Read-state
// receipts"). One receipt per task: whether it has an unread result (and when the first unread result
// arrived), plus an opaque revision. The app, the CLI and the bridge's protocol clients read the receipt
// and change it only with the revision they actually saw; a stale revision is a conflict that returns the
// current receipt. The revision advances when the read state changes, which happens only when a client
// changes it or a new visible result is delivered to a task that was read.
import { z } from "zod";

/** Opaque to clients: compare for equality, send back unchanged. */
export const taskReadRevisionSchema = z.string().regex(/^rv1\.[0-9a-z]{1,13}$/u);

export const taskReadReceiptSchema = z
  .object({
    taskId: z.string().min(1).max(200),
    state: z.enum(["read", "unread"]),
    /** When the first unread result arrived; present only while the task is unread. */
    firstUnreadAt: z.number().int().nonnegative().optional(),
    revision: taskReadRevisionSchema,
  })
  .strict();
export type TaskReadReceipt = z.infer<typeof taskReadReceiptSchema>;

/** A client changes the receipt: the state it wants and the revision it saw. */
export const taskReadReceiptUpdateSchema = z
  .object({
    taskId: z.string().min(1).max(200),
    read: z.boolean(),
    revision: taskReadRevisionSchema,
  })
  .strict();
export type TaskReadReceiptUpdate = z.infer<typeof taskReadReceiptUpdateSchema>;

export type TaskReadReceiptUpdateResult =
  | { status: "ok"; receipt: TaskReadReceipt }
  /** The revision was not the current one: nothing changed; `receipt` is the current state. */
  | { status: "conflict"; receipt: TaskReadReceipt };

export function formatTaskReadRevision(counter: number): string {
  return `rv1.${Math.max(0, Math.floor(counter)).toString(36)}`;
}

export function parseTaskReadRevision(revision: string): number | null {
  const match = /^rv1\.([0-9a-z]{1,13})$/u.exec(revision);
  if (!match) return null;
  const value = Number.parseInt(match[1]!, 36);
  return Number.isSafeInteger(value) ? value : null;
}

/** The receipt a task's metadata describes. */
export function taskReadReceiptOf(task: { taskId: string; unreadAt?: number; readRevision?: string }): TaskReadReceipt {
  return {
    taskId: task.taskId,
    state: typeof task.unreadAt === "number" ? "unread" : "read",
    ...(typeof task.unreadAt === "number" ? { firstUnreadAt: task.unreadAt } : {}),
    revision: task.readRevision ?? formatTaskReadRevision(0),
  };
}
