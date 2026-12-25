import { z } from "zod";

export const GIT_CONFLICT_PREVIEW_MAX_TARGETS = 500;
export const GIT_CONFLICT_PREVIEW_MAX_PATHS = 500;
export const GIT_CONFLICT_PREVIEW_OUTPUT_BYTES = 1024 * 1024;
const path = z
  .string()
  .min(1)
  .max(16_384)
  .refine((value) => value.trim().length > 0 && !value.includes("\0"));
export const gitConflictPreviewObjectIdSchema = z
  .string()
  .regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u);
const ref = z
  .string()
  .min(1)
  .max(2048)
  .regex(/^refs\/(?:heads|remotes)\//u)
  .refine(
    (value) =>
      // eslint-disable-next-line no-control-regex -- Literal refs cannot include controls or revision operators.
      !/[\x00-\x20\x7f~^:?*[\\]/u.test(value) && !value.includes("..") && !value.includes("@{"),
  );
export const gitConflictPreviewListRequestSchema = z.object({ workspacePath: path, workspaceIdentity: z.string().max(4096).optional() }).strict();
export const gitConflictPreviewIdentitySchema = z
  .object({
    repoRoot: path,
    gitDirectory: path,
    repositoryId: z.string().regex(/^[a-f0-9]{64}$/u),
    headCommitId: gitConflictPreviewObjectIdSchema,
    headRef: ref.nullable(),
  })
  .strict();
export const gitConflictPreviewTargetSchema = z
  .object({ ref, name: z.string().min(1).max(2048), commitId: gitConflictPreviewObjectIdSchema })
  .strict();
export const gitConflictPreviewTargetsSchema = gitConflictPreviewIdentitySchema
  .extend({
    targets: z.array(gitConflictPreviewTargetSchema).max(GIT_CONFLICT_PREVIEW_MAX_TARGETS),
    truncated: z.boolean(),
  })
  .strict();
export const gitConflictPreviewRequestSchema = gitConflictPreviewIdentitySchema
  .extend({ workspacePath: path, workspaceIdentity: z.string().max(4096).optional(), targetRef: ref, targetCommitId: gitConflictPreviewObjectIdSchema })
  .strict();
export const gitConflictPreviewResultSchema = z
  .object({
    headCommitId: gitConflictPreviewObjectIdSchema,
    targetCommitId: gitConflictPreviewObjectIdSchema,
    targetRef: ref,
    status: z.enum(["clean", "conflicts", "stale", "unsupported"]),
    reason: z.string().max(4096),
    conflicts: z.array(path).max(GIT_CONFLICT_PREVIEW_MAX_PATHS),
    messages: z
      .array(
        z
          .object({
            kind: z.string().max(200),
            text: z.string().max(4096),
            paths: z.array(path).max(GIT_CONFLICT_PREVIEW_MAX_PATHS),
          })
          .strict(),
      )
      .max(GIT_CONFLICT_PREVIEW_MAX_PATHS),
    computedAt: z.number().int().nonnegative(),
  })
  .strict();
export type GitConflictPreviewListRequest = z.infer<typeof gitConflictPreviewListRequestSchema>;
export type GitConflictPreviewIdentity = z.infer<typeof gitConflictPreviewIdentitySchema>;
export type GitConflictPreviewTargets = z.infer<typeof gitConflictPreviewTargetsSchema>;
export type GitConflictPreviewTarget = z.infer<typeof gitConflictPreviewTargetSchema>;
export type GitConflictPreviewRequest = z.infer<typeof gitConflictPreviewRequestSchema>;
export type GitConflictPreviewResult = z.infer<typeof gitConflictPreviewResultSchema>;

/** Cherry-pick dry run (specs/git-conflict-preview.md, "Cherry-pick dry run"). */
export const GIT_CHERRY_PICK_PREVIEW_MAX_COMMITS = 20;
const commitList = z
  .array(gitConflictPreviewObjectIdSchema)
  .min(1)
  .max(GIT_CHERRY_PICK_PREVIEW_MAX_COMMITS);
export const gitCherryPickPreviewRequestSchema = z
  .object({
    workspacePath: path,
    workspaceIdentity: z.string().max(4096).optional(),
    headCommitId: gitConflictPreviewObjectIdSchema,
    commits: commitList,
  })
  .strict();
export const gitCherryPickPreviewStepSchema = z
  .object({
    commitId: gitConflictPreviewObjectIdSchema,
    status: z.enum(["clean", "conflicts", "not-computed"]),
    conflicts: z.array(path).max(GIT_CONFLICT_PREVIEW_MAX_PATHS),
    messages: gitConflictPreviewResultSchema.shape.messages,
  })
  .strict();
export const gitCherryPickPreviewResultSchema = z
  .object({
    headCommitId: gitConflictPreviewObjectIdSchema,
    status: z.enum(["clean", "conflicts", "stale", "unsupported"]),
    reason: z.string().max(4096),
    steps: z.array(gitCherryPickPreviewStepSchema).max(GIT_CHERRY_PICK_PREVIEW_MAX_COMMITS),
    computedAt: z.number().int().nonnegative(),
  })
  .strict();
export const gitCherryPickRequestSchema = z
  .object({
    workspacePath: path,
    workspaceIdentity: z.string().max(4096).optional(),
    expectedHead: gitConflictPreviewObjectIdSchema,
    commits: commitList,
    confirmed: z.literal(true),
  })
  .strict();
export const gitCherryPickResultSchema = z
  .object({
    status: z.enum(["completed", "conflicts"]),
    headCommitId: gitConflictPreviewObjectIdSchema,
    backupRef: z.string().min(1).max(1024),
    conflictedPaths: z.array(path).max(GIT_CONFLICT_PREVIEW_MAX_PATHS),
    message: z.string().max(4096),
  })
  .strict();
export type GitCherryPickPreviewRequest = z.infer<typeof gitCherryPickPreviewRequestSchema>;
export type GitCherryPickPreviewStep = z.infer<typeof gitCherryPickPreviewStepSchema>;
export type GitCherryPickPreviewResult = z.infer<typeof gitCherryPickPreviewResultSchema>;
export type GitCherryPickRequest = z.infer<typeof gitCherryPickRequestSchema>;
export type GitCherryPickResult = z.infer<typeof gitCherryPickResultSchema>;
