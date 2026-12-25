// Word-level highlighting inside changed diff lines (row 2511, specs/diff-review.md "Word-level highlights").
// A run of removed lines followed by a run of added lines is paired line by line; each pair is tokenized into
// words, whitespace and single punctuation characters, and the tokens that differ (by longest common
// subsequence) become character ranges to highlight. Unpaired lines get no ranges.

export interface IntralineRange {
  start: number;
  end: number;
}

const MAX_LINE_CHARS = 2_000;
const MAX_TOKENS = 400;
const TOKEN = /[\p{L}\p{N}_]+|\s+|[^\p{L}\p{N}_\s]/gu;

function tokenize(text: string): Array<{ text: string; start: number }> {
  const tokens: Array<{ text: string; start: number }> = [];
  for (const match of text.matchAll(TOKEN)) tokens.push({ text: match[0], start: match.index ?? 0 });
  return tokens;
}

function mergeRanges(ranges: IntralineRange[]): IntralineRange[] {
  const merged: IntralineRange[] = [];
  for (const range of ranges) {
    const last = merged.at(-1);
    if (last && range.start <= last.end) last.end = Math.max(last.end, range.end);
    else merged.push({ ...range });
  }
  return merged;
}

/** Changed character ranges for one removed/added pair, or undefined when the lines are too large to diff cheaply. */
export function intralinePairRanges(
  removed: string,
  added: string,
): { removed: IntralineRange[]; added: IntralineRange[] } | undefined {
  if (removed.length > MAX_LINE_CHARS || added.length > MAX_LINE_CHARS) return undefined;
  const a = tokenize(removed);
  const b = tokenize(added);
  if (a.length > MAX_TOKENS || b.length > MAX_TOKENS) return undefined;
  const lcs: number[][] = Array.from({ length: a.length + 1 }, () => Array.from({ length: b.length + 1 }, () => 0));
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      lcs[i]![j] = a[i]!.text === b[j]!.text ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
    }
  }
  const removedRanges: IntralineRange[] = [];
  const addedRanges: IntralineRange[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i]!.text === b[j]!.text) {
      i += 1;
      j += 1;
    } else if (j >= b.length || (i < a.length && lcs[i + 1]![j]! >= lcs[i]![j + 1]!)) {
      removedRanges.push({ start: a[i]!.start, end: a[i]!.start + a[i]!.text.length });
      i += 1;
    } else {
      addedRanges.push({ start: b[j]!.start, end: b[j]!.start + b[j]!.text.length });
      j += 1;
    }
  }
  return { removed: mergeRanges(removedRanges), added: mergeRanges(addedRanges) };
}

/**
 * For unified-diff lines (marker in the first column), the highlight ranges of each line's content (marker
 * excluded), keyed by line index. Only lines in a removed-run followed by an added-run are paired.
 */
export function intralineRangesForLines(lines: readonly string[]): Map<number, IntralineRange[]> {
  const result = new Map<number, IntralineRange[]>();
  let index = 0;
  while (index < lines.length) {
    if (!lines[index]!.startsWith("-")) {
      index += 1;
      continue;
    }
    const removedStart = index;
    while (index < lines.length && lines[index]!.startsWith("-")) index += 1;
    const addedStart = index;
    while (index < lines.length && lines[index]!.startsWith("+")) index += 1;
    const pairs = Math.min(addedStart - removedStart, index - addedStart);
    for (let offset = 0; offset < pairs; offset += 1) {
      const ranges = intralinePairRanges(lines[removedStart + offset]!.slice(1), lines[addedStart + offset]!.slice(1));
      if (!ranges) continue;
      if (ranges.removed.length > 0) result.set(removedStart + offset, ranges.removed);
      if (ranges.added.length > 0) result.set(addedStart + offset, ranges.added);
    }
  }
  return result;
}
