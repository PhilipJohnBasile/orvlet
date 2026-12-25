/**
 * Git submodule list, actions and parent pointer review (specs/git-submodule-lifecycle.md).
 */
import { z } from "zod";

export const GIT_SUBMODULE_REVIEW_MAX_COMMITS = 200;

const workspacePath = z
  .string()
  .min(1)
  .max(16_384)
  .refine((value) => !value.includes("\0"));
const objectId = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u);
const submodulePath = z
  .string()
  .min(1)
  .max(4096)
  .refine((value) => !value.includes("\0") && !value.startsWith("-"));

export const gitSubmoduleStatusSchema = z.enum([
  "uninitialized",
  "clean",
  "modified",
  "pointer-drift",
  "staged-pointer",
  "conflict",
]);
export type GitSubmoduleStatus = z.infer<typeof gitSubmoduleStatusSchema>;

export const gitSubmoduleInfoSchema = z
  .object({
    name: z.string().min(1).max(4096),
    path: submodulePath,
    url: z.string().max(4096).nullable(),
    /** Pointer recorded in HEAD's tree; null when the submodule is new in the index. */
    headPointer: objectId.nullable(),
    /** Pointer recorded in the index (stage 0), or null while conflicted. */
    indexPointer: objectId.nullable(),
    /** Commit checked out inside the submodule; null when uninitialized. */
    checkedOutCommit: objectId.nullable(),
    describe: z.string().max(512).nullable(),
    status: gitSubmoduleStatusSchema,
    hasLocalChanges: z.boolean(),
  })
  .strict();
export type GitSubmoduleInfo = z.infer<typeof gitSubmoduleInfoSchema>;

export const gitSubmoduleListRequestSchema = z
  .object({ workspacePath, workspaceIdentity: z.string().max(4096).optional() })
  .strict();
export type GitSubmoduleListRequest = z.infer<typeof gitSubmoduleListRequestSchema>;
export const gitSubmoduleListSchema = z
  .object({ submodules: z.array(gitSubmoduleInfoSchema).max(1000) })
  .strict();
export type GitSubmoduleList = z.infer<typeof gitSubmoduleListSchema>;

export const gitSubmoduleActionRequestSchema = z
  .object({
    workspacePath,
    workspaceIdentity: z.string().max(4096).optional(),
    path: submodulePath,
    action: z.enum(["init", "update", "sync", "stage-pointer"]),
    recursive: z.boolean().optional(),
    /** Required for stage-pointer. */
    confirmed: z.literal(true).optional(),
  })
  .strict();
export type GitSubmoduleActionRequest = z.infer<typeof gitSubmoduleActionRequestSchema>;

export const gitSubmoduleReviewRequestSchema = z
  .object({ workspacePath, workspaceIdentity: z.string().max(4096).optional(), path: submodulePath })
  .strict();
export type GitSubmoduleReviewRequest = z.infer<typeof gitSubmoduleReviewRequestSchema>;

const reviewCommitSchema = z
  .object({ commitId: objectId, subject: z.string().max(1024) })
  .strict();
export const gitSubmoduleReviewSchema = z
  .object({
    path: submodulePath,
    oldPointer: objectId.nullable(),
    newPointer: objectId.nullable(),
    /** Commits the new pointer adds (old..new), newest first. */
    added: z.array(reviewCommitSchema).max(GIT_SUBMODULE_REVIEW_MAX_COMMITS),
    /** Commits the new pointer removes (new..old), newest first. */
    removed: z.array(reviewCommitSchema).max(GIT_SUBMODULE_REVIEW_MAX_COMMITS),
    truncated: z.boolean(),
    /** Set when the review cannot be computed, e.g. a commit is missing locally. */
    problem: z.string().max(1024).nullable(),
  })
  .strict();
export type GitSubmoduleReview = z.infer<typeof gitSubmoduleReviewSchema>;

/**
 * Status of one submodule from its `git submodule status` prefix, the pointers and local changes.
 * `-` uninitialized, `U` conflict, `+` checked-out commit differs from the recorded pointer.
 */
export function computeSubmoduleStatus(input: {
  prefix: string;
  headPointer: string | null;
  indexPointer: string | null;
  hasLocalChanges: boolean;
}): GitSubmoduleStatus {
  if (input.prefix === "-") return "uninitialized";
  if (input.prefix === "U") return "conflict";
  if (input.prefix === "+") return "pointer-drift";
  if (input.indexPointer && input.headPointer !== input.indexPointer) return "staged-pointer";
  if (input.hasLocalChanges) return "modified";
  return "clean";
}

/** Rejects URL forms Orvlet never runs (`ext::` executes a command). Other rules are Git's own. */
export function validateSubmoduleUrl(url: string | null): { ok: boolean; reason?: string } {
  if (url && /^ext::/iu.test(url.trim())) {
    return { ok: false, reason: "This submodule uses an ext:: URL, which runs a command. Orvlet refuses it." };
  }
  return { ok: true };
}
