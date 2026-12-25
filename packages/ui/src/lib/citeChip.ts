// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 3138: Cite in composer. The selected words of an assistant message become a chip at the caret; the user
// edits a comment inside it. The chip's Markdown is a link to the source row with the quoted words as its text, so
// the sent message says which words were quoted and what the comment is, and the chip keeps its own copy of the
// words if the source later changes. Clicking the chip scrolls to the source. Pure helpers.
import { requestChatHighlight } from "@/lib/chatHighlightBus.js";

const PREFIX = "cite:";
const MAX_EXCERPT = 120;

export function citeExcerpt(text: string): string {
  const flat = text.replace(/\s+/gu, " ").trim();
  return flat.length > MAX_EXCERPT ? `${flat.slice(0, MAX_EXCERPT - 1).trimEnd()}…` : flat;
}

export function citeChipId(input: { workspacePath: string; sessionId: string; rowId: number; excerpt: string }): string {
  return `${PREFIX}${encodeURIComponent(input.workspacePath)}:${encodeURIComponent(input.sessionId)}:${input.rowId}:${encodeURIComponent(input.excerpt)}`;
}

export function parseCiteChipId(id: string): { workspacePath: string; sessionId: string; rowId: number; excerpt: string } | null {
  if (!id.startsWith(PREFIX)) return null;
  const [workspace, session, row, excerpt] = id.slice(PREFIX.length).split(":");
  if (workspace === undefined || session === undefined || row === undefined || excerpt === undefined) return null;
  try {
    const rowId = Number.parseInt(row, 10);
    return Number.isFinite(rowId) ? { workspacePath: decodeURIComponent(workspace), sessionId: decodeURIComponent(session), rowId, excerpt: decodeURIComponent(excerpt) } : null;
  } catch {
    return null;
  }
}

export function buildCiteMention(input: { workspacePath: string; sessionId: string; rowId: number; text: string }) {
  const excerpt = citeExcerpt(input.text);
  const label = `“${excerpt}”`;
  const safe = label.replaceAll("\\", "\\\\").replaceAll("[", "\\[").replaceAll("]", "\\]");
  const link = `task://${input.sessionId}#row-${input.rowId}`;
  return {
    id: citeChipId({ workspacePath: input.workspacePath, sessionId: input.sessionId, rowId: input.rowId, excerpt }),
    category: "sessions" as const,
    label,
    value: link,
    markdown: `[${safe}](${link})`,
    data: { citationComment: "" },
  };
}

/** The accepted comment is ordinary prompt text, not source identity or link text. */
export function citeCommentMarkdown(quoteMarkdown: string, comment: string): string {
  return comment ? `${quoteMarkdown}\n${comment}` : quoteMarkdown;
}

/** Clicking a cite chip scrolls the conversation to the quoted words. */
export function openCiteChip(id: string): boolean {
  const target = parseCiteChipId(id);
  if (!target) return false;
  requestChatHighlight({ taskId: target.sessionId, workspacePath: target.workspacePath, query: target.excerpt.replace(/…$/u, ""), snippet: target.excerpt });
  return true;
}
