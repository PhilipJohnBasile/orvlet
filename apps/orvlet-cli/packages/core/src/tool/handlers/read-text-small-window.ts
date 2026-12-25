import {
  READ_MAX_OUTPUT_TOKENS,
  type FileSystemReadTextRangeResult,
  type ReadTextOutput,
} from "@orvlet/contracts";
import { estimateTokens } from "../../context/utils.js";

export const SMALL_WINDOW_THRESHOLD = 16_384;
const MEDIUM_WINDOW_THRESHOLD = 65_536;
const SMALL_WINDOW_MAX_LINE_CHARS = 1_000;
const SMALL_WINDOW_OUTLINE_MAX_ENTRIES = 28;
const SMALL_WINDOW_OUTLINE_MAX_TOKENS = 280;
const QUERY_CONTEXT_RADIUS = 3;

export function resolveReadMaxOutputTokens(contextWindow?: number): number {
  if (contextWindow === undefined || !Number.isFinite(contextWindow) || contextWindow <= 0) {
    return READ_MAX_OUTPUT_TOKENS;
  }
  if (contextWindow <= SMALL_WINDOW_THRESHOLD) {
    return Math.min(READ_MAX_OUTPUT_TOKENS, Math.max(600, Math.floor(contextWindow * 0.12)));
  }
  if (contextWindow < MEDIUM_WINDOW_THRESHOLD) {
    return Math.min(READ_MAX_OUTPUT_TOKENS, Math.max(2_000, Math.floor(contextWindow * 0.18)));
  }
  return READ_MAX_OUTPUT_TOKENS;
}

export function clipOversizedLineForSmallWindow(line: string, lineNumber: number): string {
  if (line.length <= SMALL_WINDOW_MAX_LINE_CHARS) return line;
  return `${line.slice(0, SMALL_WINDOW_MAX_LINE_CHARS)} [… line ${lineNumber} truncated at ${SMALL_WINDOW_MAX_LINE_CHARS}/${line.length} chars]`;
}

export function buildStructuralOutline(lines: readonly string[], startLine: number): string | undefined {
  const markers: Array<{ line: number; summary: string }> = [];
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index] ?? "";
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const isHeading = /^#{1,4}\s+\S/.test(trimmed);
    const isCodeSymbol =
      /^(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function|class|interface|type|enum|struct|protocol|actor|extension|def|fn|func|pub\s+(?:fn|struct|enum|trait))\s+[A-Za-z_][\w$.<>,\s()]{0,70}/.test(
        trimmed,
      ) || /^\/\/\s*MARK:\s*-?\s*\S/.test(trimmed);
    const isTopLevelKey =
      raw === trimmed && /^"?[A-Za-z0-9_.-]{2,48}"?\s*:\s*(?:\{|\[|$)/.test(trimmed);
    if (!isHeading && !isCodeSymbol && !isTopLevelKey) continue;
    const summary = trimmed.length > 90 ? `${trimmed.slice(0, 87)}...` : trimmed;
    markers.push({ line: startLine + index, summary });
    if (markers.length >= SMALL_WINDOW_OUTLINE_MAX_ENTRIES) break;
  }
  if (markers.length < 2) return undefined;

  const endOfReadLine = startLine + Math.max(0, lines.length - 1);
  const entries = markers.map((marker, idx) => {
    const nextLine = markers[idx + 1]?.line;
    const sectionEnd = nextLine !== undefined ? Math.max(marker.line, nextLine - 1) : endOfReadLine;
    const range = sectionEnd > marker.line ? `L${marker.line}-L${sectionEnd}` : `L${marker.line}`;
    return `${range}: ${marker.summary}`;
  });

  const selected: string[] = [];
  for (const entry of entries) {
    const candidate = [...selected, entry].join(" | ");
    if (selected.length > 0 && estimateTokens(candidate) > SMALL_WINDOW_OUTLINE_MAX_TOKENS) {
      break;
    }
    selected.push(entry);
  }
  if (selected.length === 0) return undefined;
  return `Outline (${selected.length}${entries.length > selected.length ? "+" : ""} sections): ${selected.join(" | ")}.`;
}

export function buildQuerySearchOutput({
  filePath,
  isSmallWindow,
  maxOutputTokens,
  query,
  read,
}: {
  filePath: string;
  isSmallWindow: boolean;
  maxOutputTokens: number;
  query: string;
  read: FileSystemReadTextRangeResult;
}): ReadTextOutput {
  const lines = read.content.split(/\r?\n/);
  const needle = query.toLowerCase();
  const terms = needle.split(/\s+/).filter((term) => term.length > 0);
  const matchedIndices: number[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const hay = (lines[i] ?? "").toLowerCase();
    if (hay.includes(needle) || (terms.length > 1 && terms.every((term) => hay.includes(term)))) {
      matchedIndices.push(i);
    }
  }

  if (matchedIndices.length === 0) {
    // When the entire file is short and fits comfortably inside the budget, return it directly
    // instead of forcing a small model into repeated empty query retries.
    if (lines.length <= 60 && estimateTokens(read.content) <= Math.floor(maxOutputTokens * 0.85)) {
      const numbered = lines
        .map((line, i) => {
          const lineNumber = read.startLine + i;
          return `${lineNumber}\t${isSmallWindow ? clipOversizedLineForSmallWindow(line, lineNumber) : line}`;
        })
        .join("\n");
      return {
        type: "text",
        filePath,
        content: numbered,
        numLines: lines.length,
        startLine: 0,
        totalLines: read.totalLines,
        sizeBytes: read.sizeBytes,
        bytesRead: read.bytesRead,
        truncated: false,
        partialViewNotice: `No lines matched query "${query}" in ${filePath}; showing the full short file (${read.totalLines} lines) instead.`,
      };
    }
    const outline = buildStructuralOutline(lines, read.startLine);
    return {
      type: "text",
      filePath,
      content: "",
      numLines: 0,
      startLine: read.startLine,
      totalLines: read.totalLines,
      sizeBytes: read.sizeBytes,
      bytesRead: read.bytesRead,
      truncated: true,
      truncatedByTokenCap: true,
      partialViewNotice: [
        `No lines matched query "${query}" in ${filePath} (${read.totalLines} lines).`,
        outline ?? `Use Read with offset and limit to inspect specific line ranges.`,
      ].join(" "),
    };
  }

  // Merge ±QUERY_CONTEXT_RADIUS windows around matches.
  const ranges: Array<{ start: number; end: number }> = [];
  for (const idx of matchedIndices) {
    const start = Math.max(0, idx - QUERY_CONTEXT_RADIUS);
    const end = Math.min(lines.length - 1, idx + QUERY_CONTEXT_RADIUS);
    const prev = ranges[ranges.length - 1];
    if (prev && start <= prev.end + 1) {
      prev.end = Math.max(prev.end, end);
    } else {
      ranges.push({ start, end });
    }
  }

  const budgetTokens = Math.max(250, Math.floor(maxOutputTokens * 0.85));
  const outChunks: string[] = [];
  let shownMatches = 0;
  let totalShownLines = 0;
  let truncatedMatches = false;

  for (const range of ranges) {
    const blockLines: string[] = [];
    for (let i = range.start; i <= range.end; i += 1) {
      const lineNumber = read.startLine + i;
      const rawLine = lines[i] ?? "";
      const safeLine = isSmallWindow ? clipOversizedLineForSmallWindow(rawLine, lineNumber) : rawLine;
      blockLines.push(`${lineNumber}\t${safeLine}`);
    }
    const blockText = blockLines.join("\n");
    const candidate = outChunks.length > 0 ? `${outChunks.join("\n--\n")}\n--\n${blockText}` : blockText;
    if (outChunks.length > 0 && estimateTokens(candidate) > budgetTokens) {
      truncatedMatches = true;
      break;
    }
    outChunks.push(blockText);
    totalShownLines += blockLines.length;
    shownMatches += matchedIndices.filter((idx) => idx >= range.start && idx <= range.end).length;
  }

  const matchedLineList = matchedIndices
    .slice(0, 12)
    .map((idx) => read.startLine + idx)
    .join(", ");

  return {
    type: "text",
    filePath,
    content: outChunks.join("\n--\n"),
    numLines: totalShownLines,
    startLine: 0,
    totalLines: read.totalLines,
    sizeBytes: read.sizeBytes,
    bytesRead: read.bytesRead,
    truncated: true,
    truncatedByTokenCap: true,
    partialViewNotice: [
      `Found ${matchedIndices.length} matching line(s) for query "${query}" (lines: ${matchedLineList}${matchedIndices.length > 12 ? ", ..." : ""}).`,
      truncatedMatches
        ? `Showing ${shownMatches} match(es) within the token budget. Call Read with offset and limit around any line number above to inspect more.`
        : `Call Read with offset and limit around any line number above for surrounding context.`,
    ].join(" "),
  };
}
