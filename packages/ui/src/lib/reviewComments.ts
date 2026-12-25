// Review comments (specs/review-feedback.md): the structured feedback message sent to the task,
// anchor labels and which comments a send includes. Pure; the comments themselves live on the
// workspace host (IReviewCommentService).
import {
  describeElementFeedbackItem,
  elementTargetContent,
  elementTargetLabel,
  type ReviewAnchorResolution,
  type ReviewComment,
  type ReviewCommentAnchor,
} from "@orvlet/shared";
import { buildPromptWithCodeComments, type CodeCommentComposerAttachment } from "@/lib/codeCommentContext.js";

export const REVIEW_FEEDBACK_HEADER = "Address these review comments. Say which ones you addressed.";
const REMOVED_LINES_NOTE = "(These lines were removed; the line numbers refer to the previous version of the file.)";

export type ReviewSendMode = "unsent" | "allOpen";

/** Jump destination derived from a review comment anchor (specs/diff-review.md). */
export interface ReviewAnchorJumpTarget {
  path: string;
  line?: number;
  side?: "additions" | "deletions";
  anchorKind: ReviewCommentAnchor["kind"];
  commentId?: string;
}

/**
 * The comments a send includes: open non-image comments, and with "unsent" only those not sent yet.
 * When `commentIds` is provided, restricts the selection to those specific comment ids.
 */
export function selectCommentsToSend(
  comments: readonly ReviewComment[],
  mode: ReviewSendMode,
  commentIds?: readonly string[],
): ReviewComment[] {
  const allowedIds = commentIds ? new Set(commentIds) : null;
  return comments.filter(
    (comment) =>
      comment.anchor.kind !== "image" &&
      comment.status === "open" &&
      (mode === "allOpen" || comment.sentAt === undefined) &&
      (allowedIds === null || allowedIds.has(comment.id)),
  );
}

/** Derives a clickable jump target for a review comment, or null when the anchor has no file path. */
export function getReviewAnchorJumpTarget(
  comment: ReviewComment,
  resolution?: ReviewAnchorResolution,
): ReviewAnchorJumpTarget | null {
  const anchor = comment.anchor;
  switch (anchor.kind) {
    case "diff": {
      const line =
        resolution?.state === "moved" && resolution.startLine
          ? resolution.startLine
          : Math.min(anchor.startLine, anchor.endLine);
      return { path: anchor.path, line, side: anchor.side, anchorKind: "diff", commentId: comment.id };
    }
    case "code": {
      const line =
        resolution?.state === "moved" && resolution.startLine
          ? resolution.startLine
          : Math.min(anchor.startLine, anchor.endLine);
      return { path: anchor.path, line, anchorKind: "code", commentId: comment.id };
    }
    case "json":
      return { path: anchor.path, line: anchor.line, anchorKind: "json", commentId: comment.id };
    case "artifact":
    case "element":
    case "image":
      return { path: anchor.path, anchorKind: anchor.kind, commentId: comment.id };
    case "plan":
      return null;
  }
}

function lineLabel(startLine: number, endLine: number): string {
  const start = Math.min(startLine, endLine);
  const end = Math.max(startLine, endLine);
  return start === end ? String(start) : `${start}-${end}`;
}

/** One short line naming what a comment is about. */
export function reviewAnchorLabel(anchor: ReviewCommentAnchor): string {
  switch (anchor.kind) {
    case "artifact":
      return anchor.quote ? `${anchor.path}` : `${anchor.path} (whole artifact)`;
    case "plan":
      return "Plan";
    case "diff":
      return `${anchor.path}:${lineLabel(anchor.startLine, anchor.endLine)}${anchor.side === "deletions" ? " (removed lines)" : ""}`;
    case "code":
      return `${anchor.path}:${lineLabel(anchor.startLine, anchor.endLine)}`;
    case "json":
      return `${anchor.path} · ${anchor.pointer || "(root)"}`;
    case "element":
      return `${anchor.path} · ${elementTargetLabel(anchor.target)}`;
    case "image":
      return anchor.keep ? `${anchor.path} · kept` : anchor.point ? `${anchor.path} · point ${Math.round(anchor.point.x * 100)}%, ${Math.round(anchor.point.y * 100)}%` : `${anchor.path} · whole image`;
  }
}

/** The quoted text or code a comment is anchored to ("" for a whole artifact). */
export function reviewAnchorQuote(anchor: ReviewCommentAnchor): string {
  if (anchor.kind === "element") return elementTargetContent(anchor.target);
  if (anchor.kind === "json") return anchor.value;
  if (anchor.kind === "image") return "";
  return anchor.kind === "diff" || anchor.kind === "code" ? anchor.code : anchor.quote;
}

function quoteBlock(text: string): string {
  return text
    .trim()
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
}

/**
 * The message a send puts in the task: a header, the artifact and plan comments with their quotes,
 * then the diff and code comments in the composer's code comment format. That block must come last:
 * the transcript renders a trailing code comment block as code comment cards.
 */
export function buildReviewFeedbackMessage(
  comments: readonly ReviewComment[],
  scope: { workspacePath: string; workspaceIdentity?: string },
  /** A review chat delivery: names the task that keeps the comments so the agent can resolve them. */
  delivery?: { reviewTaskId: string },
): string {
  const codeLike = comments.filter((comment) => comment.anchor.kind === "diff" || comment.anchor.kind === "code");
  const textLike = comments.filter(
    (comment) => comment.anchor.kind === "artifact" || comment.anchor.kind === "plan" || comment.anchor.kind === "json",
  );
  const attachments: CodeCommentComposerAttachment[] = codeLike.map((comment) => {
    const anchor = comment.anchor as Extract<ReviewCommentAnchor, { kind: "diff" | "code" }>;
    const removed = anchor.kind === "diff" && anchor.side === "deletions";
    return {
      id: `review-comment-${comment.id}`,
      workspacePath: scope.workspacePath,
      ...(scope.workspaceIdentity ? { workspaceIdentity: scope.workspaceIdentity } : {}),
      sourcePath: anchor.path,
      sourceTitle: anchor.path.split(/[\\/]/u).filter(Boolean).pop() ?? anchor.path,
      startLine: Math.min(anchor.startLine, anchor.endLine),
      endLine: Math.max(anchor.startLine, anchor.endLine),
      selectedText: anchor.code,
      comment: removed ? `${comment.body}\n${REMOVED_LINES_NOTE}` : comment.body,
    };
  });
  const elements = comments.filter(
    (comment): comment is ReviewComment & { anchor: Extract<ReviewCommentAnchor, { kind: "element" }> } =>
      comment.anchor.kind === "element",
  );
  const sections: string[] = [REVIEW_FEEDBACK_HEADER];
  if (delivery) {
    const listed = comments.map((comment) => `- ${comment.id}: ${reviewAnchorLabel(comment.anchor)}`);
    sections.push(
      [
        "# Review conversation",
        `Review task: ${delivery.reviewTaskId}`,
        "Comment ids:",
        ...listed,
        "Address each comment. When you have made the change a comment asks for, call ReviewCommentResolve with the review task id and the ids you addressed.",
      ].join("\n"),
    );
  }
  if (elements.length > 0) {
    const items = elements.map((comment, index) => describeElementFeedbackItem(index + 1, comment.anchor, comment.body));
    sections.push(`# Element comments (change only these elements):\n\n${items.join("\n\n")}`);
  }
  if (textLike.length > 0) {
    const items = textLike.map((comment, index) => {
      const anchor = comment.anchor as Extract<ReviewCommentAnchor, { kind: "artifact" | "plan" | "json" }>;
      if (anchor.kind === "json") {
        const value = anchor.value.trim() ? `Value: ${anchor.value.trim()}\n` : "";
        return `## Note ${index + 1}\nFile: ${anchor.path}\nJSON pointer: ${anchor.pointer || "(root)"} (line ${anchor.line})\n${value}Comment:\n${comment.body.trim()}\n`;
      }
      const where = anchor.kind === "artifact" ? `Artifact: ${anchor.path}` : "Plan";
      const quote = anchor.quote.trim() ? `Quote:\n${quoteBlock(anchor.quote)}\n` : "Quote: (the whole artifact)\n";
      return `## Note ${index + 1}\n${where}\n${quote}Comment:\n${comment.body.trim()}\n`;
    });
    sections.push(`# Artifact and plan comments:\n\n${items.join("\n")}`.trimEnd());
  }
  const codeBlock = buildPromptWithCodeComments("", attachments);
  if (codeBlock) sections.push(codeBlock);
  return sections.join("\n\n");
}

/** A sent comment is a read-only record: it is no longer edited or deleted, only resolved or reopened. */
export function isReviewCommentReadOnly(comment: ReviewComment): boolean {
  return comment.sentAt !== undefined;
}

/**
 * The compact delivery line for a review message ("Sent 3 review comments on file.ts"), rebuilt
 * from the message text itself, or null when the text is not a review delivery.
 */
export function summarizeReviewDelivery(text: string): string | null {
  if (!text.startsWith(REVIEW_FEEDBACK_HEADER)) return null;
  const count =
    (text.match(/^## Note \d+$/gmu)?.length ?? 0) +
    (text.match(/^File: .+$/gmu)?.length ?? 0) -
    (text.match(/^JSON pointer: .+$/gmu)?.length ?? 0) +
    (text.match(/^## Element \d+/gmu)?.length ?? 0);
  if (count === 0) return null;
  const files = new Set<string>();
  for (const match of text.matchAll(/^(?:File|Artifact): (.+)$/gmu)) files.add(match[1]!.trim());
  const noun = count === 1 ? "review comment" : "review comments";
  if (files.size !== 1) return `Sent ${count} ${noun}`;
  const path = [...files][0]!;
  return `Sent ${count} ${noun} on ${path.split(/[\\/]/u).filter(Boolean).pop() ?? path}`;
}

export type ReviewFileFlag = "draft" | "sent" | "none";

export interface ReviewFileSummary {
  path: string;
  open: number;
  resolved: number;
  /** Open comments not sent yet. */
  drafts: number;
  /** Accent while an unsent draft is open, muted once only sent comments remain. */
  flag: ReviewFileFlag;
  /** Every comment on the file is resolved; the file stays listed until the user ticks Done. */
  fullyResolved: boolean;
}

function commentFilePath(anchor: ReviewCommentAnchor): string | null {
  return anchor.kind === "diff" || anchor.kind === "code" || anchor.kind === "artifact" || anchor.kind === "element" || anchor.kind === "json"
    ? anchor.path
    : null;
}

/** One summary per file the comments are about (plan comments belong to no file), in path order. */
export function summarizeReviewFiles(comments: readonly ReviewComment[]): ReviewFileSummary[] {
  const byPath = new Map<string, ReviewComment[]>();
  for (const comment of comments) {
    const path = commentFilePath(comment.anchor);
    if (path !== null) byPath.set(path, [...(byPath.get(path) ?? []), comment]);
  }
  return [...byPath.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([path, list]) => {
      const open = list.filter((comment) => comment.status === "open");
      const drafts = open.filter((comment) => comment.sentAt === undefined).length;
      return {
        path,
        open: open.length,
        resolved: list.length - open.length,
        drafts,
        flag: drafts > 0 ? "draft" : open.length > 0 ? "sent" : "none",
        fullyResolved: open.length === 0,
      };
    });
}

/** Files shown in the review list: everything except fully resolved files the user has ticked Done. */
export function visibleReviewFiles(files: readonly ReviewFileSummary[], done: ReadonlySet<string>): ReviewFileSummary[] {
  return files.filter((file) => !(file.fullyResolved && done.has(file.path)));
}

/** The flag of the file a tab shows; `tabPath` may be absolute while comments hold the path they were made on. */
export function reviewFlagForPath(files: readonly ReviewFileSummary[], tabPath: string): ReviewFileFlag {
  const normalized = tabPath.replace(/\\/gu, "/");
  let best: ReviewFileFlag = "none";
  for (const file of files) {
    const path = file.path.replace(/\\/gu, "/").replace(/^\.\//u, "");
    if (normalized === path || normalized.endsWith(`/${path}`)) {
      if (file.flag === "draft") return "draft";
      if (file.flag === "sent") best = "sent";
    }
  }
  return best;
}

/** The comments of one send, split into those about a file (one review chat per file) and the rest. */
export function groupCommentsForDelivery(comments: readonly ReviewComment[]): {
  files: Array<{ path: string; comments: ReviewComment[] }>;
  rest: ReviewComment[];
} {
  const byPath = new Map<string, ReviewComment[]>();
  const rest: ReviewComment[] = [];
  for (const comment of comments) {
    const path = commentFilePath(comment.anchor);
    if (path === null) rest.push(comment);
    else byPath.set(path, [...(byPath.get(path) ?? []), comment]);
  }
  return {
    files: [...byPath.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([path, list]) => ({ path, comments: list })),
    rest,
  };
}

/** The review chat that last received comments about `path`, or null when none did. */
export function existingReviewChat(comments: readonly ReviewComment[], path: string): string | null {
  let best: { at: number; chat: string } | null = null;
  for (const comment of comments) {
    if (comment.deliveredTo && comment.sentAt !== undefined && commentFilePath(comment.anchor) === path) {
      if (!best || comment.sentAt >= best.at) best = { at: comment.sentAt, chat: comment.deliveredTo };
    }
  }
  return best?.chat ?? null;
}

/** The title of a file's review chat. */
export function reviewChatTitle(path: string): string {
  return `Review: ${path.split(/[\\/]/u).filter(Boolean).pop() ?? path}`;
}
