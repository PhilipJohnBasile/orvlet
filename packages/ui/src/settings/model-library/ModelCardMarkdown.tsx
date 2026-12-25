// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Safe, zero-network Markdown renderer for live Hugging Face and ModelScope README.md model cards.
 * Renders headings, paragraphs, bold/italic/inline code, lists, blockquotes, fenced code blocks,
 * GFM tables, and safe http(s) links without injecting raw HTML or auto-fetching remote images.
 */
import type { ReactNode } from "react";

type MarkdownBlock =
  | { type: "heading"; level: 1 | 2 | 3 | 4; text: string }
  | { type: "paragraph"; text: string }
  | { type: "list"; ordered: boolean; items: string[] }
  | { type: "code"; lang: string; code: string }
  | { type: "quote"; lines: string[] }
  | { type: "table"; headers: string[]; rows: string[][] }
  | { type: "hr" };

function stripHtmlAndBadges(markdown: string): string {
  return markdown
    .replace(/^---\s*\n[\s\S]*?\n---\s*\n?/u, "")
    .replace(/<!--[\s\S]*?-->/gu, "")
    .replace(/<img\b[^>]*>/giu, "")
    .replace(/<\/?(?:div|p|center|span|details|summary|figure|figcaption|br|hr|picture|source|a)\b[^>]*>/giu, "\n")
    .replace(/\[!\[[^\]]*\]\([^)]+\)\]\([^)]+\)/gu, "")
    .replace(/!\[[^\]]*\]\([^)]+\)/gu, "");
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/u, "").replace(/\|$/u, "");
  return trimmed.split("|").map((cell) => cell.trim());
}

export function parseModelCardBlocks(markdown: string): MarkdownBlock[] {
  const cleaned = stripHtmlAndBadges(markdown);
  const lines = cleaned.split(/\r?\n/u);
  const blocks: MarkdownBlock[] = [];
  let index = 0;

  while (index < lines.length && blocks.length < 180) {
    const line = lines[index] ?? "";
    const trimmed = line.trim();
    if (!trimmed) {
      index += 1;
      continue;
    }

    // Fenced code block
    if (trimmed.startsWith("```")) {
      const lang = trimmed.slice(3).trim().split(/\s+/u)[0] ?? "";
      const codeLines: string[] = [];
      index += 1;
      while (index < lines.length && !(lines[index] ?? "").trim().startsWith("```")) {
        codeLines.push(lines[index] ?? "");
        index += 1;
      }
      if (index < lines.length) index += 1;
      blocks.push({ type: "code", lang, code: codeLines.join("\n").trimEnd() });
      continue;
    }

    // Horizontal rule
    if (/^(?:---+|\*\*\*+|___+)$/u.test(trimmed)) {
      blocks.push({ type: "hr" });
      index += 1;
      continue;
    }

    // Heading
    const headingMatch = trimmed.match(/^(#{1,4})\s+(.+?)\s*#*$/u);
    if (headingMatch?.[1] && headingMatch[2]) {
      blocks.push({
        type: "heading",
        level: Math.min(4, headingMatch[1].length) as 1 | 2 | 3 | 4,
        text: headingMatch[2],
      });
      index += 1;
      continue;
    }

    // GFM Table
    if (
      trimmed.includes("|") &&
      index + 1 < lines.length &&
      /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/u.test(lines[index + 1] ?? "")
    ) {
      const headers = splitTableRow(trimmed);
      index += 2;
      const rows: string[][] = [];
      while (index < lines.length && (lines[index] ?? "").includes("|") && (lines[index] ?? "").trim().length > 0) {
        rows.push(splitTableRow(lines[index] ?? ""));
        index += 1;
      }
      blocks.push({ type: "table", headers, rows });
      continue;
    }

    // Blockquote
    if (trimmed.startsWith(">")) {
      const quoteLines: string[] = [];
      while (index < lines.length && (lines[index] ?? "").trim().startsWith(">")) {
        quoteLines.push((lines[index] ?? "").trim().replace(/^>\s?/u, ""));
        index += 1;
      }
      blocks.push({ type: "quote", lines: quoteLines });
      continue;
    }

    // Unordered or ordered list
    const bulletMatch = trimmed.match(/^[-*+]\s+(.+)$/u);
    const orderedMatch = trimmed.match(/^\d+[.)]\s+(.+)$/u);
    if (bulletMatch || orderedMatch) {
      const ordered = Boolean(orderedMatch);
      const items: string[] = [];
      const itemRegex = ordered ? /^\d+[.)]\s+(.+)$/u : /^[-*+]\s+(.+)$/u;
      while (index < lines.length) {
        const candidate = (lines[index] ?? "").trim();
        const match = candidate.match(itemRegex);
        if (match?.[1]) {
          items.push(match[1]);
          index += 1;
        } else if (candidate && !candidate.startsWith("#") && !candidate.startsWith("```") && items.length > 0 && /^\s{2,}/u.test(lines[index] ?? "")) {
          items[items.length - 1] = `${items[items.length - 1]} ${candidate}`;
          index += 1;
        } else {
          break;
        }
      }
      blocks.push({ type: "list", ordered, items });
      continue;
    }

    // Paragraph
    const paragraphLines: string[] = [trimmed];
    index += 1;
    while (index < lines.length) {
      const next = (lines[index] ?? "").trim();
      if (
        !next ||
        next.startsWith("#") ||
        next.startsWith("```") ||
        next.startsWith(">") ||
        /^[-*+]\s+/u.test(next) ||
        /^\d+[.)]\s+/u.test(next) ||
        /^(?:---+|\*\*\*+|___+)$/u.test(next)
      ) {
        break;
      }
      paragraphLines.push(next);
      index += 1;
    }
    blocks.push({ type: "paragraph", text: paragraphLines.join(" ") });
  }

  return blocks;
}

const INLINE_TOKEN_RE = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*|\[[^\]]+\]\(https?:\/\/[^)\s]+\))/gu;

function renderInline(text: string, onOpenLink?: (url: string) => void): ReactNode[] {
  const parts: ReactNode[] = [];
  let lastIndex = 0;
  let key = 0;

  for (const match of text.matchAll(INLINE_TOKEN_RE)) {
    const start = match.index ?? 0;
    if (start > lastIndex) {
      parts.push(text.slice(lastIndex, start));
    }
    const token = match[0];
    if (token.startsWith("`") && token.endsWith("`")) {
      parts.push(
        <code
          key={key++}
          className="rounded bg-surface/90 px-1.5 py-0.5 font-mono text-ui-xs text-foreground ring-1 ring-border/70"
        >
          {token.slice(1, -1)}
        </code>,
      );
    } else if (token.startsWith("**") && token.endsWith("**")) {
      parts.push(
        <strong key={key++} className="font-semibold text-foreground">
          {token.slice(2, -2)}
        </strong>,
      );
    } else if (token.startsWith("*") && token.endsWith("*")) {
      parts.push(
        <em key={key++} className="italic">
          {token.slice(1, -1)}
        </em>,
      );
    } else {
      const linkMatch = token.match(/^\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)$/u);
      if (linkMatch?.[1] && linkMatch[2]) {
        const url = linkMatch[2];
        parts.push(
          <button
            key={key++}
            type="button"
            className="inline text-left font-medium text-brand underline decoration-brand/40 underline-offset-2 hover:decoration-brand"
            onClick={() => onOpenLink?.(url)}
          >
            {linkMatch[1]}
          </button>,
        );
      } else {
        parts.push(token);
      }
    }
    lastIndex = start + token.length;
  }

  if (lastIndex < text.length) {
    parts.push(text.slice(lastIndex));
  }
  return parts;
}

export function ModelCardMarkdown({
  markdown,
  truncated,
  onOpenLink,
}: {
  markdown: string;
  truncated?: boolean;
  onOpenLink?: (url: string) => void;
}) {
  const blocks = parseModelCardBlocks(markdown);

  if (blocks.length === 0) {
    return (
      <p className="text-ui-sm text-foreground-subtle">
        This repository includes an empty model card.
      </p>
    );
  }

  return (
    <div className="space-y-3 text-ui-sm leading-relaxed text-foreground/90" data-testid="model-card-markdown">
      {blocks.map((block, idx) => {
        switch (block.type) {
          case "heading": {
            const cls =
              block.level === 1
                ? "text-ui-lg font-semibold text-foreground pt-1 first:pt-0"
                : block.level === 2
                  ? "text-ui-base font-semibold text-foreground pt-2 first:pt-0"
                  : "text-ui-sm font-semibold text-foreground pt-1.5 first:pt-0";
            return (
              <h4 key={idx} className={cls}>
                {renderInline(block.text, onOpenLink)}
              </h4>
            );
          }
          case "paragraph":
            return (
              <p key={idx} className="text-ui-sm leading-relaxed text-foreground/85">
                {renderInline(block.text, onOpenLink)}
              </p>
            );
          case "list": {
            const ListTag = block.ordered ? "ol" : "ul";
            return (
              <ListTag
                key={idx}
                className={`space-y-1.5 pl-5 text-ui-sm text-foreground/85 ${
                  block.ordered ? "list-decimal" : "list-disc"
                }`}
              >
                {block.items.map((item, itemIdx) => (
                  <li key={itemIdx} className="leading-relaxed">
                    {renderInline(item, onOpenLink)}
                  </li>
                ))}
              </ListTag>
            );
          }
          case "quote":
            return (
              <blockquote
                key={idx}
                className="border-l-2 border-brand/50 pl-3 text-ui-sm italic text-foreground-subtle"
              >
                {block.lines.map((line, qIdx) => (
                  <p key={qIdx}>{renderInline(line, onOpenLink)}</p>
                ))}
              </blockquote>
            );
          case "code":
            return (
              <pre
                key={idx}
                className="overflow-x-auto rounded-lg border border-border/75 bg-surface/80 p-3 font-mono text-ui-xs leading-relaxed text-foreground"
              >
                <code>{block.code}</code>
              </pre>
            );
          case "table":
            return (
              <div key={idx} className="overflow-x-auto rounded-lg border border-border/75">
                <table className="w-full border-collapse text-left text-ui-xs">
                  <thead className="bg-surface/70 text-foreground">
                    <tr>
                      {block.headers.map((header, hIdx) => (
                        <th key={hIdx} className="border-b border-border/70 px-2.5 py-1.5 font-semibold">
                          {renderInline(header, onOpenLink)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {block.rows.map((row, rIdx) => (
                      <tr key={rIdx} className="border-b border-border/50 last:border-b-0">
                        {row.map((cell, cIdx) => (
                          <td key={cIdx} className="px-2.5 py-1.5 text-foreground/85">
                            {renderInline(cell, onOpenLink)}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
          case "hr":
            return <hr key={idx} className="border-border/60" />;
        }
      })}
      {truncated ? (
        <p className="text-ui-xs text-foreground-subtle">
          Model card truncated for preview. Open on Web to read the full README.
        </p>
      ) : null}
    </div>
  );
}
