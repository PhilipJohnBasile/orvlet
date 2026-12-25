import { z } from "zod";
// /review [branch|commit|range] (specs/multi-agent-commands.md, "/review"): the Host request that
// resolves a revision target into per-file patches, and the pure target parser. Nothing here runs Git.

export const REVISION_REVIEW_MAX_TARGET_CHARS = 200;
export const REVISION_REVIEW_MAX_DIFF_BYTES = 4 * 1024 * 1024;
/** The One commit picker keeps the newest 100 commits of the branch comparison. */
export const REVISION_REVIEW_COMMIT_LIMIT = 100;

export interface RevisionReviewRequest {
  workspacePath: string;
  workspaceIdentity?: string;
  /** Empty for the current branch; a branch, a commit, `A..B` or `A...B`. */
  target?: string;
}

export interface ReviewBranchCommitsRequest {
  workspacePath: string;
  workspaceIdentity?: string;
  /** The chosen comparison base; omitted uses the upstream, else the default branch. */
  baseRef?: string;
}

export interface ReviewBranchCommit {
  /** Full lower-case commit object id. */
  sha: string;
  subject: string;
  /** ISO-8601 commit time. */
  committedAt: string;
}

export interface ReviewBranchCommitsResult {
  /** Newest first, at most `REVISION_REVIEW_COMMIT_LIMIT`. */
  commits: ReviewBranchCommit[];
  /** The range held more commits than the limit, or its output was cut. */
  truncated: boolean;
  /** Empty branch comparison: the picker explicitly shows bounded HEAD history. */
  historyFallback?: boolean;
  /** The comparison base as resolved, or null when the branch has no comparison base. */
  baseRef: string | null;
  /** The resolved merge base; `HEAD` when there is no comparison base. */
  baseCommit: string;
}

export interface ReviewCommitRequest {
  workspacePath: string;
  workspaceIdentity?: string;
  /** A full commit object id from a host commit link. */
  commit: string;
}

export interface ReviewCommitResult {
  /** The commit object exists in this repository, on any branch. */
  local: boolean;
  /** The lower-case full commit id when local, else null. */
  commit: string | null;
  /** The first parent, or null for a root commit and for a commit that is not local. */
  parent: string | null;
}

export type RevisionReviewFileKind = "added" | "modified" | "deleted" | "renamed" | "copied" | "type-changed";

export interface RevisionReviewFile {
  /** Workspace-relative path (the new path of a rename). */
  path: string;
  oldPath?: string;
  kind: RevisionReviewFileKind;
  added: number;
  removed: number;
  binary?: boolean;
  /** The file's unified diff; absent for binary files. */
  patch?: string;
}

export interface RevisionReviewDiff {
  /** "changes on feature/x since main", "commit 1a2b3c4 (Fix the parser)", "main...feature". */
  label: string;
  baseRef: string;
  headRef: string;
  baseCommit: string;
  headCommit: string;
  files: RevisionReviewFile[];
  /** The whole diff was larger than the limit; the files after the cut are missing. */
  truncated: boolean;
}

export type RevisionTarget =
  | { kind: "current" }
  | { kind: "single"; rev: string }
  | { kind: "range"; left: string; right: string; mergeBase: boolean };

export type RevisionTargetParse = { ok: true; target: RevisionTarget } | { ok: false; message: string };

const REVISION_RE = /^[A-Za-z0-9._/@{}~^:+-]+$/u;

function validRevision(rev: string): boolean {
  return rev.length > 0 && !rev.startsWith("-") && !rev.startsWith(".") && REVISION_RE.test(rev) && !rev.includes("..");
}

/** Parses the argument of `/review`; never runs Git. */
export function parseRevisionTarget(input: string | undefined): RevisionTargetParse {
  const text = (input ?? "").trim();
  if (!text) return { ok: true, target: { kind: "current" } };
  if (text.length > REVISION_REVIEW_MAX_TARGET_CHARS) {
    return { ok: false, message: `The revision is longer than ${REVISION_REVIEW_MAX_TARGET_CHARS} characters.` };
  }
  if (/\s/u.test(text)) return { ok: false, message: "Name one branch, commit or range, for example main...feature." };
  const range = /^(.*?)(\.{2,3})(.*)$/u.exec(text);
  if (range) {
    const left = range[1] || "HEAD";
    const right = range[3] || "HEAD";
    if (range[2] !== ".." && range[2] !== "...") return { ok: false, message: "Use A..B or A...B for a range." };
    if (!validRevision(left) || !validRevision(right)) return { ok: false, message: `"${text}" is not a valid range.` };
    return { ok: true, target: { kind: "range", left, right, mergeBase: range[2] === "..." } };
  }
  if (!validRevision(text)) return { ok: false, message: `"${text}" is not a valid branch or commit name.` };
  return { ok: true, target: { kind: "single", rev: text } };
}


/** Runtime admission for the two workspace-scoped read commands. */
export const reviewBranchCommitsRequestSchema = z.object({
  workspacePath: z.string().min(1),
  workspaceIdentity: z.string().optional(),
  baseRef: z.string().max(REVISION_REVIEW_MAX_TARGET_CHARS).optional(),
});
export const reviewCommitRequestSchema = reviewBranchCommitsRequestSchema.omit({ baseRef: true }).extend({
  commit: z.string().trim().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu, "The link does not name a full commit id."),
});
export const reviewCommitResultSchema = z.object({
  local: z.boolean(),
  commit: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu).nullable(),
  parent: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu).nullable(),
}).refine((value) => value.local ? value.commit !== null : value.commit === null && value.parent === null);
