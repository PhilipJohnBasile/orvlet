// Automatic default-branch pull (specs/worktrees.md, "Keep the default branch current", row 3040).
// Pure: the request and result shapes shared by the Host service and the sidebar.
import { z } from "zod";

const text = z.string().trim().min(1).max(4096);

export const gitDefaultBranchPullRequestSchema = z
  .object({
    workspacePath: text,
    workspaceIdentity: text.optional(),
    remoteSessionId: text.optional(),
    /** True while a task in this project is running: the pull is skipped, never queued. */
    taskRunning: z.boolean().optional(),
  })
  .strict();

export const gitDefaultBranchPullResultSchema = z
  .object({
    /** updated: fast-forwarded; current: already up to date; skipped: a rule said no; failed: Git said no. */
    status: z.enum(["updated", "current", "skipped", "failed"]),
    /** One sentence the user can read, never a retry promise. */
    message: z.string().max(2048),
    branch: z.string().max(4096).nullable(),
    beforeHead: z.string().max(64).nullable(),
    afterHead: z.string().max(64).nullable(),
  })
  .strict();

export type GitDefaultBranchPullRequest = z.input<typeof gitDefaultBranchPullRequestSchema>;
export type GitDefaultBranchPullResult = z.infer<typeof gitDefaultBranchPullResultSchema>;
