// Pure planner mapping saved workspace review comments into GitHub PR review inline drafts
// (specs/diff-review.md, specs/github-review-draft-comments.md). Preserves PR head-SHA staleness
// checks and flags any comment whose file or line cannot be anchored in the PR diff.
import {
  GITHUB_REVIEW_BODY_MAX_LENGTH,
  GITHUB_REVIEW_INLINE_COMMENT_MAX_COUNT,
  type GitHubPullRequestReviewDiff,
  type GitHubReviewInlineComment,
  type ReviewComment,
} from "@orvlet/shared";
import { normalizeDiffPath } from "@/lib/diffAnnotations.js";
import { parsePullRequestReviewDiff, type PullRequestReviewSide } from "./pullRequestReviewDiff.js";

export type SavedReviewCommentSkipReason =
  | "file-not-in-pr"
  | "no-patch"
  | "line-not-in-diff"
  | "body-invalid"
  | "limit-reached";

export interface SkippedSavedReviewComment {
  comment: ReviewComment;
  path: string;
  line: number;
  side: PullRequestReviewSide;
  reason: SavedReviewCommentSkipReason;
}

export interface ImportableSavedReviewComment {
  commentId: string;
  draft: GitHubReviewInlineComment;
}

export interface SavedReviewCommentImportPlan {
  /** Number of open diff/code saved comments considered for import. */
  candidateCount: number;
  /** True when the diff's head SHA or live PR head SHA disagrees with confirmedHeadSha. */
  staleHead: boolean;
  importable: readonly ImportableSavedReviewComment[];
  alreadyStaged: readonly ReviewComment[];
  skipped: readonly SkippedSavedReviewComment[];
}

function draftIdentityKey(draft: GitHubReviewInlineComment): string {
  return JSON.stringify([draft.path, draft.line, draft.side, draft.body.trim()]);
}

function lineAnchorFromComment(comment: ReviewComment): { path: string; line: number; side: PullRequestReviewSide } | null {
  const anchor = comment.anchor;
  if (anchor.kind === "diff") {
    return {
      path: anchor.path,
      line: Math.max(anchor.startLine, anchor.endLine),
      side: anchor.side === "deletions" ? "LEFT" : "RIGHT",
    };
  }
  if (anchor.kind === "code") {
    return {
      path: anchor.path,
      line: Math.max(anchor.startLine, anchor.endLine),
      side: "RIGHT",
    };
  }
  return null;
}

/**
 * Computes which saved open diff/code comments can be imported as inline drafts against `diff` for
 * `confirmedHeadSha`, while detecting PR head staleness and flagging unmappable comments.
 */
export function planSavedReviewCommentImport(params: {
  savedComments: readonly ReviewComment[];
  diff: GitHubPullRequestReviewDiff | null;
  confirmedHeadSha: string;
  /** Latest head SHA observed by the parent PR view; mismatch against confirmedHeadSha marks import stale. */
  liveHeadSha?: string;
  existingDrafts: readonly GitHubReviewInlineComment[];
}): SavedReviewCommentImportPlan {
  const candidates = params.savedComments
    .filter((comment) => comment.status === "open")
    .flatMap((comment) => {
      const target = lineAnchorFromComment(comment);
      return target ? [{ comment, ...target }] : [];
    });

  const normalizedConfirmed = params.confirmedHeadSha.trim().toLowerCase();
  const liveMoved =
    params.liveHeadSha !== undefined && params.liveHeadSha.trim().toLowerCase() !== normalizedConfirmed;
  const diffMismatch =
    params.diff !== null && params.diff.headSha.trim().toLowerCase() !== normalizedConfirmed;
  const staleHead = liveMoved || diffMismatch;

  if (candidates.length === 0 || !params.diff || staleHead) {
    return {
      candidateCount: candidates.length,
      staleHead,
      importable: [],
      alreadyStaged: [],
      skipped: [],
    };
  }

  const diffFilesByPath = new Map<string, GitHubPullRequestReviewDiff["files"][number]>();
  for (const file of params.diff.files) {
    diffFilesByPath.set(normalizeDiffPath(file.path), file);
  }
  const commentableLinesByPath = new Map<string, Set<string>>();
  const getCommentableLines = (file: GitHubPullRequestReviewDiff["files"][number]): Set<string> => {
    let lines = commentableLinesByPath.get(file.path);
    if (!lines) {
      lines = new Set<string>();
      for (const parsed of parsePullRequestReviewDiff(file.patch)) {
        lines.add(`${parsed.side}:${parsed.line}`);
      }
      commentableLinesByPath.set(file.path, lines);
    }
    return lines;
  };

  const stagedKeys = new Set(params.existingDrafts.map(draftIdentityKey));
  const remainingSlots = Math.max(0, GITHUB_REVIEW_INLINE_COMMENT_MAX_COUNT - params.existingDrafts.length);
  const importable: ImportableSavedReviewComment[] = [];
  const alreadyStaged: ReviewComment[] = [];
  const skipped: SkippedSavedReviewComment[] = [];

  for (const candidate of candidates) {
    const { comment, path, line, side } = candidate;
    const diffFile = diffFilesByPath.get(normalizeDiffPath(path));
    if (!diffFile) {
      skipped.push({ comment, path, line, side, reason: "file-not-in-pr" });
      continue;
    }
    if (diffFile.patch === null) {
      skipped.push({ comment, path: diffFile.path, line, side, reason: "no-patch" });
      continue;
    }
    if (!getCommentableLines(diffFile).has(`${side}:${line}`)) {
      skipped.push({ comment, path: diffFile.path, line, side, reason: "line-not-in-diff" });
      continue;
    }
    const body = comment.body.trim();
    if (body.length === 0 || body.length > GITHUB_REVIEW_BODY_MAX_LENGTH) {
      skipped.push({ comment, path: diffFile.path, line, side, reason: "body-invalid" });
      continue;
    }
    const draft: GitHubReviewInlineComment = { path: diffFile.path, line, side, body };
    const key = draftIdentityKey(draft);
    if (stagedKeys.has(key)) {
      alreadyStaged.push(comment);
      continue;
    }
    if (importable.length >= remainingSlots) {
      skipped.push({ comment, path: diffFile.path, line, side, reason: "limit-reached" });
      continue;
    }
    stagedKeys.add(key);
    importable.push({ commentId: comment.id, draft });
  }

  return {
    candidateCount: candidates.length,
    staleHead: false,
    importable,
    alreadyStaged,
    skipped,
  };
}

export function describeSavedReviewCommentSkipReason(reason: SavedReviewCommentSkipReason): string {
  switch (reason) {
    case "file-not-in-pr":
      return "File is not in this pull request diff";
    case "no-patch":
      return "File has no commentable patch in this pull request";
    case "line-not-in-diff":
      return "Line is outside the pull request diff hunks";
    case "body-invalid":
      return "Comment body is empty or exceeds GitHub's length limit";
    case "limit-reached":
      return "Pull request review inline comment limit reached";
  }
}
