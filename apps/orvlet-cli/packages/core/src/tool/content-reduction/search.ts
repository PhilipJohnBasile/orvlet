// Search hits grouped by file.
import {
  clipLine,
  criticalLogLineNumbers,
  formatLineRanges,
  HEAD_CONTEXT_LINES,
  NOTE_OVERHEAD_CHARS,
  numbered,
  omittedCriticalNote,
  type ToolOutputReducedView,
  type ToolOutputReductionBudget,
} from "./shared.js";

// Search hits
// --------------------------------------------------------------------------------------------

export const SEARCH_HIT = /^(.+?)[:-](\d+)[:-](.*)$/;

export function isSearchOutput(lines: readonly string[]): boolean {
  const nonEmpty = lines.filter((line) => line.trim() !== "" && line !== "--");
  if (nonEmpty.length < 4) return false;
  const hits = nonEmpty.filter((line) => {
    const match = SEARCH_HIT.exec(line);
    return match !== null && !/\s/.test(match[1]!.trim().slice(0, 1)) && /[./\\]/.test(match[1]!);
  }).length;
  return hits / nonEmpty.length >= 0.6;
}

export function reduceSearch(lines: readonly string[], budget: ToolOutputReductionBudget): ToolOutputReducedView {
  const files = new Map<string, number[]>();
  const other: number[] = [];
  lines.forEach((line, index) => {
    const match = SEARCH_HIT.exec(line);
    if (!match || !/[./\\]/.test(match[1]!)) {
      if (line.trim() !== "" && line !== "--") other.push(index + 1);
      return;
    }
    const list = files.get(match[1]!) ?? [];
    list.push(index + 1);
    files.set(match[1]!, list);
  });
  const critical = criticalLogLineNumbers(lines);
  // Every file is named with its hit count (critical budget); hits fill the context budget,
  // round-robin so every file shows its first hits before any file shows more.
  const out: string[] = [];
  const shownFiles: string[] = [];
  const omittedFiles: number[] = [];
  let criticalUsed = 0;
  for (const [path, hits] of files) {
    const cost = path.length + 20 + 2 * NOTE_OVERHEAD_CHARS;
    if (criticalUsed + cost > budget.criticalChars) {
      omittedFiles.push(hits[0]!);
      continue;
    }
    criticalUsed += cost;
    shownFiles.push(path);
  }
  const shownHits = new Set<number>();
  let contextUsed = 0;
  const take = (lineNumber: number) => {
    const cost = clipLine(lines[lineNumber - 1]!, lineNumber).length + 20;
    if (contextUsed + cost > budget.contextChars) return false;
    contextUsed += cost;
    shownHits.add(lineNumber);
    return true;
  };
  // Critical hits (error lines found by the search) first, then round-robin.
  for (const path of shownFiles) for (const n of files.get(path)!) if (critical.has(n)) take(n);
  for (let round = 0; ; round += 1) {
    let any = false;
    for (const path of shownFiles) {
      const n = files.get(path)![round];
      if (n === undefined) continue;
      any = true;
      if (!shownHits.has(n)) take(n);
    }
    if (!any) break;
  }
  let totalHits = 0;
  for (const path of shownFiles) {
    const hits = files.get(path)!;
    totalHits += hits.length;
    out.push(`${path} (${hits.length} match${hits.length === 1 ? "" : "es"})`);
    const shown = hits.filter((n) => shownHits.has(n));
    for (const n of shown) {
      const match = SEARCH_HIT.exec(lines[n - 1]!)!;
      out.push(`  ${match[2]}: ${clipLine(match[3]!, n)}  [L${n}]`);
    }
    const hidden = hits.filter((n) => !shownHits.has(n));
    if (hidden.length > 0) out.push(`  [${hidden.length} more: ${formatLineRanges(hidden, 6)}]`);
  }
  for (const n of other.slice(0, HEAD_CONTEXT_LINES)) out.push(numbered(n, lines[n - 1]!));
  if (omittedFiles.length > 0) out.push(omittedCriticalNote(omittedFiles, "files with hits (first hit lines)"));
  return {
    kind: "search",
    text: [`${totalHits} hits in ${files.size} files.`, ...out].join("\n"),
    totalLines: lines.length,
    keptLines: shownHits.size,
    criticalLines: files.size,
    omittedCriticalLines: omittedFiles.length,
  };
}

// --------------------------------------------------------------------------------------------
