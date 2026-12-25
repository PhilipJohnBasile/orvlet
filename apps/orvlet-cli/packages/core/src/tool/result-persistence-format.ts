import { estimateTokens } from "../context/utils.js";
import {
  reduceToolOutput,
  type ToolOutputReducedView,
  type ToolOutputReductionKind,
} from "./content-aware-reduction.js";
import { READ_TOOL_OUTPUT_TOOL_NAME } from "@orvlet/contracts";
import { ESTIMATED_TOKEN_CHAR_DIVISOR } from "@orvlet/shared";
import { reduceStreamedLog, type StreamedOutputScan } from "./content-reduction/stream.js";

const PERSISTED_OUTPUT_OPEN_TAG = "<persisted-output>";
const PERSISTED_OUTPUT_CLOSE_TAG = "</persisted-output>";
// Artifact strategy uses resultBudget as the persistence trigger; once persisted, this independent
// preview budget controls the provider-visible <persisted-output> snippet.
export const PERSISTED_OUTPUT_PREVIEW_CHARS = 2_000;
/** Lines per page suggested in the paged read hint, at most. */
const PERSISTED_OUTPUT_PAGE_LINES = 200;
/** Fewest lines per page suggested, so paging still makes progress. */
const PERSISTED_OUTPUT_MIN_PAGE_LINES = 10;
/** The preview is a sixth of the model-scaled result budget (resolvePersistedPreviewChars). */
const PREVIEW_SHARE_OF_RESULT_BUDGET = 6;

/**
 * Lines per page for the read hint. When the preview was scaled down for a small context window,
 * a page is sized to fit the model-scaled result budget at the output's average line length, so the
 * suggested Read is not truncated again; otherwise 200 lines.
 */
export function persistedOutputPageLines(content: string, previewChars: number): number {
  return pageLinesFor(Buffer.byteLength(content, "utf8"), countLines(content), previewChars);
}

function pageLinesFor(bytes: number, lines: number, previewChars: number): number {
  if (previewChars >= PERSISTED_OUTPUT_PREVIEW_CHARS) return PERSISTED_OUTPUT_PAGE_LINES;
  const budgetBytes = previewChars * PREVIEW_SHARE_OF_RESULT_BUDGET;
  const lineCount = Math.max(1, lines);
  // Read adds a line-number prefix to every line; count it in the line length.
  const averageLineBytes = Math.max(1, bytes / lineCount) + 8;
  const fitting = Math.floor(budgetBytes / averageLineBytes);
  return Math.max(PERSISTED_OUTPUT_MIN_PAGE_LINES, Math.min(PERSISTED_OUTPUT_PAGE_LINES, fitting));
}

/** What the envelope showed, for per-tool token accounting (ToolResultSerialization.reduction). */
export interface PersistedOutputReduction {
  kind: ToolOutputReductionKind;
  sha256?: string;
  totalLines: number;
  keptLines: number;
  criticalLines: number;
  omittedCriticalLines: number;
}

/** Filled by the envelope when the caller wants to know how the output was reduced. */
export interface PersistedOutputReductionSink {
  reduction?: PersistedOutputReduction;
}

interface PersistedOutputEnvelopeInput {
  content: string;
  formatBytes: (bytes: number) => string;
  originalBytes: number;
  persistedPath: string;
  previewChars: number;
  /**
   * Characters the reduced view may use for critical lines (errors, stack traces, failing tests,
   * diff hunk headers); at least `previewChars`. Defaults to `previewChars`.
   */
  criticalChars?: number;
  /**
   * SHA-256 (hex) of exactly the saved file's content. When present the envelope names it, and
   * ReadToolOutput returns the original (or a line range) only while the file still has it.
   */
  sha256?: string;
  reductionSink?: PersistedOutputReductionSink;
  /** When false (small-window minimal profile), omit ReadToolOutput and Grep hints. */
  includeReadToolOutputHint?: boolean;
}

export function formatGenericPersistedOutputContent(input: {
  content: string;
  originalBytes: number;
  persistedPath: string;
  previewChars?: number;
  criticalChars?: number;
  sha256?: string;
  reductionSink?: PersistedOutputReductionSink;
  includeReadToolOutputHint?: boolean;
}): string {
  return formatPersistedOutputEnvelope({
    content: input.content,
    formatBytes: formatDecimalBytes,
    originalBytes: input.originalBytes,
    persistedPath: input.persistedPath,
    previewChars: input.previewChars ?? PERSISTED_OUTPUT_PREVIEW_CHARS,
    ...(input.criticalChars === undefined ? {} : { criticalChars: input.criticalChars }),
    ...(input.sha256 === undefined ? {} : { sha256: input.sha256 }),
    ...(input.reductionSink === undefined ? {} : { reductionSink: input.reductionSink }),
    ...(input.includeReadToolOutputHint === undefined
      ? {}
      : { includeReadToolOutputHint: input.includeReadToolOutputHint }),
  });
}

/**
 * The provider-visible envelope for output saved to a file (specs/local-model-agent-aids.md
 * "Large tool output"): size and path, a content-aware reduced view (or, for plain text, the first
 * and last lines within `previewChars`), the line count, the original's hash and how to read the
 * rest exactly.
 */
export function formatPersistedOutputEnvelope(input: PersistedOutputEnvelopeInput): string {
  const path = input.persistedPath;
  const includeReadToolOutputHint = input.includeReadToolOutputHint !== false;
  const view = reduceToolOutput(input.content, {
    criticalChars: Math.max(input.previewChars, input.criticalChars ?? input.previewChars),
    contextChars: input.previewChars,
  });
  const totalLines = countLines(input.content);
  const body: (string | undefined)[] = [];
  if (view.kind === "text") {
    const excerpt = headTailExcerpt(input.content, input.previewChars);
    body.push(
      excerpt.tail.length > 0
        ? `Preview (first and last lines of ${totalLines}):`
        : `Preview (first ${input.formatBytes(input.previewChars)}):`,
      excerpt.head,
      excerpt.omittedLines > 0 ? `[... ${excerpt.omittedLines} lines omitted ...]` : undefined,
      excerpt.tail.length > 0 ? excerpt.tail : undefined,
    );
  } else {
    body.push(reducedViewHeading(view), view.text);
  }
  const hashLines: string[] = [];
  if (input.sha256 !== undefined) {
    hashLines.push(`Full output sha256: ${input.sha256}`);
    if (includeReadToolOutputHint) {
      hashLines.push(
        `Original: sha256 ${input.sha256}, ${totalLines} lines, about ${estimateTokens(input.content)} tokens.`,
        `Exact original: ${READ_TOOL_OUTPUT_TOOL_NAME} (sha256: "${input.sha256}") returns all of it, or lines start_line to end_line; it refuses if the saved file changed.`,
      );
    }
  }
  if (input.reductionSink) {
    input.reductionSink.reduction = {
      kind: view.kind,
      ...(input.sha256 === undefined ? {} : { sha256: input.sha256 }),
      totalLines,
      keptLines: view.kind === "text" ? 0 : view.keptLines,
      criticalLines: view.criticalLines,
      omittedCriticalLines: view.omittedCriticalLines,
    };
  }
  const pageLines = persistedOutputPageLines(input.content, input.previewChars);
  const readMoreHint = includeReadToolOutputHint
    ? `To see more, read the file in pages with Read (file_path: "${path}", offset: <line>, limit: ${pageLines}) or search it with Grep (path: "${path}").`
    : `To see more, use Read (file_path: "${path}", offset: <line>, limit: ${pageLines}) or Read (file_path: "${path}", query: "<keyword>").`;
  return [
    PERSISTED_OUTPUT_OPEN_TAG,
    `Output too large (${input.formatBytes(input.originalBytes)}). Full output saved to: ${path}`,
    "",
    ...body,
    "",
    ...hashLines,
    readMoreHint,
    PERSISTED_OUTPUT_CLOSE_TAG,
  ]
    .filter((line): line is string => line !== undefined)
    .join("\n");
}

/**
 * The envelope of a saved output too large to reduce in memory (specs/local-model-agent-aids.md,
 * "Oversized output"): a log view from one streaming pass, and the same hash and exact retrieval.
 */
export function formatStreamedOutputEnvelope(input: {
  scan: StreamedOutputScan;
  persistedPath: string;
  previewChars: number;
  criticalChars: number;
  reductionSink?: PersistedOutputReductionSink;
  includeReadToolOutputHint?: boolean;
}): string {
  const { scan, persistedPath: path } = input;
  const includeReadToolOutputHint = input.includeReadToolOutputHint !== false;
  const view = reduceStreamedLog(scan, {
    criticalChars: Math.max(input.previewChars, input.criticalChars),
    contextChars: input.previewChars,
  });
  if (input.reductionSink) {
    input.reductionSink.reduction = {
      kind: view.kind,
      sha256: scan.sha256,
      totalLines: scan.totalLines,
      keptLines: view.keptLines,
      criticalLines: view.criticalLines,
      omittedCriticalLines: view.omittedCriticalLines,
    };
  }
  const tokens = streamedTokenEstimate(scan);
  const pageLines = pageLinesFor(scan.bytes, scan.totalLines, input.previewChars);
  return [
    PERSISTED_OUTPUT_OPEN_TAG,
    `Output too large (${formatDecimalBytes(scan.bytes)}). Full output saved to: ${path}`,
    "",
    `${reducedViewHeading(view).replace("Reduced view (log,", "Reduced view (log, read as a stream because the file is too large to hold,")}`,
    view.text,
    "",
    ...(includeReadToolOutputHint
      ? [
          `Full output sha256: ${scan.sha256}`,
          `Original: sha256 ${scan.sha256}, ${scan.totalLines} lines, about ${tokens} tokens.`,
          `Exact original: ${READ_TOOL_OUTPUT_TOOL_NAME} (sha256: "${scan.sha256}") returns lines start_line to end_line; it refuses if the saved file changed.`,
          `To see more, read the file in pages with Read (file_path: "${path}", offset: <line>, limit: ${pageLines}) or search it with Grep (path: "${path}").`,
        ]
      : [
          `Full output sha256: ${scan.sha256}`,
          `To see more, use Read (file_path: "${path}", offset: <line>, limit: ${pageLines}) or Read (file_path: "${path}", query: "<keyword>").`,
        ]),
    PERSISTED_OUTPUT_CLOSE_TAG,
  ].join("\n");
}

function reducedViewHeading(view: ToolOutputReducedView): string {
  const critical = (what: string) =>
    view.omittedCriticalLines > 0
      ? `${view.criticalLines} ${what}, ${view.omittedCriticalLines} of them listed by line number below`
      : `all ${view.criticalLines} ${what} shown`;
  switch (view.kind) {
    case "log":
      return `Reduced view (log, ${view.totalLines} lines; ${critical("error, stack-trace and failing-test lines")}; L<n> is the original line):`;
    case "diff":
      return `Reduced view (diff, ${view.totalLines} lines; ${critical("hunk headers")}; unchanged and lockfile lines collapsed):`;
    case "search":
      return `Reduced view (search hits grouped by file, ${view.totalLines} lines; ${critical("files named")}):`;
    case "json-table":
      return `Reduced view (JSON table; first, last, error and outlier rows; ${critical("error rows")}):`;
    case "text":
      return "";
  }
}

/**
 * The first and last lines of `content` within `maxChars` in total, split evenly. Lines longer
 * than their half are cut. `omittedLines` is zero when everything fits.
 */
export function headTailExcerpt(
  content: string,
  maxChars: number,
): { head: string; tail: string; omittedLines: number } {
  const text = content.replace(/\n+$/, "");
  if (text.length <= maxChars) return { head: text, tail: "", omittedLines: 0 };
  const lines = text.split("\n");
  const half = Math.max(1, Math.floor(maxChars / 2));
  const head: string[] = [];
  let headChars = 0;
  for (const line of lines) {
    if (headChars + line.length + 1 > half && head.length > 0) break;
    head.push(line.length > half ? `${line.slice(0, half)}…` : line);
    headChars += Math.min(line.length, half) + 1;
    if (headChars >= half) break;
  }
  const tail: string[] = [];
  let tailChars = 0;
  for (let index = lines.length - 1; index >= head.length; index -= 1) {
    const line = lines[index]!;
    if (tailChars + line.length + 1 > half && tail.length > 0) break;
    tail.unshift(line.length > half ? `…${line.slice(-half)}` : line);
    tailChars += Math.min(line.length, half) + 1;
    if (tailChars >= half) break;
  }
  const omittedLines = Math.max(0, lines.length - head.length - tail.length);
  return { head: head.join("\n"), tail: tail.join("\n"), omittedLines };
}

function countLines(content: string): number {
  const text = content.replace(/\n+$/, "");
  if (text.length === 0) return 0;
  let count = 1;
  for (let index = text.indexOf("\n"); index >= 0; index = text.indexOf("\n", index + 1)) count += 1;
  return count;
}

export function isPersistedOutputContent(content: string): boolean {
  return (
    content.startsWith(PERSISTED_OUTPUT_OPEN_TAG) && content.includes(PERSISTED_OUTPUT_CLOSE_TAG)
  );
}

function formatDecimalBytes(bytes: number): string {
  if (bytes < 1_000) return `${bytes} B`;
  if (bytes < 1_000_000) return `${Math.round(bytes / 1_000)} KB`;
  if (bytes < 1_000_000_000) return `${Math.round(bytes / 1_000_000)} MB`;
  return `${Math.round(bytes / 1_000_000_000)} GB`;
}

/** The token estimate of a streamed file, by its decoded characters (estimateTokens without the text). */
export function streamedTokenEstimate(scan: { chars: number }): number {
  return Math.ceil(scan.chars / ESTIMATED_TOKEN_CHAR_DIVISOR);
}
