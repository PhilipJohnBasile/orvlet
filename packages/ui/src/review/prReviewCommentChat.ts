// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Formats a PR review comment as a structured file/line/author quote for the active task composer
// (specs/forge-files-worktree-dx.md). Never submits automatically.
import { sendTextToTaskComposer } from "@/git-action-menu/fixChecksToComposer.js";

const MAX_DIFF_EXCERPT_LINES = 12;

export interface PrReviewCommentChatInput {
  path?: string | null;
  line?: number | null;
  endLine?: number | null;
  side?: "left" | "right" | "LEFT" | "RIGHT" | null;
  author?: string | null;
  body: string;
  diffExcerpt?: string | null;
  pullRequestNumber?: number | null;
  pullRequestTitle?: string | null;
}

function formatLocation(input: Pick<PrReviewCommentChatInput, "path" | "line" | "endLine" | "side">): string | null {
  const cleanPath = input.path?.trim();
  if (!cleanPath) return null;
  const start = typeof input.line === "number" && input.line > 0 ? input.line : null;
  const end = typeof input.endLine === "number" && start !== null && input.endLine > start ? input.endLine : null;
  const lineSuffix = start === null ? "" : end !== null ? `:${start}-${end}` : `:${start}`;
  const sideText = input.side ? ` (${input.side.toLowerCase()})` : "";
  return `\`${cleanPath}${lineSuffix}\`${sideText}`;
}

function formatDiffExcerpt(diffExcerpt: string | null | undefined): string | null {
  const trimmed = diffExcerpt?.trim();
  if (!trimmed) return null;
  const lines = trimmed.split(/\r?\n/u);
  const bounded = lines.length <= MAX_DIFF_EXCERPT_LINES ? lines : lines.slice(-MAX_DIFF_EXCERPT_LINES);
  return `\`\`\`diff\n${bounded.join("\n")}\n\`\`\``;
}

function quoteMarkdownLines(body: string): string {
  const trimmed = body.trim();
  if (!trimmed) return "> (empty comment)";
  return trimmed
    .split(/\r?\n/u)
    .map((line) => (line.length > 0 ? `> ${line}` : ">"))
    .join("\n");
}

/**
 * Formats a PR review comment into a deterministic structured Markdown quote carrying
 * optional PR metadata, file/line location, author attribution, diff excerpt, and body.
 */
export function formatPrReviewCommentForChat(input: PrReviewCommentChatInput): string {
  const prefix =
    typeof input.pullRequestNumber === "number" && input.pullRequestNumber > 0
      ? `PR #${input.pullRequestNumber}${input.pullRequestTitle?.trim() ? ` (${input.pullRequestTitle.trim()})` : ""} review comment`
      : "PR review comment";
  const location = formatLocation(input);
  const author = input.author?.trim();
  const parts = [prefix];
  if (location) parts.push(`on ${location}`);
  if (author) parts.push(`by @${author.replace(/^@+/u, "")}`);
  const header = `${parts.join(" ")}:`;

  const blocks = [header];
  const diff = formatDiffExcerpt(input.diffExcerpt);
  if (diff) blocks.push(diff);
  blocks.push(quoteMarkdownLines(input.body));
  return `${blocks.join("\n\n")}\n`;
}

/**
 * Dispatches a formatted PR review comment quote into the active task composer (unsent) or
 * invokes `onDispatch` when provided.
 */
export function addPrReviewCommentToChat(
  params: PrReviewCommentChatInput & {
    workspacePath: string;
    workspaceIdentity?: string;
    taskId?: string | null;
    onDispatch?: (markdown: string) => void;
  },
): { markdown: string; target: "callback" | "composer" | "draft" } {
  const markdown = formatPrReviewCommentForChat(params);
  if (params.onDispatch) {
    params.onDispatch(markdown);
    return { markdown, target: "callback" };
  }
  const target = sendTextToTaskComposer({
    workspacePath: params.workspacePath,
    ...(params.workspaceIdentity ? { workspaceIdentity: params.workspaceIdentity } : {}),
    taskId: params.taskId ?? null,
    text: markdown,
  });
  return { markdown, target };
}
