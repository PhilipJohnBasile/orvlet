// Copy picker for an assistant reply (specs/conversation-actions.md, "Copy picker", row 1805):
// the whole reply, any single code block, any single block quote, and rich-text copies for apps
// that accept formatted paste. Pure string work; the clipboard write is in clipboardPayload.ts.
import { markdownToQuote } from "./assistantCopyFormats.js";

export type CopyPickerPartKind = "reply" | "code" | "quote";

export interface CopyPickerPart {
  id: string;
  kind: CopyPickerPartKind;
  /** Short label for the picker list ("Code block 2 (ts)"). */
  label: string;
  /** First line of the part, for recognising it. */
  preview: string;
  /** The part as Markdown (a code block keeps its fences; a quote keeps its `>` markers). */
  markdown: string;
  /** The part without Markdown syntax: code content, or quote text without `>`. */
  plain: string;
}

const FENCE_OPEN = /^( {0,3})(`{3,}|~{3,})\s*([^\s`]*)[^`]*$/u;

interface Block {
  kind: "code" | "quote" | "other";
  lines: string[];
  language?: string;
}

function splitBlocks(markdown: string): Block[] {
  const lines = markdown.replace(/\r\n?/gu, "\n").split("\n");
  const blocks: Block[] = [];
  let other: string[] = [];
  const flushOther = () => {
    if (other.length > 0) blocks.push({ kind: "other", lines: other });
    other = [];
  };
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const open = FENCE_OPEN.exec(line);
    if (open) {
      flushOther();
      const marker = open[2]!;
      const body: string[] = [];
      let closed = false;
      let cursor = index + 1;
      for (; cursor < lines.length; cursor += 1) {
        const candidate = lines[cursor]!;
        if (new RegExp(`^ {0,3}${marker[0] === "`" ? "`" : "~"}{${marker.length},}\\s*$`, "u").test(candidate)) {
          closed = true;
          break;
        }
        body.push(candidate);
      }
      blocks.push({ kind: "code", lines: body, language: open[3] ?? "" });
      index = closed ? cursor : lines.length;
      continue;
    }
    if (/^ {0,3}>/u.test(line)) {
      flushOther();
      const quote: string[] = [line];
      while (index + 1 < lines.length && /^ {0,3}>/u.test(lines[index + 1]!)) {
        index += 1;
        quote.push(lines[index]!);
      }
      blocks.push({ kind: "quote", lines: quote });
      continue;
    }
    other.push(line);
  }
  flushOther();
  return blocks;
}

function firstLine(text: string): string {
  const line = text.split("\n").find((candidate) => candidate.trim().length > 0) ?? "";
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
}

/** The picker's entries: the full reply first, then each code block and block quote in order. */
export function buildCopyPickerParts(markdown: string): CopyPickerPart[] {
  const text = markdown.replace(/\r\n?/gu, "\n");
  const parts: CopyPickerPart[] = [];
  if (text.trim().length === 0) return parts;
  parts.push({ id: "reply", kind: "reply", label: "Full reply", preview: firstLine(text), markdown: text, plain: text });
  let codeCount = 0;
  let quoteCount = 0;
  for (const block of splitBlocks(text)) {
    if (block.kind === "code") {
      const code = block.lines.join("\n");
      if (code.trim().length === 0) continue;
      codeCount += 1;
      const language = block.language ? ` (${block.language})` : "";
      parts.push({
        id: `code-${codeCount}`,
        kind: "code",
        label: `Code block ${codeCount}${language}`,
        preview: firstLine(code),
        markdown: `\`\`\`${block.language ?? ""}\n${code}\n\`\`\``,
        plain: code,
      });
    } else if (block.kind === "quote") {
      const plain = block.lines.map((line) => line.replace(/^ {0,3}> ?/u, "")).join("\n");
      if (plain.trim().length === 0) continue;
      quoteCount += 1;
      parts.push({
        id: `quote-${quoteCount}`,
        kind: "quote",
        label: `Quote ${quoteCount}`,
        preview: firstLine(plain),
        markdown: block.lines.join("\n"),
        plain,
      });
    }
  }
  return parts;
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;")
    .replace(/'/gu, "&#39;");
}

function safeHref(url: string): string | null {
  return /^(https?:\/\/|mailto:)/iu.test(url.trim()) ? url.trim() : null;
}

/** Inline Markdown to HTML. Everything is escaped first; only the tags built here are emitted. */
export function inlineMarkdownToHtml(text: string): string {
  const codeSpans: string[] = [];
  let work = text.replace(/`([^`]+)`/gu, (_match, code: string) => {
    codeSpans.push(`<code>${escapeHtml(code)}</code>`);
    return `\u0000${codeSpans.length - 1}\u0000`;
  });
  work = escapeHtml(work);
  work = work
    .replace(/!\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/gu, (_match, label: string, url: string) => {
      const href = safeHref(url.replace(/&amp;/gu, "&"));
      return href ? `<a href="${escapeHtml(href)}">${label}</a>` : label;
    })
    .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/gu, "<strong>$2</strong>")
    .replace(/(^|[^\w*])\*(?=\S)([^*\n]*?\S)\*(?!\w)/gu, "$1<em>$2</em>")
    .replace(/(^|[^\w_])_(?=\S)([^_\n]*?\S)_(?!\w)/gu, "$1<em>$2</em>")
    .replace(/~~(?=\S)([\s\S]*?\S)~~/gu, "<del>$1</del>");
  // eslint-disable-next-line no-control-regex
  return work.replace(/\u0000(\d+)\u0000/gu, (_match, index: string) => codeSpans[Number(index)] ?? "");
}

function listItemsToHtml(lines: string[], ordered: boolean): string {
  const tag = ordered ? "ol" : "ul";
  const items = lines.map((line) => `<li>${inlineMarkdownToHtml(line.replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/u, ""))}</li>`);
  return `<${tag}>${items.join("")}</${tag}>`;
}

/** Block Markdown to a small, safe HTML fragment for the clipboard's text/html flavor. */
export function markdownToHtml(markdown: string): string {
  const out: string[] = [];
  for (const block of splitBlocks(markdown)) {
    if (block.kind === "code") {
      const language = block.language && /^[\w+#.-]{1,32}$/u.test(block.language) ? ` class="language-${block.language}"` : "";
      out.push(`<pre><code${language}>${escapeHtml(block.lines.join("\n"))}</code></pre>`);
      continue;
    }
    if (block.kind === "quote") {
      const inner = block.lines.map((line) => line.replace(/^ {0,3}> ?/u, "")).join("\n");
      out.push(`<blockquote>${markdownToHtml(inner)}</blockquote>`);
      continue;
    }
    let paragraph: string[] = [];
    const flushParagraph = () => {
      if (paragraph.length > 0) out.push(`<p>${paragraph.map(inlineMarkdownToHtml).join("<br>")}</p>`);
      paragraph = [];
    };
    const lines = block.lines;
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index]!;
      if (line.trim().length === 0) {
        flushParagraph();
        continue;
      }
      const heading = /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/u.exec(line);
      if (heading) {
        flushParagraph();
        out.push(`<h${heading[1]!.length}>${inlineMarkdownToHtml(heading[2]!)}</h${heading[1]!.length}>`);
        continue;
      }
      if (/^ {0,3}([-*_])(\s*\1){2,}\s*$/u.test(line)) {
        flushParagraph();
        out.push("<hr>");
        continue;
      }
      if (/^\s*\|.*\|\s*$/u.test(line)) {
        flushParagraph();
        const rows: string[] = [line];
        while (index + 1 < lines.length && /^\s*\|.*\|\s*$/u.test(lines[index + 1]!)) rows.push(lines[++index]!);
        out.push(tableToHtml(rows));
        continue;
      }
      const bullet = /^\s*[-*+]\s+/u.test(line);
      const numbered = /^\s*\d+[.)]\s+/u.test(line);
      if (bullet || numbered) {
        flushParagraph();
        const items: string[] = [line];
        const same = bullet ? /^\s*[-*+]\s+/u : /^\s*\d+[.)]\s+/u;
        while (index + 1 < lines.length && same.test(lines[index + 1]!)) items.push(lines[++index]!);
        out.push(listItemsToHtml(items, numbered));
        continue;
      }
      paragraph.push(line);
    }
    flushParagraph();
  }
  return out.join("");
}

function tableToHtml(rows: string[]): string {
  const cells = (row: string) => row.trim().replace(/^\||\|$/gu, "").split("|").map((cell) => cell.trim());
  const isSeparator = (row: string) => /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/u.test(row);
  const header = cells(rows[0]!);
  const body = rows.slice(1).filter((row) => !isSeparator(row)).map(cells);
  const head = `<thead><tr>${header.map((cell) => `<th>${inlineMarkdownToHtml(cell)}</th>`).join("")}</tr></thead>`;
  const bodyHtml = body.map((cellsInRow) => `<tr>${cellsInRow.map((cell) => `<td>${inlineMarkdownToHtml(cell)}</td>`).join("")}</tr>`).join("");
  return `<table>${head}<tbody>${bodyHtml}</tbody></table>`;
}

export type CopyPickerMode = "markdown" | "rich" | "plain" | "quote";

export interface CopyPayload {
  /** text/plain flavor. */
  text: string;
  /** text/html flavor; absent for a plain-only copy. */
  html?: string;
}

/**
 * What goes on the clipboard for one part. `rich` carries formatted HTML for apps that accept it
 * with the Markdown source as the plain flavor, so a plain-text target still gets Markdown.
 */
export function copyPayloadForPart(part: CopyPickerPart, mode: CopyPickerMode): CopyPayload {
  if (mode === "rich") return { text: part.markdown, html: markdownToHtml(part.markdown) };
  if (mode === "plain") return { text: part.plain };
  if (mode === "quote") return { text: markdownToQuote(part.markdown) };
  return { text: part.markdown };
}

/** The last finished assistant message of a conversation's rows, or null. */
export function lastAssistantText(rows: ReadonlyArray<{ kind: string; text?: unknown; state?: unknown }>): string | null {
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index]!;
    if (row.kind === "assistantText" && typeof row.text === "string" && row.text.trim().length > 0) return row.text;
  }
  return null;
}
