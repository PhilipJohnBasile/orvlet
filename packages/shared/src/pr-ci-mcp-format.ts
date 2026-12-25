// Pure constants, opaque cursor codecs, check summary, pagination, and CI log slicing helpers
// for the Agent PR/CI MCP toolkit (specs/agent-pr-ci-mcp-tools.md). Zero Node/FS/network I/O.
import { z } from "zod";
import type { GitHubCheck, GitHubReviewThread } from "./git.js";

export const PR_CI_CONVERSATION_PAGE_CHARS = 32_000;
export const PR_CI_DIFF_PAGE_CHARS = 32_000;
export const PR_CI_BODY_MAX_CHARS = 32_000;
export const PR_CI_CHECK_RUNS_MAX = 100;
export const PR_CI_LIST_LIMIT_MAX = 100;
export const PR_CI_LIST_LIMIT_DEFAULT = 30;
export const PR_CI_REVIEW_COMMENTS_MAX = 50;
export const PR_CI_CI_LOG_TAIL_LINES_DEFAULT = 200;
export const PR_CI_CI_LOG_TAIL_LINES_MAX = 2_000;
export const PR_CI_CI_LOG_TOTAL_MAX_CHARS = 64_000;
export const PR_CI_CI_LOG_MAX_CHECKS = 5;
export const PR_CI_GUIDE_BATCH_MAX = 20;
export const PR_CI_LINK_BATCH_MAX = 20;
export const PR_CI_THREAD_LINKS_PAGE_SIZE = 50;

export const PR_CI_SUBAGENT_WATCH_REFUSAL =
  "Subagents cannot watch pull requests. The parent task owns the pull request: finish your task and report back instead.";
export const PR_CI_STACK_AUTO_CONFLICT = "A stack merge cannot be combined with auto-merge.";
export const PR_CI_INVALID_CURSOR_MESSAGE =
  "This cursor is not valid for this tool. Pass a nextCursor from the previous response.";

// eslint-disable-next-line no-control-regex -- ANSI escape sequences are control characters by definition.
const ANSI_ESCAPE_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
}

function base64UrlToBytes(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/u.test(text) || text.length > 4_096) return null;
  const padded = text.replace(/-/gu, "+").replace(/_/gu, "/") + "=".repeat((4 - (text.length % 4)) % 4);
  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

export function encodePrCiCursor(payload: unknown): string {
  return bytesToBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
}

export function decodePrCiCursor<T>(
  cursor: string,
  schema: z.ZodType<T>,
): { ok: true; value: T } | { ok: false; message: string } {
  const bytes = base64UrlToBytes(cursor.trim());
  if (!bytes) return { ok: false, message: PR_CI_INVALID_CURSOR_MESSAGE };
  try {
    const raw: unknown = JSON.parse(new TextDecoder().decode(bytes));
    const parsed = schema.safeParse(raw);
    return parsed.success
      ? { ok: true, value: parsed.data }
      : { ok: false, message: PR_CI_INVALID_CURSOR_MESSAGE };
  } catch {
    return { ok: false, message: PR_CI_INVALID_CURSOR_MESSAGE };
  }
}

export const prReadCursorSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("diff"), offset: z.number().int().nonnegative() }).strict(),
  z
    .object({
      kind: z.literal("conversation"),
      threadOffset: z.number().int().nonnegative(),
      commentOffset: z.number().int().nonnegative(),
      includeResolved: z.boolean(),
    })
    .strict(),
]);
export type PrReadCursor = z.infer<typeof prReadCursorSchema>;

export const prListCursorSchema = z
  .object({ kind: z.literal("pr_list"), offset: z.number().int().nonnegative() })
  .strict();
export type PrListCursor = z.infer<typeof prListCursorSchema>;

export const threadLinksCursorSchema = z
  .object({ kind: z.literal("thread_links"), after: z.string().min(1).max(1_024) })
  .strict();
export type ThreadLinksCursor = z.infer<typeof threadLinksCursorSchema>;

export interface PrChecksSummary {
  passed: number;
  pending: number;
  failed: string[];
  incomplete?: true;
}

export function summarizePrChecks(checks: readonly GitHubCheck[]): PrChecksSummary {
  let passed = 0;
  let pending = 0;
  const failed: string[] = [];
  for (const check of checks) {
    if (check.state === "fail" || check.state === "cancel") {
      failed.push(check.workflow ? `${check.workflow} / ${check.name}` : check.name);
    } else if (check.state === "pending") {
      pending += 1;
    } else {
      passed += 1;
    }
  }
  return { passed, pending, failed };
}

export interface PrConversationCommentItem {
  id: string;
  author: string | null;
  body: string;
  createdAt: string;
}

export interface PrConversationThreadItem {
  id: string;
  path: string;
  line: number | null;
  isResolved: boolean;
  isOutdated: boolean;
  comments: Array<{ author: string | null; body: string; createdAt: string }>;
  moreComments: boolean;
}

export function mapReviewThreadForRead(thread: GitHubReviewThread, index: number): PrConversationThreadItem {
  const comments =
    thread.comments && thread.comments.length > 0
      ? thread.comments.map((comment) => ({
          author: comment.author,
          body: comment.body,
          createdAt: comment.createdAt ?? "",
        }))
      : thread.comment
        ? [{ author: thread.comment.author, body: thread.comment.body, createdAt: "" }]
        : [];
  return {
    id: thread.id ?? `thread-${index + 1}`,
    path: thread.path,
    line: thread.line ?? thread.originalLine,
    isResolved: thread.isResolved,
    isOutdated: thread.isOutdated ?? false,
    comments,
    moreComments: thread.moreComments ?? false,
  };
}

export function paginatePrConversation(input: {
  threads: readonly PrConversationThreadItem[];
  comments: readonly PrConversationCommentItem[];
  threadOffset: number;
  commentOffset: number;
  includeResolved: boolean;
  threadsTruncated?: boolean;
  commentsTruncated?: boolean;
  maxChars?: number;
}): {
  reviewThreads: PrConversationThreadItem[];
  comments: PrConversationCommentItem[];
  truncated: boolean;
  nextCursor: string | null;
} {
  const limit = input.maxChars ?? PR_CI_CONVERSATION_PAGE_CHARS;
  const reviewThreads: PrConversationThreadItem[] = [];
  const comments: PrConversationCommentItem[] = [];
  let size = 0;
  let tIdx = Math.min(Math.max(0, input.threadOffset), input.threads.length);
  let cIdx = Math.min(Math.max(0, input.commentOffset), input.comments.length);

  const fits = (item: unknown): boolean => {
    const nextSize = size + JSON.stringify(item).length;
    if (nextSize > limit && reviewThreads.length + comments.length > 0) return false;
    size = nextSize;
    return true;
  };

  while (tIdx < input.threads.length) {
    const thread = input.threads[tIdx]!;
    if (input.includeResolved || !thread.isResolved) {
      if (!fits(thread)) break;
      reviewThreads.push(thread);
    }
    tIdx += 1;
  }

  const threadsDone = tIdx >= input.threads.length;
  if (threadsDone) {
    while (cIdx < input.comments.length) {
      const comment = input.comments[cIdx]!;
      if (!fits(comment)) break;
      comments.push(comment);
      cIdx += 1;
    }
  }

  const done = threadsDone && cIdx >= input.comments.length;
  return {
    reviewThreads,
    comments,
    truncated: !done || input.threadsTruncated === true || input.commentsTruncated === true,
    nextCursor: done
      ? null
      : encodePrCiCursor({
          kind: "conversation",
          threadOffset: tIdx,
          commentOffset: cIdx,
          includeResolved: input.includeResolved,
        } satisfies PrReadCursor),
  };
}

export function paginatePrDiff(input: {
  text: string;
  providerTruncated: boolean;
  offset: number;
  maxChars?: number;
}): { patch: string; truncated: boolean; nextCursor: string | null } {
  const limit = input.maxChars ?? PR_CI_DIFF_PAGE_CHARS;
  const start = Math.min(Math.max(0, input.offset), input.text.length);
  if (start >= input.text.length) {
    return { patch: "", truncated: input.providerTruncated, nextCursor: null };
  }
  const remaining = input.text.length - start;
  if (remaining <= limit) {
    return { patch: input.text.slice(start), truncated: input.providerTruncated, nextCursor: null };
  }
  let end = start + limit;
  const lastNewline = input.text.lastIndexOf("\n", end);
  if (lastNewline > start) end = lastNewline + 1;
  return {
    patch: input.text.slice(start, end),
    truncated: true,
    nextCursor: encodePrCiCursor({ kind: "diff", offset: end } satisfies PrReadCursor),
  };
}

export function sliceCiLogTail(
  raw: string,
  tailLines = PR_CI_CI_LOG_TAIL_LINES_DEFAULT,
  maxChars = PR_CI_CI_LOG_TOTAL_MAX_CHARS,
): { log: string; truncated: boolean } {
  const clampedLines = Math.max(1, Math.min(PR_CI_CI_LOG_TAIL_LINES_MAX, Math.trunc(tailLines)));
  const clean = raw.replace(ANSI_ESCAPE_RE, "").replace(/\r\n/gu, "\n").trimEnd();
  if (!clean) return { log: "", truncated: false };
  const allLines = clean.split("\n");
  let truncated = allLines.length > clampedLines;
  let text = truncated ? allLines.slice(-clampedLines).join("\n") : clean;
  if (text.length > maxChars) {
    truncated = true;
    text = text.slice(text.length - maxChars);
  }
  return { log: text, truncated };
}

export function extractActionsRunId(link: string | null | undefined): string | null {
  if (!link) return null;
  const match = /\/actions\/runs\/(\d{1,20})(?:[/?#]|$)/u.exec(link);
  return match?.[1] ?? null;
}
