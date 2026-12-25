// Shared types, budgets and line helpers of the content-aware reduction
// (specs/local-model-agent-aids.md "Content-aware reduced view").

export type ToolOutputReductionKind = "json-table" | "diff" | "log" | "search" | "text";

export interface ToolOutputReducedView {
  kind: ToolOutputReductionKind;
  /** The view text. Line references (`L12`) are 1-based line numbers of the original. */
  text: string;
  totalLines: number;
  /** Original lines shown (in full or as table rows) in the view. */
  keptLines: number;
  /** Critical lines found in the original (errors, stack traces, failing tests, hunk headers). */
  criticalLines: number;
  /** Critical lines that did not fit the budget; they are listed by line number in the view. */
  omittedCriticalLines: number;
}

export interface ToolOutputReductionBudget {
  /** Characters for critical lines (and diff headers); the view never exceeds this plus `contextChars`. */
  criticalChars: number;
  /** Characters for non-critical context (first/last lines, changed diff lines, table rows). */
  contextChars: number;
}

/** A single kept line longer than this is cut, with its length and line number named. */
export const MAX_LINE_CHARS = 600;
export const HEAD_CONTEXT_LINES = 5;
export const TAIL_CONTEXT_LINES = 8;
/** Larger JSON is not parsed; it is reduced as text. */
export const MAX_JSON_PARSE_CHARS = 20_000_000;
export const MAX_TABLE_COLUMNS = 10;
export const MAX_TABLE_CELL_CHARS = 40;
export const MAX_ERROR_CELL_CHARS = 200;
export const MAX_OUTLIER_ROWS = 10;
export const MAX_LISTED_RANGES = 24;
/** Budget charged per kept line for the gap or collapse note that may follow it. */
export const NOTE_OVERHEAD_CHARS = 48;
/** Budget for a non-lockfile hunk's collapse note ("[+3 -2, 24 unchanged hidden]"). */
export const DIFF_HUNK_NOTE_CHARS = 32;

// --------------------------------------------------------------------------------------------
// Line classification
// --------------------------------------------------------------------------------------------

export const ERROR_LINE =
  /\b\w+(?:error|exception)s?\b|\b(?:errors?|fatal|panic(?:ked)?|exceptions?|traceback|segmentation fault|abort(?:ed)?|assert(?:ion)?(?:error)?|fail(?:s|ed|ure|ures|ing)?|undefined reference|cannot find|not found|denied|refused|unhandled|uncaught|timed? ?out)\b|ERR!|^\s*E\s{2,}\S|^\s*error\[|^\s*(?:[✗✖✕×●]|not ok\b|--- FAIL|FAIL\b|FAILED\b|\[FAIL\]|\[ERROR\])|\bERROR\b/i;

export const STACK_LINE =
  /^\s*-->\s+\S+:\d+|^\s+at\s+\S|^\s*File "[^"]*", line \d+|^\s*#\d+\s+\S|^\s*\d+:\s+0x[0-9a-f]+|^\s*Caused by:|^\s*\.\.\.\s+\d+\s+more\b|^goroutine \d+ \[|^\s+\S+\.(?:go|rs|swift|kt|java|py|rb|c|cc|cpp|m|mm):\d+|^\s*\d+\s+\S+\s+0x[0-9a-f]+\s|^\s*Thread \d+ (?:Crashed|crashed)|^\s*Stack trace:|^\s*stack backtrace:|^\s*Traceback \(most recent call last\):/i;

export const CONTEXT_LINE =
  /\b(?:warn(?:ing)?s?|deprecated|passed|tests?:|suites?:|summary|total|exit (?:code|status)|build (?:succeeded|finished|complete))\b/i;

/** Whether a line is critical for a log-like output: an error, stack-trace or failing-test line. */
export function isCriticalLogLine(line: string): boolean {
  const plain = stripAnsi(line);
  return ERROR_LINE.test(plain) || STACK_LINE.test(plain);
}

/** Terminal colour and cursor sequences do not change what a line says. */
export function stripAnsi(line: string): string {
  return line.includes("\u001b") ? line.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "") : line;
}

/** 1-based line numbers of the critical lines of `lines`, including Python traceback bodies. */
export function criticalLogLineNumbers(lines: readonly string[]): Set<number> {
  const critical = new Set<number>();
  let inPythonTraceback = false;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const plain = stripAnsi(line);
    if (/^\s*Traceback \(most recent call last\):/.test(plain)) inPythonTraceback = true;
    if (inPythonTraceback) {
      critical.add(index + 1);
      // A traceback ends at its first unindented line after the header (the exception itself).
      if (!/^\s/.test(plain) && !/^\s*Traceback /.test(plain) && plain.trim() !== "") {
        inPythonTraceback = false;
      }
      continue;
    }
    if (isCriticalLogLine(line)) critical.add(index + 1);
  }
  return critical;
}

export function splitLines(content: string): string[] {
  const text = content.replace(/\r\n/g, "\n").replace(/\n+$/, "");
  return text.length === 0 ? [] : text.split("\n");
}

export function clipLine(line: string, lineNumber: number): string {
  if (line.length <= MAX_LINE_CHARS) return line;
  return `${line.slice(0, MAX_LINE_CHARS)}… [line L${lineNumber} cut: ${line.length} characters]`;
}

export function numbered(lineNumber: number, line: string): string {
  return `L${lineNumber}: ${clipLine(line, lineNumber)}`;
}

/** Compact ranges of sorted line numbers: `L3, L7-L9`. */
export function formatLineRanges(numbers: readonly number[], maxRanges = MAX_LISTED_RANGES): string {
  const ranges: string[] = [];
  let start: number | undefined;
  let previous: number | undefined;
  const flush = () => {
    if (start === undefined || previous === undefined) return;
    ranges.push(start === previous ? `L${start}` : `L${start}-L${previous}`);
  };
  for (const number of numbers) {
    if (previous !== undefined && number === previous + 1) {
      previous = number;
      continue;
    }
    flush();
    start = number;
    previous = number;
  }
  flush();
  if (ranges.length <= maxRanges) return ranges.join(", ");
  return `${ranges.slice(0, maxRanges).join(", ")} and ${ranges.length - maxRanges} more ranges`;
}

export function omittedCriticalNote(omitted: readonly number[], what: string): string {
  return `[${omitted.length} more ${what} did not fit and are not shown: ${formatLineRanges(omitted)}. Retrieve them by line range.]`;
}

// --------------------------------------------------------------------------------------------
export function gapNote(from: number, to: number): string {
  const count = to - from + 1;
  return `[... ${count} line${count === 1 ? "" : "s"} omitted (${from === to ? `L${from}` : `L${from}-L${to}`}) ...]`;
}

// --------------------------------------------------------------------------------------------
