// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Block-aware Markdown chunking for virtualized large Markdown previews (specs/file-preview.md, row 3299).
// Preserves YAML frontmatter, fenced code blocks, CommonMark HTML blocks, display math,
// <details>/<table> wrappers, and shared link reference definitions across chunks.

/** Markdown documents longer than this switch to virtualized chunked rendering. */
export const LARGE_MARKDOWN_CHUNK_THRESHOLD_CHARS = 32 * 1024;

/** Target size per chunk (~one viewport of rendered Markdown). */
export const DEFAULT_MARKDOWN_CHUNK_TARGET_CHARS = 4 * 1024;

/** A single indivisible block above this (huge fence or HTML block) falls back to plain source. */
export const LARGE_MARKDOWN_CHUNK_MAX_CHARS = 128 * 1024;

// A backtick fence's info string cannot contain a backtick, so "```a``` is inline" is a code span.
const FENCE_OPEN = /^ {0,3}(`{3,}(?![^`\n]*`)|~{3,})/u;
const ATX_HEADING = /^#{1,6}(?:[ \t]|\r?$)/u;
// Thematic break or "---" setext underline; no paragraph stays open after either.
const THEMATIC_BREAK = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})\r?$/u;
// A column-0 paragraph, quote, or table after a blank line closes any open list, quote, or table.
const BLOCK_START = /^[\p{L}\p{N}`[!|>]/u;
const ORDERED_ITEM = /^\d{1,9}[.)](?:[ \t]|\r?$)/u;

// CommonMark HTML blocks of types 1-5 and display math run past blank lines until their closer.
const SPANNING_BLOCKS: ReadonlyArray<readonly [open: RegExp, close: RegExp]> = [
  [/^ {0,3}<(?:script|pre|style|textarea)(?=[\s>]|$)/iu, /<\/(?:script|pre|style|textarea)>/iu],
  [/^ {0,3}<!--/u, /-->/u],
  [/^ {0,3}<\?/u, /\?>/u],
  [/^ {0,3}<!\[CDATA\[/u, /\]\]>/u],
  [/^ {0,3}<![A-Za-z]/u, />/u],
  [/^ {0,3}\$\$/u, /\$\$/u],
];

const HTML_BLOCK_START = /^ {0,3}<\/?[A-Za-z][A-Za-z0-9-]*(?=[\s/>]|$)/u;
const closesAtBlankLine = (next: string): boolean => next.trim() === "";

// <details> and <table> can wrap Markdown across blank lines; defer cuts until closed (bounded).
const WRAPPER_TAG = /<(\/?)(?:details|table)(?=[\s/>]|$)/giu;
const WRAPPED_MAX_CHARS = 32 * 1024;

const FRONTMATTER_OPEN = /^\uFEFF?---[ \t]*\r?$/u;
const FRONTMATTER_CLOSE = /^(?:---|\.\.\.)[ \t]*\r?$/u;
const FRONTMATTER_MAX_LINES = 1000;

// One-line link reference definition (footnotes `[^...]` are excluded so pieces do not duplicate them).
const LINK_DEFINITION =
  /^ {0,3}\[(?!\^)((?:[^\]\\]|\\.)+)\]:[ \t]*(?:<([^<>\n]*)>|([^\s<]\S*))(?:[ \t]+(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|\(((?:[^()\\]|\\.)*)\)))?[ \t]*\r?$/u;
const SHARED_DEFINITIONS_MAX_CHARS = 16 * 1024;

type LinkTarget = { readonly url: string; readonly title: string | null };
export type MarkdownLinkDefinitions = ReadonlyMap<string, LinkTarget>;

export function markdownReferenceLabel(label: string): string {
  return label.trim().replace(/\s+/gu, " ").toLowerCase();
}

export function parseMarkdownLinkDefinition(line: string) {
  if (!line.includes("]:")) return;
  const match = LINK_DEFINITION.exec(line);
  if (!match) return;
  const label = markdownReferenceLabel(match[1]!);
  if (!label) return;
  return { label, url: match[2] ?? match[3]!, title: match[4] ?? match[5] ?? match[6] ?? null };
}

function withoutHtmlComments(line: string): string {
  let kept = "";
  let at = 0;
  for (let open = line.indexOf("<!--"); open !== -1; open = line.indexOf("<!--", at)) {
    const close = line.indexOf("-->", open + 4);
    if (close === -1) break;
    kept += line.slice(at, open);
    at = close + 3;
  }
  return kept + line.slice(at);
}

function openedWrappers(line: string): number {
  let opened = 0;
  for (const [, closing] of withoutHtmlComments(line).matchAll(WRAPPER_TAG)) {
    opened += closing ? -1 : 1;
  }
  return opened;
}

function blockCloser(line: string): ((next: string) => boolean) | null {
  const fence = FENCE_OPEN.exec(line)?.[1];
  if (fence) {
    return (next) => {
      const closer = FENCE_OPEN.exec(next)?.[1];
      return (
        closer !== undefined &&
        closer[0] === fence[0] &&
        closer.length >= fence.length &&
        !next.trim().slice(closer.length)
      );
    };
  }
  for (const [open, close] of SPANNING_BLOCKS) {
    const opener = open.exec(line)?.[0];
    if (opener === undefined) continue;
    return close.test(line.slice(opener.length)) ? null : (next) => close.test(next);
  }
  return HTML_BLOCK_START.test(line) ? closesAtBlankLine : null;
}

export interface MarkdownChunk {
  readonly text: string;
  readonly lines: number;
  /** Exact UTF-16 character offset of this chunk in the input document. */
  readonly startOffset: number;
}

export interface SplitMarkdown {
  readonly chunks: readonly MarkdownChunk[];
  readonly definitions: string;
  readonly linkDefinitions: MarkdownLinkDefinitions;
}

/**
 * Splits Markdown into chunks of roughly `targetChars`, cutting only at column-0 headings or
 * top-level blocks after blank lines while keeping frontmatter, fences, spanning HTML/math,
 * and `<details>`/`<table>` wrappers intact. Link definitions are collected so every chunk can
 * resolve references without shifting its own internal offsets.
 */
export function splitMarkdown(
  text: string,
  targetChars = DEFAULT_MARKDOWN_CHUNK_TARGET_CHARS,
): SplitMarkdown {
  const chunks: MarkdownChunk[] = [];
  const definitions: string[] = [];
  const linkDefinitions = new Map<string, LinkTarget>();
  let lines: string[] = [];
  let first = true;
  let chars = 0;
  let chunkStartOffset = 0;
  let closes: ((line: string) => boolean) | null = null;
  let afterBlankLine = false;
  let afterDefinition = false;
  let afterHeading = false;
  let definitionChars = 0;
  let openWrappers = 0;
  let heldCut = 0;

  const flush = () => {
    const chunkText = lines.join("\n");
    chunks.push({ text: chunkText, lines: lines.length, startOffset: chunkStartOffset });
    chunkStartOffset += chunkText.length + 1;
    lines = [];
    chars = 0;
    heldCut = 0;
  };

  for (const line of text.split("\n")) {
    if (closes !== null) {
      if (closes(line)) closes = null;
    } else if (first && FRONTMATTER_OPEN.test(line)) {
      let seen = 0;
      closes = (next) => FRONTMATTER_CLOSE.test(next) || ++seen >= FRONTMATTER_MAX_LINES;
    } else {
      if (chars >= WRAPPED_MAX_CHARS) openWrappers = 0;
      const cutPoint =
        chars >= targetChars &&
        (ATX_HEADING.test(line) ||
          (afterBlankLine && BLOCK_START.test(line) && !ORDERED_ITEM.test(line)));
      if (cutPoint && openWrappers === 0) flush();
      else if (cutPoint) heldCut = lines.length;
      closes = blockCloser(line);
      const definition: ReturnType<typeof parseMarkdownLinkDefinition> = first || afterBlankLine || afterDefinition || afterHeading
        ? parseMarkdownLinkDefinition(line)
        : undefined;
      afterDefinition = Boolean(definition);
      if (definition && definitionChars + line.length < SHARED_DEFINITIONS_MAX_CHARS) {
        definitions.push(line.trim());
        definitionChars += line.length + 1;
        const { label, url, title } = definition;
        if (!linkDefinitions.has(label)) linkDefinitions.set(label, { url, title });
      }
    }
    if (closes === closesAtBlankLine) {
      openWrappers = Math.max(0, openWrappers + openedWrappers(line));
    }
    first = false;
    lines.push(line);
    chars += line.length + 1;
    if (heldCut > 0 && chars - 1 > LARGE_MARKDOWN_CHUNK_MAX_CHARS) {
      const rest = lines.splice(heldCut);
      flush();
      lines = rest;
      chars = rest.reduce((sum, kept) => sum + kept.length + 1, 0);
      openWrappers = 0;
    }
    afterBlankLine = line.trim() === "";
    afterHeading = closes === null && (ATX_HEADING.test(line) || THEMATIC_BREAK.test(line));
  }

  flush();
  return { chunks, definitions: definitions.join("\n"), linkDefinitions };
}

/** Appends shared link definitions after a chunk, leaving the chunk's own offsets unchanged. */
export function withMarkdownDefinitions(text: string, definitions: string): string {
  return definitions ? `${text}\n\n${definitions}` : text;
}
