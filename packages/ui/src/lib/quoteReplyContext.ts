// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Hover Reply inset quote cards: bounded data model, ask-first insert bus, and prompt
// serialization/parsing (specs/composer-and-thread-ergonomics.md).

export interface QuoteReplyAttachment {
  id: string;
  workspaceKey: string;
  targetSessionId: string | null;
  sourceRowId?: number;
  authorLabel: string;
  excerpt: string;
  createdAt: number;
}

const MAX_AUTHOR_CHARS = 80;
const MAX_EXCERPT_CHARS = 1_000;
const MAX_QUOTES = 6;
const QUOTE_START_RE = /^<!--\s*orvlet-quote-reply:start(?:\s+row=(\d+))?\s*-->$/u;
const QUOTE_END = "<!-- orvlet-quote-reply:end -->";

const insertListeners = new Set<(quote: QuoteReplyAttachment) => void>();

export function buildQuoteReplyAttachment(input: {
  workspaceKey: string;
  targetSessionId: string | null;
  sourceRowId?: number;
  authorLabel?: string;
  text: string;
  id?: string;
  createdAt?: number;
}): QuoteReplyAttachment | null {
  const cleaned = input.text.replace(/\r\n/gu, "\n").trim();
  if (!cleaned) return null;
  const excerpt =
    cleaned.length <= MAX_EXCERPT_CHARS
      ? cleaned
      : `${cleaned.slice(0, MAX_EXCERPT_CHARS - 1).trimEnd()}…`;
  const authorLabel =
    (input.authorLabel ?? "Assistant").replace(/\s+/gu, " ").trim().slice(0, MAX_AUTHOR_CHARS) ||
    "Assistant";
  const createdAt = input.createdAt ?? Date.now();
  return {
    id: input.id ?? `quote:${input.sourceRowId ?? "text"}:${createdAt}`,
    workspaceKey: input.workspaceKey,
    targetSessionId: input.targetSessionId,
    ...(input.sourceRowId !== undefined ? { sourceRowId: input.sourceRowId } : {}),
    authorLabel,
    excerpt,
    createdAt,
  };
}

/** Inserts an inset quote reply card into the task's composer without sending. */
export function requestQuoteReplyInsert(quote: QuoteReplyAttachment): void {
  for (const listener of insertListeners) {
    listener(quote);
  }
}

export function onQuoteReplyInsert(
  listener: (quote: QuoteReplyAttachment) => void,
): () => void {
  insertListeners.add(listener);
  return () => {
    insertListeners.delete(listener);
  };
}

export function buildQuoteReplyCopyMarkdown(quote: QuoteReplyAttachment): string {
  const quoted = quote.excerpt
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
  return `> Replying to ${quote.authorLabel}:\n${quoted}`;
}

function serializeOneQuote(quote: QuoteReplyAttachment): string {
  const rowAttr = quote.sourceRowId !== undefined ? ` row=${quote.sourceRowId}` : "";
  const safeAuthor = quote.authorLabel.replace(/[\r\n]+/gu, " ").trim().slice(0, MAX_AUTHOR_CHARS);
  return [
    `<!-- orvlet-quote-reply:start${rowAttr} -->`,
    `Replying to ${safeAuthor}:`,
    ...quote.excerpt.split("\n").map((line) => `> ${line}`),
    QUOTE_END,
  ].join("\n");
}

export function buildPromptWithQuoteReplies(
  text: string,
  quotes: readonly QuoteReplyAttachment[],
): string {
  if (quotes.length === 0) return text;
  const blocks = quotes.slice(0, MAX_QUOTES).map(serializeOneQuote).join("\n\n");
  const trimmed = text.trimEnd();
  return trimmed ? `${trimmed}\n\n${blocks}` : blocks;
}

export function parsePromptQuoteReplies(
  content: string,
  workspaceKey = "",
): {
  visibleContent: string;
  quoteReplies: QuoteReplyAttachment[];
} {
  const quotes: QuoteReplyAttachment[] = [];
  let remaining = content.trimEnd();

  while (remaining.endsWith(QUOTE_END)) {
    const endIdx = remaining.length - QUOTE_END.length;
    const beforeEnd = remaining.slice(0, endIdx).trimEnd();
    const lines = beforeEnd.split("\n");
    let startLineIndex = -1;
    let sourceRowId: number | undefined;
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const match = QUOTE_START_RE.exec(lines[i]!.trim());
      if (match) {
        startLineIndex = i;
        sourceRowId = match[1] ? Number(match[1]) : undefined;
        break;
      }
    }
    if (startLineIndex < 0) break;
    const bodyLines = lines.slice(startLineIndex + 1);
    const header = bodyLines[0] ?? "";
    const authorMatch = /^Replying to\s+(.+):$/u.exec(header.trim());
    const authorLabel = authorMatch?.[1]?.trim() || "Assistant";
    const quoteLines = (authorMatch ? bodyLines.slice(1) : bodyLines).map((line) =>
      line.startsWith("> ") ? line.slice(2) : line.startsWith(">") ? line.slice(1) : line,
    );
    quotes.unshift({
      id: `quote:${sourceRowId ?? quotes.length}`,
      workspaceKey,
      targetSessionId: null,
      ...(sourceRowId !== undefined ? { sourceRowId } : {}),
      authorLabel,
      excerpt: quoteLines.join("\n").trim(),
      createdAt: 0,
    });
    remaining = lines.slice(0, startLineIndex).join("\n").trimEnd();
  }

  return {
    visibleContent: quotes.length > 0 ? remaining : content,
    quoteReplies: quotes,
  };
}
