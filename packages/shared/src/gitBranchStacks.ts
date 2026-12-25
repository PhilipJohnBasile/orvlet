import { z } from "zod";

/** Runtime-validated Git branch stacks protocol (specs/git-branch-stacks.md). */
export const GIT_BRANCH_STACK_MAX_BRANCHES = 300;
export const GIT_BRANCH_STACK_MAX_COMMITS_PER_BRANCH = 500;

const workspacePath = z
  .string()
  .min(1)
  .max(16_384)
  .refine((value) => !value.includes("\0"));
const workspaceIdentity = z.string().max(4096).optional();
const workspaceRequest = { workspacePath, workspaceIdentity };
const branchName = z
  .string()
  .min(1)
  .max(1024)
  .refine((value) => !value.includes("\0"));
const objectId = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u);

export const gitBranchStackCommitSchema = z
  .object({
    commitId: objectId,
    shortId: z.string().min(4).max(64),
    subject: z.string().max(1024),
  })
  .strict();
export type GitBranchStackCommit = z.infer<typeof gitBranchStackCommitSchema>;

export const gitBranchStackLinkSchema = z
  .object({
    branch: branchName,
    parentBranch: branchName,
    /** The last known parent head from which this child diverged. */
    baseCommitId: objectId,
  })
  .strict();
export type GitBranchStackLink = z.infer<typeof gitBranchStackLinkSchema>;

export const gitBranchStackEntrySchema = z
  .object({
    branch: branchName,
    headCommitId: objectId,
    parentBranch: branchName.nullable(),
    baseCommitId: objectId.nullable(),
    missingParent: z.boolean(),
    worktreePath: z.string().max(16_384).nullable(),
    dirty: z.boolean().nullable(),
  })
  .strict();
export type GitBranchStackEntry = z.infer<typeof gitBranchStackEntrySchema>;

export const gitBranchStackOperationStatusSchema = z.enum([
  "running",
  "conflicts",
  "interrupted",
  "recovery-required",
  "completed",
  "aborted",
]);
export type GitBranchStackOperationStatus = z.infer<typeof gitBranchStackOperationStatusSchema>;

export const gitBranchStackBackupSchema = z
  .object({
    branch: branchName,
    ref: z.string().regex(/^refs\/orvlet\/backups\/stack-[A-Za-z0-9-]+\/[a-f0-9]{12}$/u),
    commitId: objectId,
  })
  .strict();

export const gitBranchStackOperationSchema = z
  .object({
    operationId: z.string().uuid(),
    status: gitBranchStackOperationStatusSchema,
    rootBranch: branchName,
    stepIndex: z.number().int().nonnegative(),
    stepCount: z.number().int().nonnegative(),
    currentBranch: branchName.nullable(),
    currentWorktreePath: z.string().max(16_384).nullable(),
    conflictedPaths: z.array(z.string().max(16_384)).max(1_000),
    backups: z.array(gitBranchStackBackupSchema).max(GIT_BRANCH_STACK_MAX_BRANCHES),
    cleanupWorktrees: z
      .array(
        z
          .object({
            branch: branchName,
            path: z.string().max(16_384),
          })
          .strict(),
      )
      .max(GIT_BRANCH_STACK_MAX_BRANCHES),
    message: z.string().max(4096),
    updatedAt: z.string().datetime(),
  })
  .strict();
export type GitBranchStackOperation = z.infer<typeof gitBranchStackOperationSchema>;

export const gitBranchStackStateRequestSchema = z.object(workspaceRequest).strict();
export type GitBranchStackStateRequest = z.infer<typeof gitBranchStackStateRequestSchema>;
export const gitBranchStackStateSchema = z
  .object({
    branches: z.array(gitBranchStackEntrySchema).max(GIT_BRANCH_STACK_MAX_BRANCHES),
    staleLinks: z.array(gitBranchStackLinkSchema).max(GIT_BRANCH_STACK_MAX_BRANCHES),
    graphError: z.string().max(1024).nullable(),
    operation: gitBranchStackOperationSchema.nullable(),
  })
  .strict();
export type GitBranchStackState = z.infer<typeof gitBranchStackStateSchema>;

export const gitBranchStackSetParentRequestSchema = z
  .object({
    ...workspaceRequest,
    branch: branchName,
    parentBranch: branchName.nullable(),
    /** Null is accepted only to remove metadata for a branch that no longer exists. */
    expectedHeadCommitId: objectId.nullable(),
    expectedParentHeadCommitId: objectId.nullable(),
  })
  .strict();
export type GitBranchStackSetParentRequest = z.infer<typeof gitBranchStackSetParentRequestSchema>;

export const gitBranchStackExpectedHeadSchema = z
  .object({
    branch: branchName,
    headCommitId: objectId,
  })
  .strict();

export const gitBranchStackRestackStepSchema = z
  .object({
    branch: branchName,
    parentBranch: branchName,
    baseCommitId: objectId,
    expectedHeadCommitId: objectId,
    expectedParentHeadCommitId: objectId,
    /** Null when the branch needs an Orvlet-owned operation worktree. */
    worktreePath: z.string().max(16_384).nullable(),
    commits: z.array(gitBranchStackCommitSchema).max(GIT_BRANCH_STACK_MAX_COMMITS_PER_BRANCH),
  })
  .strict();
export type GitBranchStackRestackStep = z.infer<typeof gitBranchStackRestackStepSchema>;

export const gitBranchStackRestackPlanSchema = z
  .object({
    repositoryId: z.string().regex(/^[a-f0-9]{64}$/u),
    rootBranch: branchName,
    expectedHeads: z
      .array(gitBranchStackExpectedHeadSchema)
      .min(1)
      .max(GIT_BRANCH_STACK_MAX_BRANCHES),
    links: z.array(gitBranchStackLinkSchema).max(GIT_BRANCH_STACK_MAX_BRANCHES),
    steps: z.array(gitBranchStackRestackStepSchema).min(1).max(GIT_BRANCH_STACK_MAX_BRANCHES),
  })
  .strict();
export type GitBranchStackRestackPlan = z.infer<typeof gitBranchStackRestackPlanSchema>;

export const gitBranchStackRestackRequestSchema = z
  .object({
    ...workspaceRequest,
    rootBranch: branchName,
  })
  .strict();
export type GitBranchStackRestackRequest = z.infer<typeof gitBranchStackRestackRequestSchema>;

export const gitBranchStackStartRestackRequestSchema = z
  .object({
    ...workspaceRequest,
    plan: gitBranchStackRestackPlanSchema,
    confirmed: z.literal(true),
  })
  .strict();
export type GitBranchStackStartRestackRequest = z.infer<
  typeof gitBranchStackStartRestackRequestSchema
>;

export const gitBranchStackControlRequestSchema = z
  .object({
    ...workspaceRequest,
    operationId: z.string().uuid(),
    action: z.enum(["continue", "abort"]),
    confirmed: z.literal(true),
  })
  .strict();
export type GitBranchStackControlRequest = z.infer<typeof gitBranchStackControlRequestSchema>;

/** Private Host store contents. Raw workspace paths and identities are never stored in this record. */
export const gitBranchStackStoredOperationSchema = z
  .object({
    operationId: z.string().uuid(),
    status: gitBranchStackOperationStatusSchema,
    plan: gitBranchStackRestackPlanSchema,
    stepIndex: z.number().int().nonnegative(),
    /** Branches whose worktrees existed at start; paths are rediscovered by branch during recovery. */
    existingWorktreeBranches: z.array(branchName).max(GIT_BRANCH_STACK_MAX_BRANCHES),
    worktreePath: z.string().max(16_384).nullable(),
    temporaryWorktree: z.boolean(),
    completedHeads: z.array(gitBranchStackExpectedHeadSchema).max(GIT_BRANCH_STACK_MAX_BRANCHES),
    cleanupWorktrees: z
      .array(
        z
          .object({
            branch: branchName,
            path: z.string().max(16_384),
          })
          .strict(),
      )
      .max(GIT_BRANCH_STACK_MAX_BRANCHES),
    backups: z.array(gitBranchStackBackupSchema).max(GIT_BRANCH_STACK_MAX_BRANCHES),
    message: z.string().max(4096),
    updatedAt: z.string().datetime(),
  })
  .strict();
export type GitBranchStackStoredOperation = z.infer<typeof gitBranchStackStoredOperationSchema>;

export const gitBranchStackStoreRecordSchema = z
  .object({
    version: z.literal(1),
    links: z.array(gitBranchStackLinkSchema).max(GIT_BRANCH_STACK_MAX_BRANCHES),
    operation: gitBranchStackStoredOperationSchema.nullable(),
  })
  .strict();
export type GitBranchStackStoreRecord = z.infer<typeof gitBranchStackStoreRecordSchema>;

/** Narrow persistence transaction used by the Host-owned branch stack store. */
export interface GitBranchStackStoreTransaction {
  read(): Promise<GitBranchStackStoreRecord>;
  write(record: GitBranchStackStoreRecord): Promise<void>;
}

export const gitBranchStackRestackResultSchema = z
  .object({
    operation: gitBranchStackOperationSchema,
  })
  .strict();
export type GitBranchStackRestackResult = z.infer<typeof gitBranchStackRestackResultSchema>;

/**
 * Opens one pull request per branch below a chosen root, each with `base = parent` (specs/git-branch-stacks.md,
 * "Pull requests"). An existing open pull request for a branch has its base updated instead of a second one.
 */
export const gitBranchStackPullRequestsRequestSchema = z
  .object({
    ...workspaceRequest,
    rootBranch: branchName,
    /** Draft by default; the user confirms the chain first. */
    draft: z.boolean(),
    confirmed: z.literal(true),
  })
  .strict();
export type GitBranchStackPullRequestsRequest = z.infer<
  typeof gitBranchStackPullRequestsRequestSchema
>;

export const gitBranchStackPullRequestSchema = z
  .object({
    branch: branchName,
    parentBranch: branchName,
    action: z.enum(["created", "updated", "unchanged"]),
    number: z.number().int().positive(),
    url: z.string().min(1).max(2048),
  })
  .strict();
export type GitBranchStackPullRequest = z.infer<typeof gitBranchStackPullRequestSchema>;

export const gitBranchStackPullRequestsResultSchema = z
  .object({
    rootBranch: branchName,
    pullRequests: z.array(gitBranchStackPullRequestSchema).max(GIT_BRANCH_STACK_MAX_BRANCHES),
    message: z.string().max(4096),
  })
  .strict();
export type GitBranchStackPullRequestsResult = z.infer<
  typeof gitBranchStackPullRequestsResultSchema
>;

/**
 * The branches below `rootBranch` as `branch -> parent`, breadth first and parent before child. A
 * branch is included once; an invalid saved cycle cannot make the chain grow. The root itself is the
 * base every first child builds on, not a pull request of its own.
 */
export function branchStackChain(
  branches: ReadonlyArray<{ branch: string; parentBranch: string | null }>,
  rootBranch: string,
): Array<{ branch: string; parentBranch: string }> {
  const children = new Map<string, string[]>();
  for (const entry of branches) {
    if (!entry.parentBranch) continue;
    const list = children.get(entry.parentBranch) ?? [];
    list.push(entry.branch);
    children.set(entry.parentBranch, list);
  }
  const chain: Array<{ branch: string; parentBranch: string }> = [];
  const seen = new Set([rootBranch]);
  const queue = [rootBranch];
  while (queue.length > 0) {
    const parent = queue.shift()!;
    for (const child of children.get(parent) ?? []) {
      if (seen.has(child)) continue;
      seen.add(child);
      chain.push({ branch: child, parentBranch: parent });
      queue.push(child);
    }
  }
  return chain;
}
