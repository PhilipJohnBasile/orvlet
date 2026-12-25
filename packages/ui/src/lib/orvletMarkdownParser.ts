// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Pure MDAST/HAST GFM + MathML parser for Orvlet's zero-dependency streaming Markdown renderer.
import { renderTexToMathML } from "./orvletMathML.js";
import {
  markdownReferenceLabel,
  parseMarkdownLinkDefinition,
  splitMarkdown,
  type MarkdownLinkDefinitions,
} from "@orvlet/shared/markdown-chunks";

export interface OrvletMdNode {
  type: string;
  value?: string;
  url?: string;
  title?: string | null;
  alt?: string;
  lang?: string | null;
  depth?: number;
  ordered?: boolean;
  start?: number;
  checked?: boolean | null;
  children?: OrvletMdNode[];
  position?: { start?: { offset?: number }; end?: { offset?: number } };
}

export interface OrvletHastNode {
  type: "root" | "element" | "text" | "raw";
  tagName?: string;
  properties?: Record<string, unknown>;
  value?: string;
  children?: OrvletHastNode[];
  position?: { start?: { offset?: number }; end?: { offset?: number } };
}

interface SourceLine {
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

function scanSourceLines(source: string): SourceLine[] {
  const result: SourceLine[] = [];
  let start = 0;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === "\n") {
      const hasCr = i > start && source[i - 1] === "\r";
      result.push({ text: source.slice(start, hasCr ? i - 1 : i), start, end: hasCr ? i - 1 : i });
      start = i + 1;
    }
  }
  result.push({ text: source.slice(start), start, end: source.length });
  return result;
}

export function balanceStreamingMarkdown(source: string): string {
  const fenceMatches = source.match(/^```/gmu);
  return fenceMatches && fenceMatches.length % 2 === 1 ? `${source}\n\`\`\`` : source;
}

const httpAutolink = /^<(https?:\/\/[^\s<>\p{Cc}]+)>/iu;

// Formatting punctuation in the URL is data, including in CJK-normalized autolinks.
function closingDelimiter(text: string, marker: string, start: number): number {
  let end = text.indexOf(marker, start);
  if (end === -1) return -1;
  // Skip complete links, including the Markdown label and destination generated for www.
  // The final marker of a bare URL belongs to the surrounding emphasis.
  const links = /<https?:\/\/[^\s<>\p{Cc}]+>|\[[^\]\\\n]*\]\([^\s)]+\)|https?:\/\/[^\s<>()]+/giu;
  links.lastIndex = start;
  for (let match = links.exec(text); match && match.index < end; match = links.exec(text)) {
    const next = links.lastIndex;
    if (end >= next) continue;
    const token = match[0];
    if (token[0] !== "<" && token[0] !== "[") {
      const bare = token.replace(/[.,;:!?]+$/u, "");
      if (bare.endsWith(marker)) return match.index + bare.length - marker.length;
    }
    end = text.indexOf(marker, next);
    if (end === -1) break;
  }
  return end;
}

const reference = /^(!?)\[((?:[^[\]\\\n]|\\.)+)\](?:\[((?:[^[\]\\\n]|\\.)*)\])?/u;

function parseInline(text: string, enableMath: boolean, baseOffset: number, definitions?: MarkdownLinkDefinitions): OrvletMdNode[] {
  const nodes: OrvletMdNode[] = [];
  let i = 0;
  let buf = "";
  const flush = () => { if (buf) { nodes.push({ type: "text", value: buf }); buf = ""; } };

  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\\" && i + 1 < text.length && /[!-/:-@[-`{-~]/u.test(text[i + 1]!)) { buf += text[i + 1]!; i += 2; continue; }
    if (ch === "`") {
      let ticks = 1;
      while (text[i + ticks] === "`") ticks += 1;
      const delim = "`".repeat(ticks);
      const end = text.indexOf(delim, i + ticks);
      if (end !== -1) { flush(); nodes.push({ type: "inlineCode", value: text.slice(i + ticks, end) }); i = end + ticks; continue; }
    }
    if (enableMath && ch === "$") {
      const isDisplay = text[i + 1] === "$";
      const delim = isDisplay ? "$$" : "$";
      const start = i + delim.length;
      const end = text.indexOf(delim, start);
      if (end > start && (isDisplay || (!/\s/u.test(text[start]!) && !/\s/u.test(text[end - 1]!)))) {
        flush();
        nodes.push({ type: isDisplay ? "math" : "inlineMath", value: text.slice(start, end) });
        i = end + delim.length;
        continue;
      }
    }
    if (definitions?.size && (ch === "[" || (ch === "!" && text[i + 1] === "["))) {
      const match = reference.exec(text.slice(i));
      if (match) {
        const end = i + match[0].length;
        const label = match[2]!;
        const target = definitions.get(markdownReferenceLabel(match[3] || label));
        // Inline destinations take priority. An incomplete explicit reference isn't a shortcut.
        if (target && text[end] !== "(" && (match[3] !== undefined || text[end] !== "[")) {
          flush();
          const position = { start: { offset: baseOffset + i }, end: { offset: baseOffset + end } };
          nodes.push(match[1]
            ? { type: "image", alt: label, ...target, position }
            : { type: "link", ...target, children: parseInline(label, enableMath, baseOffset + i + 1), position });
          i = end;
          continue;
        }
      }
    }
    if (ch === "!" && text[i + 1] === "[") {
      const m = /^!\[([^\]]*)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)/u.exec(text.slice(i));
      if (m) {
        flush();
        nodes.push({ type: "image", alt: m[1]!, url: m[2]!, title: m[3] ?? null, position: { start: { offset: baseOffset + i }, end: { offset: baseOffset + i + m[0].length } } });
        i += m[0].length;
        continue;
      }
    }
    if (ch === "[") {
      const m = /^\[((?:[^\]\\]|\\.|\[[^\]]*\])*)\]\(([^)]+)\)/u.exec(text.slice(i));
      if (m) {
        flush();
        const rawDest = m[2]!.trim();
        const titleMatch = /^(.*?)\s+"([^"]*)"$/u.exec(rawDest);
        const url = (titleMatch ? titleMatch[1]! : rawDest).replace(/^<(.*)>$/u, "$1");
        nodes.push({ type: "link", url, title: titleMatch ? titleMatch[2]! : null, children: parseInline(m[1]!, enableMath, baseOffset + i + 1), position: { start: { offset: baseOffset + i }, end: { offset: baseOffset + i + m[0].length } } });
        i += m[0].length;
        continue;
      }
    }
    if (text.startsWith("**", i) || text.startsWith("__", i)) {
      const d = text.slice(i, i + 2);
      const end = closingDelimiter(text, d, i + 2);
      if (end > i + 2) { flush(); nodes.push({ type: "strong", children: parseInline(text.slice(i + 2, end), enableMath, baseOffset + i + 2, definitions) }); i = end + 2; continue; }
    }
    if (text.startsWith("~~", i)) {
      const end = closingDelimiter(text, "~~", i + 2);
      if (end > i + 2) { flush(); nodes.push({ type: "delete", children: parseInline(text.slice(i + 2, end), enableMath, baseOffset + i + 2, definitions) }); i = end + 2; continue; }
    }
    if ((ch === "*" || ch === "_") && text[i + 1] !== ch && text[i + 1] !== " ") {
      const end = closingDelimiter(text, ch, i + 1);
      if (end > i + 1 && text[end - 1] !== " ") { flush(); nodes.push({ type: "emphasis", children: parseInline(text.slice(i + 1, end), enableMath, baseOffset + i + 1, definitions) }); i = end + 1; continue; }
    }
    if (ch === "<") {
      const autolink = httpAutolink.exec(text.slice(i));
      if (autolink) {
        flush();
        const url = autolink[1]!;
        const end = i + autolink[0].length;
        nodes.push({ type: "link", url, children: [{ type: "text", value: url }],
          position: { start: { offset: baseOffset + i }, end: { offset: baseOffset + end } } });
        i = end;
        continue;
      }
    }
    if (ch === "h" && (text.startsWith("https://", i) || text.startsWith("http://", i))) {
      const m = /^https?:\/\/[^\s<>()]+/u.exec(text.slice(i));
      if (m) { const cleaned = m[0].replace(/[.,;:!?]+$/u, ""); flush(); nodes.push({ type: "link", url: cleaned, children: [{ type: "text", value: cleaned }] }); i += cleaned.length; continue; }
    }
    if (ch === "\n") { flush(); nodes.push({ type: "break" }); i += 1; continue; }
    buf += ch;
    i += 1;
  }
  flush();
  return nodes;
}

function splitTableRow(row: string): string[] {
  return row.trim().replace(/^\|/u, "").replace(/\|$/u, "").split("|").map((c) => c.trim());
}

function isTableStart(lines: readonly string[], index: number): boolean {
  if (index + 1 >= lines.length) return false;
  const headerLine = lines[index]!;
  const delimLine = lines[index + 1]!;
  if (/^(?: {4}|\t)/u.test(headerLine) || /^(?: {4}|\t)/u.test(delimLine)) return false;
  if (!headerLine.includes("|") || !delimLine.includes("|")) return false;
  const headerCells = splitTableRow(headerLine);
  const delimCells = splitTableRow(delimLine);
  return (
    headerCells.length > 0 &&
    headerCells.length === delimCells.length &&
    delimCells.every((cell) => /^:?-+:?$/u.test(cell))
  );
}

export function parseMarkdownBlocks(source: string, enableMath: boolean, sharedDefinitions?: MarkdownLinkDefinitions): OrvletMdNode {
  // One document index supports forward references, including those in unmounted chunks.
  // Ordinary chat deltas without definition syntax avoid a second block scan.
  const definitions = sharedDefinitions ?? (source.includes("]:") ? splitMarkdown(source).linkDefinitions : undefined);
  const inline = (text: string, base: number) => parseInline(text, enableMath, base, definitions);
  const rawLines = scanSourceLines(source);
  const lines = rawLines.map((entry) => entry.text);
  const children: OrvletMdNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) { i += 1; continue; }
    const definition = definitions?.size ? parseMarkdownLinkDefinition(line) : undefined;
    if (definition && definitions?.has(definition.label)) { i += 1; continue; }
    const fence = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/u.exec(line);
    if (fence) {
      const marker = fence[1]!;
      const lang = fence[2]!.trim().split(/\s+/u)[0] || null;
      const body: string[] = [];
      i += 1;
      while (i < lines.length && !new RegExp(`^ {0,3}${marker[0]}{${marker.length},}\\s*$`, "u").test(lines[i]!)) { body.push(lines[i]!); i += 1; }
      if (i < lines.length) i += 1;
      children.push({ type: "code", lang, value: body.join("\n") });
      continue;
    }
    if (enableMath && /^ {0,3}\$\$\s*$/u.test(line)) {
      const body: string[] = [];
      i += 1;
      while (i < lines.length && !/^ {0,3}\$\$\s*$/u.test(lines[i]!)) { body.push(lines[i]!); i += 1; }
      if (i < lines.length) i += 1;
      children.push({ type: "math", value: body.join("\n") });
      continue;
    }
    if (/^ {0,3}(?:[-*_]\s*){3,}$/u.test(line)) { children.push({ type: "thematicBreak" }); i += 1; continue; }
    const heading = /^ {0,3}(#{1,6})\s+(.+?)\s*#*$/u.exec(line);
    if (heading) { children.push({ type: "heading", depth: heading[1]!.length, children: inline(heading[2]!, rawLines[i]!.start) }); i += 1; continue; }
    if (/^ {0,3}>/u.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^ {0,3}>/u.test(lines[i]!)) { quoteLines.push(lines[i]!.replace(/^ {0,3}>\s?/u, "")); i += 1; }
      children.push({ type: "blockquote", children: parseMarkdownBlocks(quoteLines.join("\n"), enableMath, definitions).children ?? [] });
      continue;
    }
    if (isTableStart(lines, i)) {
      const rows: OrvletMdNode[] = [{ type: "tableRow", children: splitTableRow(line).map((c) => ({ type: "tableCell", children: inline(c, 0) })) }];
      i += 2;
      while (i < lines.length && lines[i]!.includes("|") && lines[i]!.trim().length > 0) {
        rows.push({ type: "tableRow", children: splitTableRow(lines[i]!).map((c) => ({ type: "tableCell", children: inline(c, 0) })) });
        i += 1;
      }
      children.push({ type: "table", children: rows });
      continue;
    }
    const listMatch = /^ {0,3}(?:([-*+])|(\d+)\.)\s+(.*)$/u.exec(line);
    if (listMatch) {
      const ordered = Boolean(listMatch[2]);
      const start = ordered ? Number(listMatch[2]) : 1;
      const items: OrvletMdNode[] = [];
      while (i < lines.length) {
        const m = ordered ? /^ {0,3}\d+\.\s+(.*)$/u.exec(lines[i]!) : /^ {0,3}[-*+]\s+(.*)$/u.exec(lines[i]!);
        if (!m) break;
        const lineMeta = rawLines[i]!;
        const task = /^\[([ xX])\]\s+(.*)$/u.exec(m[1]!);
        items.push({
          type: "listItem",
          checked: task ? task[1]!.toLowerCase() === "x" : null,
          position: { start: { offset: lineMeta.start }, end: { offset: lineMeta.end } },
          children: [{ type: "paragraph", children: inline(task ? task[2]! : m[1]!, lineMeta.start) }],
        });
        i += 1;
      }
      children.push({ type: "list", ordered, start, children: items });
      continue;
    }
    const paraStart = rawLines[i]!.start;
    // No block matched this line. Always consume it, even when it starts like a block
    // (for example "$$x$$" or an unfinished heading). Only test later lines for boundaries.
    const paraLines = [line];
    i += 1;
    while (
      i < lines.length &&
      lines[i]!.trim().length > 0 &&
      !/^ {0,3}(?:`{3,}|~{3,}|#{1,6}\s|>|[-*+]\s|\d+\.\s|\$\$)/u.test(lines[i]!) &&
      !isTableStart(lines, i)
    ) {
      paraLines.push(lines[i]!);
      i += 1;
    }
    children.push({ type: "paragraph", children: inline(paraLines.join("\n"), paraStart) });
  }
  return { type: "root", children };
}

export function mdastToHast(node: OrvletMdNode): OrvletHastNode {
  const kids = () => (node.children ?? []).map(mdastToHast);
  switch (node.type) {
    case "root": return { type: "root", children: kids() };
    case "text": return { type: "text", value: node.value ?? "" };
    case "break": return { type: "element", tagName: "br", properties: {}, children: [] };
    case "thematicBreak": return { type: "element", tagName: "hr", properties: {}, children: [] };
    case "paragraph": return { type: "element", tagName: "p", properties: {}, children: kids() };
    case "heading": return { type: "element", tagName: `h${node.depth ?? 1}`, properties: {}, children: kids() };
    case "blockquote": return { type: "element", tagName: "blockquote", properties: {}, children: kids() };
    case "strong": return { type: "element", tagName: "strong", properties: {}, children: kids() };
    case "emphasis": return { type: "element", tagName: "em", properties: {}, children: kids() };
    case "delete": return { type: "element", tagName: "del", properties: {}, children: kids() };
    case "inlineCode": return { type: "element", tagName: "code", properties: {}, children: [{ type: "text", value: node.value ?? "" }] };
    case "code": return {
      type: "element",
      tagName: "pre",
      properties: {},
      children: [{
        type: "element",
        tagName: "code",
        properties: { ...(node.lang ? { className: [`language-${node.lang}`] } : {}), "data-block": "true" },
        children: [{ type: "text", value: node.value ?? "" }],
      }],
    };
    case "link": return { type: "element", tagName: "a", properties: { href: node.url ?? "", ...(node.title ? { title: node.title } : {}) }, children: kids() };
    case "image": return { type: "element", tagName: "img", properties: { src: node.url ?? "", alt: node.alt ?? "", ...(node.title ? { title: node.title } : {}) }, children: [] };
    case "list": return { type: "element", tagName: node.ordered ? "ol" : "ul", properties: node.ordered && node.start && node.start !== 1 ? { start: node.start } : {}, children: kids() };
    case "listItem": {
      const itemKids = kids();
      const isTask = node.checked !== null && node.checked !== undefined;
      if (isTask) {
        const input: OrvletHastNode = { type: "element", tagName: "input", properties: { type: "checkbox", checked: node.checked, disabled: true }, children: [] };
        const first = itemKids[0];
        if (first?.tagName === "p" && first.children) first.children.unshift(input, { type: "text", value: " " });
        else itemKids.unshift(input);
      }
      return {
        type: "element",
        tagName: "li",
        properties: isTask ? { className: ["task-list-item"] } : {},
        ...(node.position ? { position: node.position } : {}),
        children: itemKids,
      };
    }
    case "table": {
      const [headRow, ...bodyRows] = node.children ?? [];
      return {
        type: "element",
        tagName: "table",
        properties: {},
        children: [
          ...(headRow ? [{ type: "element" as const, tagName: "thead", properties: {}, children: [{ type: "element" as const, tagName: "tr", properties: {}, children: (headRow.children ?? []).map((c) => ({ type: "element" as const, tagName: "th", properties: {}, children: (c.children ?? []).map(mdastToHast) })) }] }] : []),
          { type: "element", tagName: "tbody", properties: {}, children: bodyRows.map((r) => ({ type: "element", tagName: "tr", properties: {}, children: (r.children ?? []).map((c) => ({ type: "element", tagName: "td", properties: {}, children: (c.children ?? []).map(mdastToHast) })) })) },
        ],
      };
    }
    case "math":
    case "inlineMath":
      return { type: "element", tagName: "span", properties: { "data-orvlet-mathml": renderTexToMathML(node.value ?? "", { displayMode: node.type === "math" }) }, children: [] };
    default: return { type: "text", value: node.value ?? "" };
  }
}
