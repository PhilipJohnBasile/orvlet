/**
 * Lexical helpers of the LaTeX paper workspace (specs/latex-paper-workspace.md, "Analysis"):
 * comment/verbatim masking, argument reading, key lists and nearest-key suggestions. Pure.
 */

const VERBATIM_ENVIRONMENTS = ["verbatim", "Verbatim", "lstlisting", "minted", "comment"];

const blank = (segment: string) => segment.replace(/[^\n]/gu, " ");

/** Replaces comments and verbatim content with spaces; offsets and newlines are preserved. */
export function maskLatex(text: string): string {
  let out = "";
  let index = 0;
  while (index < text.length) {
    const char = text[index] as string;
    if (char === "\\") {
      const verbatim = VERBATIM_ENVIRONMENTS.find((name) => text.startsWith(`\\begin{${name}}`, index));
      if (verbatim) {
        const open = `\\begin{${verbatim}}`;
        const close = `\\end{${verbatim}}`;
        const closeAt = text.indexOf(close, index + open.length);
        const innerEnd = closeAt < 0 ? text.length : closeAt;
        out += open + blank(text.slice(index + open.length, innerEnd));
        index = innerEnd;
        continue;
      }
      const verb = /^\\verb\*?([^A-Za-z\s*])/u.exec(text.slice(index, index + 8));
      if (verb) {
        const delimiter = verb[1] as string;
        const bodyStart = index + verb[0].length;
        const bodyEnd = text.indexOf(delimiter, bodyStart);
        const lineEnd = text.indexOf("\n", bodyStart);
        const end = bodyEnd < 0 || (lineEnd >= 0 && lineEnd < bodyEnd) ? bodyStart : bodyEnd;
        out += verb[0] + blank(text.slice(bodyStart, end));
        index = end;
        continue;
      }
      out += text.slice(index, index + 2);
      index += 2;
      continue;
    }
    if (char === "%") {
      const lineEnd = text.indexOf("\n", index);
      const end = lineEnd < 0 ? text.length : lineEnd;
      out += blank(text.slice(index, end));
      index = end;
      continue;
    }
    out += char;
    index += 1;
  }
  return out;
}

/** Reads `[...]` optional and `{...}` required arguments after a command; positions are absolute. */
export function readArguments(
  text: string,
  start: number,
  optionalLimit: number,
): { optional: string[]; required?: { start: number; end: number; value: string }; next: number } {
  let index = start;
  const optional: string[] = [];
  const skip = () => {
    while (index < text.length && /[ \t\r\n]/u.test(text[index] as string)) index += 1;
  };
  skip();
  while (optional.length < optionalLimit && text[index] === "[") {
    const close = text.indexOf("]", index);
    if (close < 0) break;
    optional.push(text.slice(index + 1, close));
    index = close + 1;
    skip();
  }
  if (text[index] !== "{") return { optional, next: index };
  let depth = 0;
  for (let cursor = index; cursor < text.length; cursor += 1) {
    const char = text[cursor];
    if (char === "\\") {
      cursor += 1;
      continue;
    }
    if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) return { optional, required: { start: index + 1, end: cursor, value: text.slice(index + 1, cursor) }, next: cursor + 1 };
    }
  }
  return { optional, next: index };
}

/** Splits a comma list inside braces into trimmed items with absolute spans. */
export function splitKeys(value: string, offset: number): { key: string; start: number; end: number }[] {
  const items: { key: string; start: number; end: number }[] = [];
  let cursor = 0;
  for (const part of value.split(",")) {
    const leading = part.length - part.trimStart().length;
    const key = part.trim();
    if (key) items.push({ key, start: offset + cursor + leading, end: offset + cursor + leading + key.length });
    cursor += part.length + 1;
  }
  return items;
}

/** Damerau-Levenshtein (optimal string alignment) distance. */
export function editDistance(left: string, right: string): number {
  const rows = left.length + 1;
  const cols = right.length + 1;
  const table: number[][] = Array.from({ length: rows }, (_, row) => Array.from({ length: cols }, (_, col) => (row === 0 ? col : col === 0 ? row : 0)));
  for (let row = 1; row < rows; row += 1) {
    for (let col = 1; col < cols; col += 1) {
      const cost = left[row - 1] === right[col - 1] ? 0 : 1;
      let value = Math.min((table[row - 1]?.[col] ?? 0) + 1, (table[row]?.[col - 1] ?? 0) + 1, (table[row - 1]?.[col - 1] ?? 0) + cost);
      if (row > 1 && col > 1 && left[row - 1] === right[col - 2] && left[row - 2] === right[col - 1]) {
        value = Math.min(value, (table[row - 2]?.[col - 2] ?? 0) + 1);
      }
      (table[row] as number[])[col] = value;
    }
  }
  return table[rows - 1]?.[cols - 1] ?? 0;
}

export function nearestKeys(target: string, candidates: Iterable<string>, limit = 3): string[] {
  const threshold = Math.max(2, Math.floor(target.length / 3));
  const scored: { key: string; distance: number }[] = [];
  for (const key of new Set(candidates)) {
    if (key === target) continue;
    const distance = key.toLowerCase() === target.toLowerCase() ? 0.5 : editDistance(target, key);
    if (distance <= threshold) scored.push({ key, distance });
  }
  scored.sort((left, right) => left.distance - right.distance || (left.key < right.key ? -1 : 1));
  return scored.slice(0, limit).map((item) => item.key);
}

