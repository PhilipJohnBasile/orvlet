/**
 * Splitting the working tree into ordered commits (specs/commit-splitting.md) and automatic commits
 * after verified agent turns (specs/auto-commit.md). Validated on the Host.
 */
import { z } from "zod";

export const COMMIT_SPLIT_MAX_FILES = 200;
export const COMMIT_SPLIT_MAX_COMMITS = 20;
export const COMMIT_MESSAGE_MAX_CHARS = 5_000;
export const VERIFY_COMMAND_MAX_CHARS = 500;
export const VERIFY_OUTPUT_MAX_CHARS = 4_000;

/** Conventional Commits subject line: `type(scope)!: subject`. */
export const CONVENTIONAL_COMMIT_SUBJECT = /^(feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(\([^)]+\))?!?: .{1,100}$/u;

const workspaceRequest = {
  workspacePath: z.string().min(1).max(16_384),
  workspaceIdentity: z.string().max(4096).optional(),
};
const objectId = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u);
const repoPath = z
  .string()
  .min(1)
  .max(4096)
  .refine((value) => !value.includes("\0") && !value.startsWith("/") && !value.split("/").includes(".."), "Invalid path.");
const message = z.string().trim().min(1).max(COMMIT_MESSAGE_MAX_CHARS);
export const verifyCommandSchema = z
  .string()
  .trim()
  .min(1)
  .max(VERIFY_COMMAND_MAX_CHARS)
  .refine((value) => !value.includes("\0") && !value.includes("\n") && !value.includes("\r"), "Use a single-line command.");

export const commitSplitFileSchema = z
  .object({ path: repoPath, status: z.enum(["added", "modified", "deleted"]) })
  .strict();
export const commitSplitCommitSchema = z.object({ message, files: z.array(repoPath).min(1).max(COMMIT_SPLIT_MAX_FILES) }).strict();

export const commitSplitPlanRequestSchema = z.object(workspaceRequest).strict();
export const commitSplitPlanSchema = z
  .object({
    branch: z.string().min(1).max(1024),
    headCommitId: objectId,
    /** SHA-256 of the working tree state the plan was made for. */
    fingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
    files: z.array(commitSplitFileSchema).min(1).max(COMMIT_SPLIT_MAX_FILES),
    commits: z.array(commitSplitCommitSchema).min(1).max(COMMIT_SPLIT_MAX_COMMITS),
    model: z.object({ providerId: z.string().max(200), model: z.string().max(200) }).strict().optional(),
  })
  .strict();
export const commitSplitApplyRequestSchema = z
  .object({
    ...workspaceRequest,
    headCommitId: objectId,
    fingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
    commits: z.array(commitSplitCommitSchema).min(1).max(COMMIT_SPLIT_MAX_COMMITS),
    /** Run in the project folder against each intermediate state; the user typed it. */
    verifyCommand: verifyCommandSchema.optional(),
    confirmed: z.literal(true),
  })
  .strict();
export const commitSplitApplyResultSchema = z
  .object({
    status: z.enum(["committed", "verification-failed"]),
    commits: z.array(z.object({ commitId: objectId, message: z.string() }).strict()),
    failedCommitIndex: z.number().int().nonnegative().optional(),
    output: z.string().max(VERIFY_OUTPUT_MAX_CHARS).optional(),
    backupRef: z.string().max(1024),
    message: z.string().max(4096),
  })
  .strict();
export type CommitSplitFile = z.infer<typeof commitSplitFileSchema>;
export type CommitSplitCommit = z.infer<typeof commitSplitCommitSchema>;
export type CommitSplitPlanRequest = z.infer<typeof commitSplitPlanRequestSchema>;
export type CommitSplitPlan = z.infer<typeof commitSplitPlanSchema>;
export type CommitSplitApplyRequest = z.infer<typeof commitSplitApplyRequestSchema>;
export type CommitSplitApplyResult = z.infer<typeof commitSplitApplyResultSchema>;

/** Every file exactly once, only known files; an English problem or null. */
export function validateCommitSplitCoverage(
  files: readonly { path: string }[],
  commits: readonly { files: readonly string[] }[],
): string | null {
  const known = new Set(files.map((file) => file.path));
  const seen = new Set<string>();
  for (const [index, commit] of commits.entries()) {
    for (const path of commit.files) {
      if (!known.has(path)) return `Commit ${index + 1} names ${path}, which has no change.`;
      if (seen.has(path)) return `${path} is in more than one commit.`;
      seen.add(path);
    }
  }
  const missing = files.filter((file) => !seen.has(file.path)).map((file) => file.path);
  if (missing.length > 0) return `No commit includes ${missing.slice(0, 3).join(", ")}${missing.length > 3 ? ` and ${missing.length - 3} more` : ""}.`;
  return null;
}

// ----- Automatic commits after verified agent turns (specs/auto-commit.md) -----

/** A named item of the validation checklist (specs/auto-commit.md, "Validation checklist"). */
export const AUTO_COMMIT_MAX_CHECKLIST_ITEMS = 4;
export const autoCommitChecklistItemSchema = z
  .object({ name: z.string().regex(/^[a-z][a-z0-9-]{0,19}$/u, "Use 1-20 lower-case letters, digits or -."), command: verifyCommandSchema })
  .strict();
export type AutoCommitChecklistItem = z.infer<typeof autoCommitChecklistItemSchema>;

export const autoCommitSettingsSchema = z
  .object({
    enabled: z.boolean(),
    /** Also commit after each finished plan step that provably owns its change (specs/auto-commit.md, "Plan steps"). */
    commitPlanSteps: z.boolean().optional(),
    /** Review each finished plan step with an independent reviewer (specs/plan-step-review.md). */
    reviewPlanSteps: z.boolean().optional(),
    /** Fix cycles per step before the review stops (0-3, default 2). */
    planReviewFixRounds: z.number().int().min(0).max(3).optional(),
    /** Must pass before anything is committed; absent means the turn itself is the only check. */
    verifyCommand: verifyCommandSchema.optional(),
    /** Named validation items that must all pass, in order, after the check. */
    checklist: z
      .array(autoCommitChecklistItemSchema)
      .max(AUTO_COMMIT_MAX_CHECKLIST_ITEMS)
      .refine((items) => new Set(items.map((item) => item.name)).size === items.length, "Each checklist item needs its own name.")
      .optional(),
  })
  .strict()
  // The single check is reported as "check", so no checklist item may use that name beside it.
  .refine((settings) => !settings.verifyCommand || !settings.checklist?.some((item) => item.name === "check"), {
    message: 'The name "check" is used by the check before committing; choose another name for the checklist item.',
    path: ["checklist"],
  });
export type AutoCommitSettings = z.infer<typeof autoCommitSettingsSchema>;

export const autoCommitOutcomeSchema = z
  .object({
    at: z.number().int().nonnegative(),
    taskId: z.string().max(256),
    status: z.enum(["committed", "verification-failed", "skipped", "failed"]),
    commitId: objectId.optional(),
    message: z.string().max(4096),
    /** The plan step this outcome belongs to (specs/auto-commit.md, "Plan steps"). */
    step: z.string().max(500).optional(),
    files: z.array(z.string().max(4096)).max(COMMIT_SPLIT_MAX_FILES),
    /** The check and checklist results, in order, when they ran. */
    checks: z
      .array(
        z
          .object({
            name: z.string().max(40),
            status: z.enum(["passed", "failed", "timed-out", "not-run", "refused"]),
            exitCode: z.number().int().nullable().optional(),
          })
          .strict(),
      )
      .max(AUTO_COMMIT_MAX_CHECKLIST_ITEMS + 1)
      .optional(),
    /** The turn-start record finished after the input was sent (specs/auto-commit.md). */
    lateStart: z.boolean().optional(),
    /** Worktree tasks: the push and draft pull request after the commit (specs/auto-commit.md, "Worktree tasks"). */
    published: z
      .object({
        pushed: z.boolean(),
        remote: z.string().max(256).optional(),
        pullRequest: z.object({ number: z.number().int().positive(), url: z.string().max(2048), created: z.boolean() }).strict().optional(),
        message: z.string().max(4096),
      })
      .strict()
      .optional(),
  })
  .strict();
export type AutoCommitPublishResult = NonNullable<z.infer<typeof autoCommitOutcomeSchema>["published"]>;
export type AutoCommitOutcome = z.infer<typeof autoCommitOutcomeSchema>;

export const autoCommitStateSchema = z
  .object({ settings: autoCommitSettingsSchema, recent: z.array(autoCommitOutcomeSchema).max(20) })
  .strict();
export type AutoCommitState = z.infer<typeof autoCommitStateSchema>;
export const autoCommitWorkspaceRequestSchema = z.object(workspaceRequest).strict();
export const autoCommitUpdateRequestSchema = z.object({ ...workspaceRequest, settings: autoCommitSettingsSchema }).strict();
export type AutoCommitWorkspaceRequest = z.infer<typeof autoCommitWorkspaceRequestSchema>;
export type AutoCommitUpdateRequest = z.infer<typeof autoCommitUpdateRequestSchema>;
