// Logs: every error, stack-trace and failing-test line, then first/last and summary lines.
import {
  criticalLogLineNumbers,
  CONTEXT_LINE,
  formatLineRanges,
  gapNote,
  HEAD_CONTEXT_LINES,
  NOTE_OVERHEAD_CHARS,
  numbered,
  omittedCriticalNote,
  stripAnsi,
  TAIL_CONTEXT_LINES,
  type ToolOutputReducedView,
  type ToolOutputReductionBudget,
} from "./shared.js";

// Logs
// --------------------------------------------------------------------------------------------

export function reduceLog(lines: readonly string[], budget: ToolOutputReductionBudget): ToolOutputReducedView {
  const critical = criticalLogLineNumbers(lines);
  const shown = new Set<number>();
  const omittedCritical: number[] = [];
  // Identical critical lines are shown once with their count and line numbers.
  const firstByText = new Map<string, number>();
  const repeats = new Map<number, number[]>();
  let criticalUsed = 0;
  for (const lineNumber of critical) {
    const text = lines[lineNumber - 1]!;
    const first = firstByText.get(text);
    if (first !== undefined && shown.has(first)) {
      repeats.get(first)!.push(lineNumber);
      continue;
    }
    const cost = numbered(lineNumber, text).length + 1 + NOTE_OVERHEAD_CHARS;
    if (criticalUsed + cost > budget.criticalChars) {
      omittedCritical.push(lineNumber);
      continue;
    }
    criticalUsed += cost;
    shown.add(lineNumber);
    firstByText.set(text, lineNumber);
    repeats.set(lineNumber, []);
  }
  // Context: first and last lines, then warning/summary lines, within the context budget.
  let contextUsed = 0;
  const addContext = (lineNumber: number) => {
    if (shown.has(lineNumber) || critical.has(lineNumber)) return;
    const cost = numbered(lineNumber, lines[lineNumber - 1]!).length + 1 + NOTE_OVERHEAD_CHARS;
    if (contextUsed + cost > budget.contextChars) return;
    contextUsed += cost;
    shown.add(lineNumber);
  };
  for (let n = 1; n <= Math.min(HEAD_CONTEXT_LINES, lines.length); n += 1) addContext(n);
  for (let n = Math.max(1, lines.length - TAIL_CONTEXT_LINES + 1); n <= lines.length; n += 1) addContext(n);
  for (let n = 1; n <= lines.length; n += 1) {
    if (CONTEXT_LINE.test(stripAnsi(lines[n - 1]!))) addContext(n);
  }
  const ordered = [...shown].sort((a, b) => a - b);
  const out: string[] = [];
  let previous = 0;
  for (const lineNumber of ordered) {
    if (lineNumber > previous + 1) out.push(gapNote(previous + 1, lineNumber - 1));
    let line = numbered(lineNumber, lines[lineNumber - 1]!);
    const repeated = repeats.get(lineNumber);
    if (repeated && repeated.length > 0) {
      line += `  [repeated ${repeated.length} more times: ${formatLineRanges(repeated, 8)}]`;
    }
    out.push(line);
    previous = lineNumber;
  }
  if (previous < lines.length) out.push(gapNote(previous + 1, lines.length));
  if (omittedCritical.length > 0) {
    out.push(omittedCriticalNote(omittedCritical, "error, stack-trace or failing-test lines"));
  }
  const repeatedCount = [...repeats.values()].reduce((sum, list) => sum + list.length, 0);
  return {
    kind: "log",
    text: out.join("\n"),
    totalLines: lines.length,
    keptLines: ordered.length + repeatedCount,
    criticalLines: critical.size,
    omittedCriticalLines: omittedCritical.length,
  };
}

