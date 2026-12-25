// Saved outputs too large to hold in memory: one streaming pass hashes the file, counts its lines
// and keeps the first, last, summary and critical lines for a bounded log view
// (specs/local-model-agent-aids.md, "Oversized output").
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import {
  CONTEXT_LINE,
  formatLineRanges,
  gapNote,
  HEAD_CONTEXT_LINES,
  isCriticalLogLine,
  NOTE_OVERHEAD_CHARS,
  numbered,
  omittedCriticalNote,
  stripAnsi,
  TAIL_CONTEXT_LINES,
  type ToolOutputReducedView,
  type ToolOutputReductionBudget,
} from "./shared.js";

/** Critical lines a streamed scan keeps; more are counted, and the first ones past it named. */
export const STREAM_MAX_CRITICAL_LINES = 2_000;
const STREAM_MAX_CONTEXT_LINES = 200;
const STREAM_MAX_NAMED_LINE_NUMBERS = 5_000;

export interface NumberedLine {
  lineNumber: number;
  text: string;
}

/** What one pass over a file found. `totalLines` drops trailing empty lines, as ReadToolOutput does. */
export interface StreamedFileFacts {
  sha256: string;
  bytes: number;
  totalLines: number;
  /** Characters of the decoded text, for a token estimate without holding the text. */
  chars: number;
}

/**
 * Reads `path` once, hashing its bytes and calling `onLine` for every "\n"-separated line
 * (1-based, a trailing "\r" kept). Memory stays bounded by the longest line.
 */
export async function streamFileLines(
  path: string,
  onLine: (text: string, lineNumber: number) => void,
  signal?: AbortSignal,
): Promise<StreamedFileFacts> {
  const hash = createHash("sha256");
  const decoder = new StringDecoder("utf8");
  let bytes = 0;
  let chars = 0;
  let pending = "";
  let lineNumber = 0;
  let lastNonEmpty = 0;
  const emit = (text: string) => {
    lineNumber += 1;
    if (text.length > 0) lastNonEmpty = lineNumber;
    onLine(text, lineNumber);
  };
  const stream = createReadStream(path, { highWaterMark: 1024 * 1024 });
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    signal?.throwIfAborted();
    hash.update(chunk);
    bytes += chunk.byteLength;
    const text = decoder.write(chunk);
    chars += text.length;
    pending += text;
    let start = 0;
    let newline = pending.indexOf("\n", start);
    while (newline !== -1) {
      emit(pending.slice(start, newline));
      start = newline + 1;
      newline = pending.indexOf("\n", start);
    }
    pending = pending.slice(start);
  }
  const rest = decoder.end();
  chars += rest.length;
  pending += rest;
  emit(pending);
  return { sha256: hash.digest("hex"), bytes, totalLines: lastNonEmpty, chars };
}

export interface StreamedOutputScan extends StreamedFileFacts {
  head: NumberedLine[];
  tail: NumberedLine[];
  context: NumberedLine[];
  critical: NumberedLine[];
  /** Critical lines past the kept ones, by number (at most STREAM_MAX_NAMED_LINE_NUMBERS). */
  moreCritical: number[];
  criticalTotal: number;
}

/** One streaming pass: hash, line count, first/last lines and the critical and summary lines. */
export async function scanOutputFile(path: string, signal?: AbortSignal): Promise<StreamedOutputScan> {
  const head: NumberedLine[] = [];
  const tail: NumberedLine[] = [];
  const context: NumberedLine[] = [];
  const critical: NumberedLine[] = [];
  const moreCritical: number[] = [];
  let criticalTotal = 0;
  let inPythonTraceback = false;
  const facts = await streamFileLines(
    path,
    (raw, lineNumber) => {
      const text = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
      if (head.length < HEAD_CONTEXT_LINES) head.push({ lineNumber, text });
      // Trailing empty lines are not lines of the output; keep a few spare for them.
      tail.push({ lineNumber, text });
      if (tail.length > TAIL_CONTEXT_LINES + 64) tail.shift();
      const plain = stripAnsi(text);
      // A Python traceback counts as critical from its header to the exception line.
      if (/^\s*Traceback \(most recent call last\):/.test(plain)) inPythonTraceback = true;
      let isCritical = false;
      if (inPythonTraceback) {
        isCritical = true;
        if (!/^\s/.test(plain) && !/^\s*Traceback /.test(plain) && plain.trim() !== "") inPythonTraceback = false;
      } else {
        isCritical = isCriticalLogLine(text);
      }
      if (isCritical) {
        criticalTotal += 1;
        if (critical.length < STREAM_MAX_CRITICAL_LINES) critical.push({ lineNumber, text });
        else if (moreCritical.length < STREAM_MAX_NAMED_LINE_NUMBERS) moreCritical.push(lineNumber);
      } else if (context.length < STREAM_MAX_CONTEXT_LINES && CONTEXT_LINE.test(plain)) {
        context.push({ lineNumber, text });
      }
    },
    signal,
  );
  const within = (line: NumberedLine) => line.lineNumber <= facts.totalLines;
  return {
    ...facts,
    head: head.filter(within),
    tail: tail.filter(within).slice(-TAIL_CONTEXT_LINES),
    context: context.filter(within),
    critical: critical.filter(within),
    moreCritical: moreCritical.filter((lineNumber) => lineNumber <= facts.totalLines),
    criticalTotal,
  };
}

/** The log view of a streamed scan, within the same budgets as an in-memory log view. */
export function reduceStreamedLog(scan: StreamedOutputScan, budget: ToolOutputReductionBudget): ToolOutputReducedView {
  const shown = new Map<number, string>();
  const omittedCritical: number[] = [];
  const firstByText = new Map<string, number>();
  const repeats = new Map<number, number[]>();
  let criticalUsed = 0;
  for (const { lineNumber, text } of scan.critical) {
    const first = firstByText.get(text);
    if (first !== undefined) {
      repeats.get(first)!.push(lineNumber);
      continue;
    }
    const cost = numbered(lineNumber, text).length + 1 + NOTE_OVERHEAD_CHARS;
    if (criticalUsed + cost > budget.criticalChars) {
      omittedCritical.push(lineNumber);
      continue;
    }
    criticalUsed += cost;
    shown.set(lineNumber, text);
    firstByText.set(text, lineNumber);
    repeats.set(lineNumber, []);
  }
  omittedCritical.push(...scan.moreCritical);
  let contextUsed = 0;
  const addContext = ({ lineNumber, text }: NumberedLine) => {
    if (shown.has(lineNumber)) return;
    const cost = numbered(lineNumber, text).length + 1 + NOTE_OVERHEAD_CHARS;
    if (contextUsed + cost > budget.contextChars) return;
    contextUsed += cost;
    shown.set(lineNumber, text);
  };
  for (const line of [...scan.head, ...scan.tail, ...scan.context]) addContext(line);
  const ordered = [...shown.keys()].sort((a, b) => a - b);
  const out: string[] = [];
  let previous = 0;
  for (const lineNumber of ordered) {
    if (lineNumber > previous + 1) out.push(gapNote(previous + 1, lineNumber - 1));
    let line = numbered(lineNumber, shown.get(lineNumber)!);
    const repeated = repeats.get(lineNumber);
    if (repeated && repeated.length > 0) {
      line += `  [repeated ${repeated.length} more times: ${formatLineRanges(repeated, 8)}]`;
    }
    out.push(line);
    previous = lineNumber;
  }
  if (previous < scan.totalLines) out.push(gapNote(previous + 1, scan.totalLines));
  if (omittedCritical.length > 0) {
    out.push(omittedCriticalNote(omittedCritical, "error, stack-trace or failing-test lines"));
  }
  const unnamed = scan.criticalTotal - scan.critical.length - scan.moreCritical.length;
  if (unnamed > 0) out.push(`[${unnamed} more error, stack-trace or failing-test lines after L${scan.moreCritical.at(-1) ?? scan.critical.at(-1)?.lineNumber ?? 0}]`);
  const repeatedCount = [...repeats.values()].reduce((sum, list) => sum + list.length, 0);
  return {
    kind: "log",
    text: out.join("\n"),
    totalLines: scan.totalLines,
    keptLines: ordered.length + repeatedCount,
    criticalLines: scan.criticalTotal,
    // Shown critical lines are the keys of `repeats`; their repeats are counted as shown.
    omittedCriticalLines: scan.criticalTotal - repeats.size - repeatedCount,
  };
}
