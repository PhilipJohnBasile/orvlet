import {
  CoreErrorType,
  READ_DEFAULT_MAX_LINES,
  READ_MAX_FILE_SIZE_BYTES,
  createCoreError,
  type FileSystemPort,
  type FileSystemReadTextRangeResult,
  type ReadTextOutput,
  type TraceContext,
} from "@orvlet/contracts";

import { estimateTokens } from "../../context/utils.js";
import { formatHashlines } from "../hashline.js";
import {
  SMALL_WINDOW_THRESHOLD,
  buildQuerySearchOutput,
  buildStructuralOutline,
  clipOversizedLineForSmallWindow,
  resolveReadMaxOutputTokens,
} from "./read-text-small-window.js";

export { resolveReadMaxOutputTokens };

const EMPTY_FILE_REMINDER = formatReadToolResultWarning(
  "Warning: the file exists but the contents are empty.",
);

interface ReadTextFileForModelOptions {
  abortSignal?: AbortSignal;
  allowPartialFallback?: boolean;
  contextWindow?: number;
  filePath: string;
  fileSystemPort: FileSystemPort;
  limit?: number;
  onRead?: (read: FileSystemReadTextRangeResult) => void;
  offset?: number;
  query?: string;
  trace?: TraceContext;
}

export async function readTextFileForModel({
  abortSignal,
  allowPartialFallback,
  contextWindow,
  filePath,
  fileSystemPort,
  limit,
  onRead,
  offset,
  query,
  trace,
}: ReadTextFileForModelOptions): Promise<ReadTextOutput> {
  const trimmedQuery = query?.trim() || undefined;
  const limitProvided = limit !== undefined;
  const read = await fileSystemPort.readTextFileRange(
    {
      path: filePath,
      offsetLine: trimmedQuery ? 0 : toRangeOffsetLine(offset),
      limitLines: trimmedQuery ? undefined : limit,
      maxBytes: limitProvided && !trimmedQuery ? undefined : READ_MAX_FILE_SIZE_BYTES,
      trace,
    },
    { signal: abortSignal },
  );
  onRead?.(read);

  const isSmallWindow =
    contextWindow !== undefined &&
    Number.isFinite(contextWindow) &&
    contextWindow > 0 &&
    contextWindow <= SMALL_WINDOW_THRESHOLD;
  const maxOutputTokens = resolveReadMaxOutputTokens(contextWindow);

  if (trimmedQuery) {
    return buildQuerySearchOutput({
      filePath,
      isSmallWindow,
      maxOutputTokens,
      query: trimmedQuery,
      read,
    });
  }

  return readTextRangeResultToOutput({
    allowPartialFallback: allowPartialFallback ?? (isInitialWholeFileRead(offset, limit) || isSmallWindow),
    filePath,
    includeOutline: isSmallWindow && isInitialWholeFileRead(offset, limit),
    isSmallWindow,
    maxOutputTokens,
    offset,
    read,
  });
}

export function formatReadTextOutput(output: ReadTextOutput): string {
  const partialViewPrefix = output.partialViewNotice
    ? `${formatReadToolResultWarning(output.partialViewNotice)}\n\n`
    : "";

  if (!output.content) {
    const warning =
      output.totalLines === 0
        ? EMPTY_FILE_REMINDER
        : formatReadToolResultWarning(
            `Warning: the file exists but is shorter than the provided offset (${output.startLine}). The file has ${output.totalLines} lines.`,
          );
    return `${partialViewPrefix}${warning}`;
  }

  // The model of the successful text results of the visible contract only contains the conditional reminder and the line number of the original text;
  // History Security Remembrance Is Not Current tool result The path.
  if (output.display === "hashline") {
    return `${partialViewPrefix}${formatHashlines(output.content, output.startLine)}`;
  }
  if (output.startLine === 0 && /^\d+\t/.test(output.content)) {
    return `${partialViewPrefix}${output.content}`;
  }
  return `${partialViewPrefix}${addReadLineNumbers({
    content: output.content,
    startLine: output.startLine,
  })}`;
}

export function addReadLineNumbers({
  content,
  startLine,
}: {
  content: string;
  startLine: number;
}): string {
  return content
    .split(/\r?\n/)
    .map((line, index) => `${index + startLine}\t${line}`)
    .join("\n");
}

function formatReadToolResultWarning(body: string): string {
  return `<system-reminder>${body}</system-reminder>`;
}

function toRangeOffsetLine(offset: number | undefined): number {
  if (offset === undefined || offset <= 1) return 0;
  return offset - 1;
}

function isInitialWholeFileRead(offset: number | undefined, limit: number | undefined): boolean {
  return (offset === undefined || offset <= 1) && limit === undefined;
}

function readTextRangeResultToOutput({
  allowPartialFallback,
  filePath,
  includeOutline,
  isSmallWindow,
  maxOutputTokens,
  offset,
  read,
}: {
  allowPartialFallback: boolean;
  filePath: string;
  includeOutline: boolean;
  isSmallWindow: boolean;
  maxOutputTokens: number;
  offset?: number;
  read: FileSystemReadTextRangeResult;
}): ReadTextOutput {
  const tokenCount = estimateTokens(read.content);
  if (tokenCount > maxOutputTokens) {
    if (!allowPartialFallback) {
      throwReadOutputTokenBudgetError(tokenCount, filePath, maxOutputTokens);
    }
    const fallback = createTokenCapPartialView({
      filePath,
      includeOutline,
      isSmallWindow,
      maxOutputTokens,
      read,
      tokenCount,
    });
    if (fallback) return { filePath, type: "text", ...fallback };
    throwReadOutputTokenBudgetError(tokenCount, filePath, maxOutputTokens);
  }

  return normalizeReadTextOutput({
    type: "text",
    filePath,
    content: read.content,
    numLines: read.lineCount,
    startLine: offset === 0 ? 0 : read.startLine,
    totalLines: read.totalLines,
    sizeBytes: read.sizeBytes,
    bytesRead: read.bytesRead,
    truncated: read.truncated,
  });
}

function normalizeReadTextOutput(output: ReadTextOutput): ReadTextOutput {
  if (
    output.content.length === 0 &&
    output.numLines === 0 &&
    output.startLine === 1 &&
    output.totalLines === 0
  ) {
    return {
      ...output,
      numLines: 1,
      totalLines: 1,
    };
  }
  return output;
}

function createTokenCapPartialView({
  filePath,
  includeOutline,
  isSmallWindow,
  maxOutputTokens,
  read,
  tokenCount,
}: {
  filePath: string;
  includeOutline: boolean;
  isSmallWindow: boolean;
  maxOutputTokens: number;
  read: FileSystemReadTextRangeResult;
  tokenCount: number;
}): Omit<ReadTextOutput, "filePath" | "type"> | undefined {
  const rawLines = read.content.split(/\r?\n/);
  if (rawLines.length === 0) return undefined;

  const outline = includeOutline ? buildStructuralOutline(rawLines, read.startLine) : undefined;
  const outlineTokens = outline ? estimateTokens(outline) : 0;
  const partialTarget = Math.max(
    200,
    Math.floor(maxOutputTokens * 0.85) - outlineTokens,
  );
  const lines = isSmallWindow
    ? rawLines.map((line, idx) => clipOversizedLineForSmallWindow(line, read.startLine + idx))
    : rawLines;

  const lineCount = findLargestPrefixWithinTokenBudget(lines, partialTarget);
  if (lineCount > 0) {
    const content = lines.slice(0, lineCount).join("\n");
    const startLine = read.startLine;
    const endLine = startLine + lineCount - 1;
    const nextOffset = endLine + 1;
    const suggestedLimit = isSmallWindow ? 30 : READ_DEFAULT_MAX_LINES;
    return {
      content,
      numLines: lineCount,
      startLine,
      totalLines: read.totalLines,
      sizeBytes: read.sizeBytes,
      bytesRead: read.bytesRead,
      truncated: true,
      truncatedByTokenCap: true,
      partialViewNotice: [
        `The file is too large to display in full (${tokenCount} estimated tokens, limit ${maxOutputTokens}).`,
        ...(outline ? [outline] : []),
        `Showing a partial view of lines ${startLine}-${endLine} of ${read.totalLines}.`,
        isSmallWindow
          ? `To read a specific section, call Read with file_path="${filePath}", offset=${nextOffset}, limit=${suggestedLimit}, or use query="<keyword>" to search inside this file.`
          : `Use Read with offset ${nextOffset} and limit ${suggestedLimit} to continue, or use a search tool to find a specific section.`,
      ].join(" "),
    };
  }

  const charCount = findLargestPrefixCharsWithinTokenBudget(lines[0] ?? read.content, partialTarget);
  if (charCount <= 0) return undefined;
  return {
    content: (lines[0] ?? read.content).slice(0, charCount),
    numLines: 1,
    startLine: read.startLine,
    totalLines: read.totalLines,
    sizeBytes: read.sizeBytes,
    bytesRead: read.bytesRead,
    truncated: true,
    truncatedByTokenCap: true,
    partialViewNotice: [
      `The file is too large to display in full (${tokenCount} estimated tokens, limit ${maxOutputTokens}).`,
      ...(outline ? [outline] : []),
      "Showing a partial view of the first line because the first line alone exceeds the token budget.",
      "Use Read with a smaller range or query to find a specific section.",
    ].join(" "),
  };
}

function findLargestPrefixWithinTokenBudget(
  lines: readonly string[],
  budgetTokens: number,
): number {
  let low = 0;
  let high = lines.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (estimateTokens(lines.slice(0, mid).join("\n")) <= budgetTokens) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return low;
}

function findLargestPrefixCharsWithinTokenBudget(content: string, budgetTokens: number): number {
  let low = 0;
  let high = content.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (estimateTokens(content.slice(0, mid)) <= budgetTokens) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return low;
}

function throwReadOutputTokenBudgetError(
  tokenCount: number,
  filePath: string,
  maxTokens: number,
): never {
  throw createCoreError(
    CoreErrorType.ToolExecutionFailed,
    `File output (${tokenCount} tokens) exceeds the ${maxTokens}-token budget; pass offset/limit to view a slice or search with Grep instead.`,
    {
      context: {
        code: "read_output_too_many_tokens",
        filePath,
        maxTokens,
        tokenCount,
      },
      recoverable: true,
    },
  );
}
