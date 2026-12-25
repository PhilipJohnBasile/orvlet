import { z } from "zod";

/** Compact owning-Host journal; no setup output or submitted input (specs/worktrees.md). */
export const gitWorktreeReadinessSchema = z
  .object({
    version: z.literal(1),
    generation: z.string().min(1).max(64),
    ownerId: z.string().min(1).max(64),
    phase: z.enum([
      "creating",
      "copying",
      "setup",
      "ready",
      "blocked",
      "interrupted",
      "missing-checkout",
    ]),
    reason: z.enum([
      "creating",
      "copying",
      "running",
      "complete",
      "not-configured",
      "untrusted",
      "invalid",
      "setup-failed",
      "setup-cancelled",
      "setup-interrupted",
      "copy-failed",
      "carry-failed",
      "checkout-missing",
      "metadata-invalid",
    ]),
    updatedAt: z.string().datetime(),
    setupContentHash: z.string().max(128).optional(),
    runId: z.string().max(256).optional(),
    checkoutHead: z
      .string()
      .regex(/^[a-f0-9]{40,64}$/)
      .optional(),
    checkoutDirty: z.boolean().optional(),
    copyIncludedFiles: z.boolean().optional(),
    /** Binds deferred recovery setup to its verified capture journal. */
    recoveryId: z.string().uuid().optional(),
  })
  .strict();

export type GitWorktreeReadiness = z.infer<typeof gitWorktreeReadinessSchema>;

export interface GitWorktreeReadinessRequest {
  /** The worktree's own workspace, including when its directory is missing. */
  workspacePath: string;
  workspaceIdentity?: string;
}

export interface GitWorktreeRetrySetupRequest extends GitWorktreeReadinessRequest {
  expectedGeneration: string;
}

export interface GitWorktreeRepairRequest extends GitWorktreeRetrySetupRequest {
  /** Explicit acknowledgement that files lost outside Git cannot be recovered by checkout repair. */
  confirmCommittedFilesOnly: true;
}

export const worktreeReadinessRequestSchema = z
  .object({
    requestId: z.string().min(1).max(256),
    sessionId: z.string().min(1).max(256),
    workspace: z.object({
      workspacePath: z.string().min(1).max(4096),
      workspaceIdentity: z.string().max(4096).optional(),
      workspaceKey: z.string().max(4096).optional(),
    }),
    wait: z.boolean().optional(),
  })
  .strict();

export const worktreeReadinessResponseSchema = z
  .object({
    readiness: gitWorktreeReadinessSchema.nullable(),
  })
  .strict();

export type WorktreeReadinessProtocolRequest = z.infer<typeof worktreeReadinessRequestSchema>;
