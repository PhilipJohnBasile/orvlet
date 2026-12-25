/**
 * Git Graph filters, branch solo, upstream divergence and the undo journal
 * (specs/git-graph-filter.md, specs/git-undo-journal.md). Validated on the Host.
 */
import { z } from "zod";
import { gitObjectIdSchema } from "./visualInteractiveRebase.js";

export const GIT_GRAPH_FILTER_MAX_REFS = 20;
export const GIT_GRAPH_REFS_MAX = 500;
export const GIT_DIVERGENCE_MAX_COMMITS = 100;
export const GIT_UNDO_JOURNAL_MAX_ENTRIES = 100;

const workspacePath = z
  .string()
  .min(1)
  .max(16_384)
  .refine((value) => !value.includes("\0"));
const workspaceRequest = { workspacePath, workspaceIdentity: z.string().max(4096).optional() };
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u, "Use a date like 2026-01-31.");
/** A literal ref short name as `for-each-ref` prints it (branch, remote-tracking branch or tag). */
const refName = z
  .string()
  .min(1)
  .max(1024)
  .refine(
    (value) =>
      // eslint-disable-next-line no-control-regex -- A literal ref name has no controls or revision syntax.
      !/[\x00-\x20\x7f~^:?*[\\]/u.test(value) &&
      !value.includes("..") &&
      !value.includes("@{") &&
      !value.startsWith("-"),
    "This is not a branch or tag name.",
  );
const relativePath = z
  .string()
  .min(1)
  .max(400)
  .refine(
    (value) =>
      !value.includes("\0") &&
      !value.startsWith("/") &&
      !/^[A-Za-z]:[\\/]/u.test(value) &&
      !value.split(/[\\/]/u).includes("..") &&
      !value.startsWith(":"),
    "Use a path inside the repository (no '..').",
  );

export const gitCommitGraphFilterSchema = z
  .object({
    author: z.string().trim().min(1).max(200).optional(),
    message: z.string().trim().min(1).max(200).optional(),
    path: relativePath.optional(),
    since: isoDate.optional(),
    until: isoDate.optional(),
    refs: z.array(refName).min(1).max(GIT_GRAPH_FILTER_MAX_REFS).optional(),
  })
  .strict();
export type GitCommitGraphFilter = z.infer<typeof gitCommitGraphFilterSchema>;

export function isGitCommitGraphFilterActive(filter: GitCommitGraphFilter | undefined): boolean {
  return Boolean(
    filter &&
      (filter.author || filter.message || filter.path || filter.since || filter.until || filter.refs?.length),
  );
}

export const gitGraphRefsRequestSchema = z.object(workspaceRequest).strict();
export const gitGraphRefSchema = z
  .object({ name: refName, kind: z.enum(["branch", "remote", "tag"]), commitId: gitObjectIdSchema })
  .strict();
export const gitGraphRefsResultSchema = z
  .object({
    refs: z.array(gitGraphRefSchema).max(GIT_GRAPH_REFS_MAX),
    currentBranch: z.string().max(1024).nullable(),
    truncated: z.boolean(),
  })
  .strict();
export type GitGraphRefsRequest = z.infer<typeof gitGraphRefsRequestSchema>;
export type GitGraphRef = z.infer<typeof gitGraphRefSchema>;
export type GitGraphRefsResult = z.infer<typeof gitGraphRefsResultSchema>;

export const gitDivergenceCommitSchema = z
  .object({
    commitId: gitObjectIdSchema,
    subject: z.string().max(1024),
    authorName: z.string().max(256),
    authoredAtMs: z.number().int().nonnegative(),
    /** The same change exists on the other side (`git log --cherry-mark`). */
    equivalent: z.boolean(),
  })
  .strict();
export const gitBranchDivergenceRequestSchema = z.object(workspaceRequest).strict();
export const gitBranchDivergenceSchema = z
  .object({
    status: z.enum(["ok", "no-upstream", "detached"]),
    branch: z.string().max(1024).nullable(),
    upstream: z.string().max(1024).nullable(),
    mergeBaseCommitId: gitObjectIdSchema.nullable(),
    aheadCount: z.number().int().nonnegative(),
    behindCount: z.number().int().nonnegative(),
    ahead: z.array(gitDivergenceCommitSchema).max(GIT_DIVERGENCE_MAX_COMMITS),
    behind: z.array(gitDivergenceCommitSchema).max(GIT_DIVERGENCE_MAX_COMMITS),
    aheadTruncated: z.boolean(),
    behindTruncated: z.boolean(),
  })
  .strict();
export type GitBranchDivergenceRequest = z.infer<typeof gitBranchDivergenceRequestSchema>;
export type GitDivergenceCommit = z.infer<typeof gitDivergenceCommitSchema>;
export type GitBranchDivergence = z.infer<typeof gitBranchDivergenceSchema>;

export const gitUndoOperationKindSchema = z.enum([
  "commit",
  "amend",
  "merge",
  "rebase",
  "reset",
  "cherry-pick",
  "revert",
  "pull",
  "branch",
  "checkout",
  "recovery",
  "other",
]);
export type GitUndoOperationKind = z.infer<typeof gitUndoOperationKindSchema>;

export const gitUndoJournalEntrySchema = z
  .object({
    selector: z.string().max(2048),
    kind: gitUndoOperationKindSchema,
    message: z.string().max(2048),
    commitId: gitObjectIdSchema,
    previousCommitId: gitObjectIdSchema.nullable(),
    atMs: z.number().int().nonnegative().nullable(),
  })
  .strict();
export const gitUndoBackupSchema = z
  .object({ ref: z.string().min(1).max(1024), commitId: gitObjectIdSchema, atMs: z.number().int().nonnegative().nullable() })
  .strict();
export const gitUndoJournalRequestSchema = z.object(workspaceRequest).strict();
export const gitUndoJournalSchema = z
  .object({
    branch: z.string().max(1024).nullable(),
    tipCommitId: gitObjectIdSchema.nullable(),
    workingTreeClean: z.boolean(),
    entries: z.array(gitUndoJournalEntrySchema).max(GIT_UNDO_JOURNAL_MAX_ENTRIES),
    backups: z.array(gitUndoBackupSchema).max(500),
    truncated: z.boolean(),
  })
  .strict();
export type GitUndoJournalRequest = z.infer<typeof gitUndoJournalRequestSchema>;
export type GitUndoJournalEntry = z.infer<typeof gitUndoJournalEntrySchema>;
export type GitUndoBackup = z.infer<typeof gitUndoBackupSchema>;
export type GitUndoJournal = z.infer<typeof gitUndoJournalSchema>;

export const gitUndoToCommitRequestSchema = z
  .object({
    ...workspaceRequest,
    /** The checked-out branch, or null for a detached HEAD. */
    branch: z.string().max(1024).nullable(),
    expectedTip: gitObjectIdSchema,
    targetCommit: gitObjectIdSchema,
    confirmed: z.literal(true),
  })
  .strict();
export type GitUndoToCommitRequest = z.infer<typeof gitUndoToCommitRequestSchema>;
export const gitUndoToCommitResultSchema = z
  .object({ tipCommitId: gitObjectIdSchema, backupRef: z.string().min(1).max(1024) })
  .strict();
export type GitUndoToCommitResult = z.infer<typeof gitUndoToCommitResultSchema>;

export const GIT_BACKUP_REF_PREFIX = "refs/orvlet/backups/";
export const gitDeleteUndoBackupRequestSchema = z
  .object({
    ...workspaceRequest,
    ref: z
      .string()
      .max(1024)
      .refine(
        (value) =>
          value.startsWith(GIT_BACKUP_REF_PREFIX) &&
          /^[A-Za-z0-9._/-]+$/u.test(value) &&
          !value.includes(".."),
        "Only Orvlet backup refs can be deleted here.",
      ),
    confirmed: z.literal(true),
  })
  .strict();
export type GitDeleteUndoBackupRequest = z.infer<typeof gitDeleteUndoBackupRequestSchema>;

/** Kind of a reflog operation from Git's reflog message. */
export function classifyReflogMessage(message: string): GitUndoOperationKind {
  const text = message.trim().toLowerCase();
  if (text.startsWith("commit (amend)")) return "amend";
  if (text.startsWith("commit (merge)") || text.startsWith("merge")) return "merge";
  if (text.startsWith("commit")) return "commit";
  if (text.startsWith("rebase")) return "rebase";
  if (text.startsWith("reset")) return "reset";
  if (text.startsWith("cherry-pick")) return "cherry-pick";
  if (text.startsWith("revert")) return "revert";
  if (text.startsWith("pull")) return "pull";
  if (text.startsWith("branch:")) return "branch";
  if (text.startsWith("checkout")) return "checkout";
  if (text.startsWith("orvlet")) return "recovery";
  return "other";
}

/** A backup ref name for an operation, e.g. refs/orvlet/backups/rebase-20260929T101500123Z. */
export function gitBackupRefName(kind: string, at: Date = new Date()): string {
  const stamp = at.toISOString().replace(/[-:.]/gu, "");
  return `${GIT_BACKUP_REF_PREFIX}${kind}-${stamp}`;
}
