// Rich paste into the composer (specs/composer-v508-draft-history-quote-paste.md, row 1684): pasted
// HTML becomes Markdown text that keeps its links. Pure apart from DOMParser; the HTML is never
// rendered, executed or fetched.
import { hasExcludedConversationSelectionEndpoint } from "./conversationSelectionGuard.js";
import { CODE_LIMIT, selectedCodeFences, selectedCodeSlice, selectionOwner } from "./selectionRangeContent.js";
import {
  CODE_BLOCK_HOST_SELECTOR,
  extractKatexFormula,
  extractShadowDomCodeBlock,
  fencedCodeBlock,
  hiddenCodeLine,
  isHiddenElement,
  visibleCodeText,
  readSelectionText,
  selectionCodeSignature,
} from "./selectionRichTextExtract.js";

export {
  CODE_BLOCK_HOST_SELECTOR,
  extractKatexFormula,
  extractShadowDomCodeBlock,
  readSelectionText,
  selectionCodeSignature,
};

export const HTML_PASTE_MAX_CHARS = 200_000;
const LINK_SCHEMES = new Set(["http:", "https:", "mailto:"]);
const DROPPED = new Set([
  "script", "style", "template", "noscript", "head", "title", "meta", "link", "iframe", "object", "svg",
]);
const BLOCKS = new Set([
  "p", "div", "section", "article", "header", "footer", "main", "aside", "blockquote", "pre",
  "h1", "h2", "h3", "h4", "h5", "h6", "table", "tr", "ul", "ol", "dl", "figure", "hr",
]);

function safeHref(href: string | null): string | null {
  if (!href) return null;
  try {
    const url = new URL(href);
    return LINK_SCHEMES.has(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

function escapeLabel(text: string): string {
  return text.replace(/([[\]\\])/gu, "\\$1");
}

function escapeDestination(href: string): string {
  return href.replace(/[()\s]/gu, (char) => encodeURIComponent(char));
}

/**
 * Markdown for pasted HTML, or null when the HTML has no keepable link (the editor's own plain-text
 * paste is then used unchanged) or is too large.
 */
export function htmlPasteToMarkdown(html: string): string | null {
  if (!html || html.length > HTML_PASTE_MAX_CHARS || typeof DOMParser === "undefined") return null;
  const document = new DOMParser().parseFromString(html, "text/html");
  let links = 0;
  const walk = (node: Node): string => {
    if (node.nodeType === 3) return (node.textContent ?? "").replace(/\s+/gu, " ");
    if (node.nodeType !== 1) return "";
    const element = node as Element;
    const tag = element.tagName.toLowerCase();
    if (DROPPED.has(tag) || isHiddenElement(element)) return "";
    if (tag === "br") return "\n";
    const inner = () => Array.from(element.childNodes, walk).join("");
    if (tag === "a") {
      const label = inner().trim();
      const href = safeHref(element.getAttribute("href"));
      if (!href) return label;
      links += 1;
      return `[${escapeLabel(label || href)}](${escapeDestination(href)})`;
    }
    if (tag === "li") return `\n- ${inner().trim()}`;
    if (tag === "td" || tag === "th") return `${inner().trim()} `;
    if (BLOCKS.has(tag)) return `\n${inner()}\n`;
    return inner();
  };
  const body = document.body ? walk(document.body) : "";
  if (links === 0) return null;
  return body
    .split("\n")
    .map((line) => line.replace(/[ \t]+/gu, " ").trim())
    .join("\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

const CONTROL_TAGS = new Set(["button", "input", "select", "textarea", "option"]);

function collapseExcessProseBlankLines(markdown: string): string {
  const lines = markdown.split("\n");
  const normalized: string[] = [];
  let inFence = false;
  let consecutiveBlank = 0;
  for (const rawLine of lines) {
    if (rawLine.startsWith("```")) {
      inFence = !inFence;
      consecutiveBlank = 0;
      normalized.push(rawLine);
      continue;
    }
    if (inFence) {
      normalized.push(rawLine);
      continue;
    }
    const trimmed = rawLine.trim();
    if (!trimmed) {
      consecutiveBlank += 1;
      if (consecutiveBlank <= 1) normalized.push("");
      continue;
    }
    consecutiveBlank = 0;
    normalized.push(trimmed);
  }
  return normalized.join("\n").trim();
}

/**
 * The Markdown of selected rendered transcript nodes (row 1680, "Markdown is kept"; row 3317,
 * KaTeX & Shadow-DOM extraction): bold, italic, strikethrough, inline code, code blocks (including
 * `@pierre/diffs` open Shadow DOM `diffs-container`), KaTeX formulas (`$...$` / `$$...$$`), safe
 * links, headings, list items, nested quotes and line breaks. Controls and hidden nodes are
 * dropped. Returns null when the selection holds no formatting (the caller quotes the plain
 * selected text) or the result exceeds `maxChars`.
 */
export function renderedSelectionToMarkdown(root: Node, maxChars: number): string | null {
  return serializeSelection(root, maxChars, new Map(), false);
}

/** A rich selection still has to fit the normal limit after recovering the live code and TeX. */
export function projectConversationSelection(range: Range, text: string, maxChars: number) {
  const projected = measureConversationSelection(range, text, maxChars);
  return projected === "limit" ? null : projected;
}

function excludedEndpoint(node: Node) {
  const leaf = node.nodeType === 1 ? node as Element : node.parentElement;
  const owner = selectionOwner(node);
  if (hasExcludedConversationSelectionEndpoint(leaf, owner)) return true;
  return Boolean((leaf && hiddenCodeLine(leaf)) || (owner && owner !== leaf && hiddenCodeLine(owner)));
}

export function measureConversationSelection(range: Range, text: string, maxChars: number) {
  // KaTeX duplicates its accessible text, and a shadow host can contribute no light-DOM text.
  // Limit the raw work too, before cloning an exceptionally large selection.
  if (range.collapsed || excludedEndpoint(range.startContainer) || excludedEndpoint(range.endContainer)) return null;
  if (text.length > HTML_PASTE_MAX_CHARS) return "limit" as const;
  const code = selectedCodeSlice(range, maxChars);
  if (code === CODE_LIMIT) return "limit" as const;
  if (code !== undefined) return code ? { text: code, quoteMarkdown: code } : null;
  const fragment = range.cloneContents();
  const blocks = selectedCodeFences(range, fragment);
  const quoteMarkdown = serializeSelection(fragment, maxChars, blocks, false);
  const hiddenText = Array.from(fragment.querySelectorAll("[hidden],[aria-hidden],[style],[data-column-number]"))
    .some((node) => Boolean(node.textContent) && (node.hasAttribute("data-column-number") || isHiddenElement(node)));
  if (blocks.size || hiddenText || fragment.querySelector(".katex")) {
    const recovered = serializeSelection(fragment, Infinity, blocks, true);
    if (recovered && recovered.length > maxChars) return "limit" as const;
    return recovered ? { text: recovered, quoteMarkdown } : null;
  }
  if (text.length > maxChars) return "limit" as const;
  return text ? { text, quoteMarkdown } : null;
}

function serializeSelection(root: Node, maxChars: number, blocks: ReadonlyMap<Element, string>, plain: boolean) {
  let formatted = 0;
  const walk = (node: Node, inPre: boolean): string => {
    if (node.nodeType === 3) {
      return inPre ? (node.textContent ?? "") : (node.textContent ?? "").replace(/\s+/gu, " ");
    }
    if (node.nodeType !== 1 && node.nodeType !== 11) return "";
    if (node.nodeType === 11) {
      return Array.from(node.childNodes, (child) => walk(child, inPre)).join("");
    }
    const element = node as Element;
    const tag = element.tagName.toLowerCase();
    // Transcript links render as buttons that carry their target.
    const linkHref =
      tag === "a" ? element.getAttribute("href") : element.getAttribute("data-markdown-href");
    if (DROPPED.has(tag) || (CONTROL_TAGS.has(tag) && linkHref === null) || isHiddenElement(element) || element.hasAttribute("data-column-number")) {
      return "";
    }
    if (tag === "br") return "\n";
    const fence = blocks.get(element);
    if (fence !== undefined) {
      if (!fence) return "";
      formatted += 1;
      return "\n" + fence + "\n";
    }
    if (tag === CODE_BLOCK_HOST_SELECTOR) {
      const extracted = extractShadowDomCodeBlock(element);
      if (extracted) {
        formatted += 1;
        return `\n${fencedCodeBlock(extracted.code, extracted.language)}\n`;
      }
    }
    const formula = extractKatexFormula(element);
    if (formula) {
      formatted += 1;
      return formula.display ? `\n\n$$${formula.tex}$$\n\n` : `$${formula.tex}$`;
    }
    const inner = (pre = inPre) =>
      Array.from(element.childNodes, (child) => walk(child, pre)).join("");
    const wrap = (mark: string) => {
      const text = inner();
      const trimmed = text.trim();
      if (!trimmed) return text;
      formatted += 1;
      const lead = text.slice(0, text.length - text.trimStart().length);
      const tail = text.slice(text.trimEnd().length);
      return `${lead}${mark}${trimmed}${mark}${tail}`;
    };
    if (tag === "pre") {
      const code = inner(true).replace(/\n+$/u, "");
      formatted += 1;
      const language =
        /language-([\w+-]+)/u.exec(element.querySelector("code")?.className ?? "")?.[1] ?? "";
      return `\n\`\`\`${language}\n${code}\n\`\`\`\n`;
    }
    if (inPre) return inner(true);
    if (plain) return BLOCKS.has(tag) ? "\n" + inner() + "\n" : inner();
    if (tag === "strong" || tag === "b") return wrap("**");
    if (tag === "em" || tag === "i") return wrap("*");
    if (tag === "del" || tag === "s") return wrap("~~");
    if (tag === "code") {
      const text = visibleCodeText(element);
      if (!text) return "";
      formatted += 1;
      const fence = text.includes("`") ? "``" : "`";
      return `${fence}${text}${fence}`;
    }
    if (linkHref !== null) {
      const label = inner().trim();
      const href = safeHref(linkHref);
      if (!href) return label;
      formatted += 1;
      return `[${escapeLabel(label || href)}](${escapeDestination(href)})`;
    }
    const heading = /^h([1-6])$/u.exec(tag);
    if (heading) {
      formatted += 1;
      return `\n${"#".repeat(Number(heading[1]))} ${inner().trim()}\n`;
    }
    if (tag === "li") {
      formatted += 1;
      const ordered = element.parentElement?.tagName.toLowerCase() === "ol";
      const index = ordered ? Array.from(element.parentElement!.children).indexOf(element) + 1 : 0;
      return `\n${ordered ? `${index}. ` : "- "}${inner().trim()}`;
    }
    if (tag === "blockquote") {
      formatted += 1;
      const body = inner()
        .trim()
        .split("\n")
        .map((line) => (line ? `> ${line}` : ">"))
        .join("\n");
      return `\n${body}\n`;
    }
    if (BLOCKS.has(tag)) return `\n${inner()}\n`;
    return inner();
  };
  const markdown = collapseExcessProseBlankLines(walk(root, false));
  if ((!plain && formatted === 0) || !markdown || markdown.length > maxChars) return null;
  return markdown;
}

/** The quote Markdown for a selection (row 1680): `> ` lines, then a link back to the source row. */
export function buildQuoteMarkdown(
  text: string,
  source: { sessionId: string; rowId: number },
): string {
  const quoted = text
    .replace(/\r\n?/gu, "\n")
    .trim()
    .split("\n")
    .map((line) => (line ? `> ${line}` : ">"))
    .join("\n");
  return `${quoted}\n\n[Quoted reply](task://${source.sessionId}#row-${source.rowId})\n\n`;
}
