// Pure helpers combining saved user review comments and AI review findings into DiffViewer
// annotations (specs/diff-review.md). Keeping path indexing and bucket building pure preserves
// @pierre/diffs Shadow DOM memoization and large-diff performance.
import type { DiffLineAnnotation } from "@pierre/diffs";
import type { GitDiffResult, ReviewComment } from "@orvlet/shared";
import type { DiffSide } from "@/lib/diffLineText.js";

const HUNK_HEADER = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/u;
const EMPTY_COMMENTS: readonly ReviewComment[] = [];

export interface DiffCommentAnchorPosition {
  path: string;
  side: DiffSide;
  startLine: number;
  endLine: number;
}

export interface DiffAnnotationBucket<TFinding> {
  side: DiffSide;
  lineNumber: number;
  findings: TFinding[];
  comments: ReviewComment[];
}

export function normalizeDiffPath(path: string): string {
  return path.trim().replace(/\\/gu, "/").replace(/^\.\/+/u, "").replace(/^[ab]\//u, "");
}

export function diffAnnotationKey(side: DiffSide, lineNumber: number): string {
  return `${side}:${lineNumber}`;
}

/** Returns the exact old-side (deletions) and new-side (additions) lines present in a unified patch. */
export function getPatchSideLines(patch: string): { additions: Set<number>; deletions: Set<number> } {
  const additions = new Set<number>();
  const deletions = new Set<number>();
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;
  for (const rawLine of patch.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const header = HUNK_HEADER.exec(line);
    if (header) {
      oldLine = Number(header[1]);
      newLine = Number(header[2]);
      inHunk = true;
      continue;
    }
    if (!inHunk || line.startsWith("\\")) continue;
    if (line.startsWith("diff --git ")) {
      inHunk = false;
      continue;
    }
    const marker = line[0];
    if (marker === "-") {
      deletions.add(oldLine);
      oldLine += 1;
    } else if (marker === "+") {
      additions.add(newLine);
      newLine += 1;
    } else if (marker === " " || line === "") {
      deletions.add(oldLine);
      additions.add(newLine);
      oldLine += 1;
      newLine += 1;
    }
  }
  return { additions, deletions };
}

/** Extracts the diff side and clamped line range for diff/code review comments; null for other kinds. */
export function getDiffCommentAnchorPosition(comment: ReviewComment): DiffCommentAnchorPosition | null {
  const anchor = comment.anchor;
  if (anchor.kind === "diff") {
    return {
      path: anchor.path,
      side: anchor.side,
      startLine: Math.min(anchor.startLine, anchor.endLine),
      endLine: Math.max(anchor.startLine, anchor.endLine),
    };
  }
  if (anchor.kind === "code") {
    return {
      path: anchor.path,
      side: "additions",
      startLine: Math.min(anchor.startLine, anchor.endLine),
      endLine: Math.max(anchor.startLine, anchor.endLine),
    };
  }
  return null;
}

/** Groups diff/code review comments once by normalized path so unrelated diff cards stay memoized. */
export function groupReviewCommentsByNormalizedPath(
  comments: readonly ReviewComment[],
): ReadonlyMap<string, readonly ReviewComment[]> {
  const map = new Map<string, ReviewComment[]>();
  for (const comment of comments) {
    const pos = getDiffCommentAnchorPosition(comment);
    if (!pos) continue;
    const key = normalizeDiffPath(pos.path);
    if (!key) continue;
    const existing = map.get(key);
    if (existing) existing.push(comment);
    else map.set(key, [comment]);
  }
  return map;
}

function countLines(content: string): number {
  if (content.length === 0) return 0;
  let lines = content.endsWith("\n") ? 0 : 1;
  for (let i = 0; i < content.length; i += 1) {
    if (content.charCodeAt(i) === 10) lines += 1;
  }
  return lines;
}

/**
 * Splits a file's saved review comments into inline diff annotations (whose end line is rendered in
 * the rich diff) and file-level comments (outside visible hunks or in plain-text fallback).
 */
export function partitionDiffReviewComments(
  comments: readonly ReviewComment[] | undefined,
  diff: Pick<GitDiffResult, "availability" | "patch" | "beforeContent" | "afterContent"> | null,
  rendersInline: boolean,
): {
  inlineComments: readonly ReviewComment[];
  fileLevelComments: readonly ReviewComment[];
} {
  if (!comments || comments.length === 0) {
    return { inlineComments: EMPTY_COMMENTS, fileLevelComments: EMPTY_COMMENTS };
  }
  if (!rendersInline || diff?.availability !== "patch") {
    return { inlineComments: EMPTY_COMMENTS, fileLevelComments: comments };
  }
  const sideLines = diff.patch ? getPatchSideLines(diff.patch) : null;
  const addedFileLineCount =
    !sideLines && diff.afterContent !== null && !diff.beforeContent ? countLines(diff.afterContent) : 0;

  const inlineComments: ReviewComment[] = [];
  const fileLevelComments: ReviewComment[] = [];
  for (const comment of comments) {
    const pos = getDiffCommentAnchorPosition(comment);
    if (!pos) {
      fileLevelComments.push(comment);
      continue;
    }
    const anchored = sideLines
      ? sideLines[pos.side].has(pos.endLine)
      : pos.side === "additions" && pos.endLine >= 1 && pos.endLine <= addedFileLineCount;
    if (anchored) inlineComments.push(comment);
    else fileLevelComments.push(comment);
  }
  return {
    inlineComments: inlineComments.length > 0 ? inlineComments : EMPTY_COMMENTS,
    fileLevelComments: fileLevelComments.length > 0 ? fileLevelComments : EMPTY_COMMENTS,
  };
}

/**
 * Merges inline AI findings (additions side) and inline saved review comments (additions/deletions)
 * into unique `(side, lineNumber)` slots for `DiffViewer.lineAnnotations` plus an O(1) lookup map.
 */
export function buildDiffLineAnnotations<TFinding extends { endLine: number }>(
  inlineFindings: readonly TFinding[],
  inlineComments: readonly ReviewComment[],
): {
  lineAnnotations: DiffLineAnnotation<undefined>[] | undefined;
  buckets: ReadonlyMap<string, DiffAnnotationBucket<TFinding>>;
} {
  const buckets = new Map<string, DiffAnnotationBucket<TFinding>>();
  const getOrCreate = (side: DiffSide, lineNumber: number): DiffAnnotationBucket<TFinding> => {
    const key = diffAnnotationKey(side, lineNumber);
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { side, lineNumber, findings: [], comments: [] };
      buckets.set(key, bucket);
    }
    return bucket;
  };

  for (const comment of inlineComments) {
    const pos = getDiffCommentAnchorPosition(comment);
    if (!pos) continue;
    getOrCreate(pos.side, pos.endLine).comments.push(comment);
  }
  for (const finding of inlineFindings) {
    getOrCreate("additions", finding.endLine).findings.push(finding);
  }

  if (buckets.size === 0) {
    return { lineAnnotations: undefined, buckets };
  }

  const sorted = [...buckets.values()].sort((left, right) => {
    if (left.lineNumber !== right.lineNumber) return left.lineNumber - right.lineNumber;
    if (left.side === right.side) return 0;
    return left.side === "deletions" ? -1 : 1;
  });

  return {
    lineAnnotations: sorted.map(({ side, lineNumber }) => ({
      side,
      lineNumber,
      metadata: undefined,
    })),
    buckets,
  };
}
