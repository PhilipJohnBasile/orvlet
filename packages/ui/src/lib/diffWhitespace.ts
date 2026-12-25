// Hide whitespace changes for Git patches (specs/native-desktop-edges.md, "Diff viewer"). Inside
// each hunk, a removed line and an added line that are equal once all whitespace is ignored (like
// `git diff -w`) become one context line showing the new text; the pairing follows the longest
// common subsequence of each change block. Hunk headers are recounted and hunks without changes are
// dropped. Line numbers are unchanged because every pairing keeps one line on each side. Pure.

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/u;
const MAX_PAIRING_CELLS = 250_000;

function normalize(line: string): string {
  return line.slice(1).replace(/\s+/gu, "");
}

/** Pairs of (removed index, added index) that match ignoring whitespace, in order. */
function matchIgnoringWhitespace(removed: readonly string[], added: readonly string[]): Array<[number, number]> {
  // Very large change blocks are left as they are to keep rendering bounded.
  if (removed.length * added.length > MAX_PAIRING_CELLS) return [];
  const a = removed.map(normalize);
  const b = added.map(normalize);
  const table = Array.from({ length: a.length + 1 }, () =>
    Array.from({ length: b.length + 1 }, () => 0),
  );
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      table[i]![j] = a[i] === b[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
    }
  }
  const pairs: Array<[number, number]> = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      pairs.push([i, j]);
      i += 1;
      j += 1;
    } else if (table[i + 1]![j]! >= table[i]![j + 1]!) {
      i += 1;
    } else {
      j += 1;
    }
  }
  return pairs;
}

/** Rewrites one change block (removed lines then added lines) with whitespace-only pairs as context. */
function rewriteChangeBlock(removed: string[], added: string[]): string[] {
  const pairs = matchIgnoringWhitespace(removed, added);
  const output: string[] = [];
  let i = 0;
  let j = 0;
  for (const [pairRemoved, pairAdded] of [...pairs, [removed.length, added.length] as [number, number]]) {
    while (i < pairRemoved) output.push(removed[i++]!);
    while (j < pairAdded) output.push(added[j++]!);
    if (pairRemoved < removed.length && pairAdded < added.length) {
      output.push(` ${added[pairAdded]!.slice(1)}`);
      i += 1;
      j += 1;
    }
  }
  return output;
}

function rewriteHunkBody(body: readonly string[]): string[] {
  const output: string[] = [];
  let index = 0;
  while (index < body.length) {
    const line = body[index]!;
    if (!line.startsWith("-") && !line.startsWith("+")) {
      output.push(line);
      index += 1;
      continue;
    }
    const removed: string[] = [];
    const added: string[] = [];
    while (index < body.length && body[index]!.startsWith("-")) removed.push(body[index++]!);
    while (index < body.length && body[index]!.startsWith("+")) added.push(body[index++]!);
    output.push(...rewriteChangeBlock(removed, added));
  }
  return output;
}

function countSides(body: readonly string[]): { old: number; new: number; changes: number } {
  let oldCount = 0;
  let newCount = 0;
  let changes = 0;
  for (const line of body) {
    if (line.startsWith("\\")) continue;
    if (line.startsWith("-")) {
      oldCount += 1;
      changes += 1;
    } else if (line.startsWith("+")) {
      newCount += 1;
      changes += 1;
    } else {
      oldCount += 1;
      newCount += 1;
    }
  }
  return { old: oldCount, new: newCount, changes };
}

export interface WhitespaceFilterResult {
  patch: string;
  /** False when every change of the patch was whitespace only. */
  hasChanges: boolean;
}

export function filterWhitespaceOnlyChanges(patch: string): WhitespaceFilterResult {
  const lines = patch.split("\n");
  const output: string[] = [];
  let hasChanges = false;
  let index = 0;
  while (index < lines.length) {
    const header = HUNK_HEADER.exec(lines[index]!);
    if (!header) {
      output.push(lines[index]!);
      index += 1;
      continue;
    }
    index += 1;
    // The header's counts delimit the hunk, so file headers ("--- a/…") are never taken as removals.
    let oldRemaining = header[2] === undefined ? 1 : Number(header[2]);
    let newRemaining = header[4] === undefined ? 1 : Number(header[4]);
    const body: string[] = [];
    while (index < lines.length && (oldRemaining > 0 || newRemaining > 0 || lines[index]!.startsWith("\\"))) {
      const line = lines[index]!;
      if (line.startsWith("\\")) {
        body.push(line);
      } else if (line.startsWith("-")) {
        oldRemaining -= 1;
        body.push(line);
      } else if (line.startsWith("+")) {
        newRemaining -= 1;
        body.push(line);
      } else if (line.startsWith(" ") || line === "") {
        oldRemaining -= 1;
        newRemaining -= 1;
        body.push(line === "" ? " " : line);
      } else {
        break;
      }
      index += 1;
    }
    const rewritten = rewriteHunkBody(body);
    const counts = countSides(rewritten);
    if (counts.changes === 0) continue;
    hasChanges = true;
    const [, oldStart, , newStart, , suffix] = header;
    output.push(`@@ -${oldStart},${counts.old} +${newStart},${counts.new} @@${suffix ?? ""}`, ...rewritten);
  }
  return { patch: output.join("\n"), hasChanges };
}
