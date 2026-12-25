// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Re-anchoring of line-anchored review comments (specs/review-feedback.md, "Re-anchoring"): after a
// file changes, a comment whose quoted text still appears exactly once moves to that place, and one
// whose text is gone is outdated. The state is derived on read; it never changes the comment's
// status (open / resolved) or its sent mark. Pure: the caller passes the file's current text.
import type { ReviewCommentAnchor } from "./review-feedback.js";

export type ReviewAnchorState = "anchored" | "moved" | "outdated";

export interface ReviewAnchorResolution {
  state: ReviewAnchorState;
  /** Current 1-based line range of the quoted text (the stored range when anchored, absent when outdated). */
  startLine?: number;
  endLine?: number;
}

type LineAnchor = Extract<ReviewCommentAnchor, { kind: "code" | "diff" }>;

/** Anchors that follow the file's current text: code anchors and diff anchors on the added side. */
export function isReanchorableAnchor(anchor: ReviewCommentAnchor): anchor is LineAnchor {
  return anchor.kind === "code" || (anchor.kind === "diff" && anchor.side === "additions");
}

function normalize(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(/\n+$/, "");
}

/** Resolves where `anchor`'s quoted text is in `content` now. Anchors that cannot move resolve as anchored. */
export function resolveReviewAnchor(anchor: ReviewCommentAnchor, content: string): ReviewAnchorResolution {
  if (!isReanchorableAnchor(anchor)) return { state: "anchored" };
  const quote = normalize(anchor.code);
  if (quote.trim().length === 0) return { state: "anchored", startLine: anchor.startLine, endLine: anchor.endLine };
  const lines = normalize(content).split("\n");
  const quoteLines = quote.split("\n");
  const span = quoteLines.length;
  const start = Math.min(anchor.startLine, anchor.endLine);
  const matchesAt = (index: number): boolean => quoteLines.every((line, offset) => lines[index + offset] === line);
  if (start >= 1 && start - 1 + span <= lines.length && matchesAt(start - 1)) {
    return { state: "anchored", startLine: start, endLine: start + span - 1 };
  }
  const found: number[] = [];
  for (let index = 0; index + span <= lines.length; index += 1) if (matchesAt(index)) found.push(index);
  const only = found.length === 1 ? found[0] : undefined;
  if (only === undefined) return { state: "outdated" };
  return { state: "moved", startLine: only + 1, endLine: only + span };
}
