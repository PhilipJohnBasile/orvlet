// Text helpers of the Vim state machine (app-vim.ts, specs/tui.md "Keymap and Vim mode"): pure
// cursor motions and edits over the draft text.

export interface TuiVimKey {
  name: string;
  ctrl: boolean;
  meta: boolean;
  shift: boolean;
  sequence?: string;
}

/**
 * The next match of `pattern` from the cursor (a plain, case-sensitive substring; no regular
 * expressions), searching forward or backward and wrapping around the draft.
 */
export function findMatch(
  text: string,
  cursor: number,
  pattern: string,
  direction: "forward" | "backward",
): number | undefined {
  if (!pattern) return undefined;
  if (direction === "forward") {
    const next = text.indexOf(pattern, cursor + 1);
    if (next !== -1) return next;
    const wrapped = text.indexOf(pattern);
    return wrapped === -1 ? undefined : wrapped;
  }
  const previous = cursor > 0 ? text.lastIndexOf(pattern, cursor - 1) : -1;
  if (previous !== -1) return previous;
  const wrapped = text.lastIndexOf(pattern);
  return wrapped === -1 ? undefined : wrapped;
}

type CharClass = 0 | 1 | 2;
const classOf = (char: string | undefined): CharClass =>
  char === undefined || /\s/u.test(char) ? 0 : /\w/u.test(char) ? 1 : 2;

export function lineStartAt(text: string, cursor: number): number {
  if (cursor <= 0) return 0;
  const index = text.lastIndexOf("\n", cursor - 1);
  return index + 1;
}
export function lineEndAt(text: string, cursor: number): number {
  const index = text.indexOf("\n", cursor);
  return index === -1 ? text.length : index;
}
/** Normal mode cannot rest past the last character of a line. */
export function clampNormal(text: string, cursor: number): number {
  const start = lineStartAt(text, cursor);
  const end = lineEndAt(text, cursor);
  return Math.max(start, Math.min(cursor, end - 1));
}

export function wordForward(text: string, cursor: number): number {
  let index = cursor;
  const cls = classOf(text[index]);
  if (cls !== 0) while (index < text.length && classOf(text[index]) === cls) index += 1;
  while (index < text.length && classOf(text[index]) === 0) index += 1;
  return index;
}
export function wordBackward(text: string, cursor: number): number {
  let index = cursor - 1;
  while (index > 0 && classOf(text[index]) === 0) index -= 1;
  const cls = classOf(text[index]);
  while (index > 0 && classOf(text[index - 1]) === cls && cls !== 0) index -= 1;
  return Math.max(0, index);
}
export function wordEnd(text: string, cursor: number): number {
  let index = cursor + 1;
  while (index < text.length && classOf(text[index]) === 0) index += 1;
  const cls = classOf(text[index]);
  while (index + 1 < text.length && classOf(text[index + 1]) === cls) index += 1;
  return Math.min(index, Math.max(0, text.length - 1));
}
export function firstNonBlank(text: string, cursor: number): number {
  let index = lineStartAt(text, cursor);
  const end = lineEndAt(text, cursor);
  while (index < end && /[ \t]/u.test(text[index] ?? "")) index += 1;
  return index;
}
export function verticalMove(text: string, cursor: number, delta: 1 | -1): number | undefined {
  const start = lineStartAt(text, cursor);
  const column = cursor - start;
  if (delta === 1) {
    const end = lineEndAt(text, cursor);
    if (end >= text.length) return undefined;
    const nextStart = end + 1;
    return Math.min(nextStart + column, lineEndAt(text, nextStart));
  }
  if (start === 0) return undefined;
  const previousStart = lineStartAt(text, start - 1);
  return Math.min(previousStart + column, start - 1);
}

/** The character a printable key types, or undefined. */
export function printable(key: TuiVimKey): string | undefined {
  if (key.ctrl || key.meta) return undefined;
  if (key.sequence && [...key.sequence].length === 1 && key.sequence >= " ") return key.sequence;
  if (key.name.length === 1) return key.shift ? key.name.toUpperCase() : key.name;
  return undefined;
}

export interface Edit {
  text: string;
  cursor: number;
}

export function remove(text: string, from: number, to: number): Edit & { removed: string } {
  const start = Math.max(0, Math.min(from, to));
  const end = Math.min(text.length, Math.max(from, to));
  return { text: text.slice(0, start) + text.slice(end), cursor: start, removed: text.slice(start, end) };
}

/** The range an operator motion covers from the cursor, repeated `count` times. */
export function operatorRange(text: string, cursor: number, motion: string, count: number): [number, number] | undefined {
  let end = cursor;
  switch (motion) {
    case "w":
      for (let step = 0; step < count; step += 1) end = wordForward(text, end);
      return [cursor, Math.min(end, lineEndAt(text, cursor))];
    case "e":
      for (let step = 0; step < count; step += 1) end = wordEnd(text, end);
      return [cursor, end + 1];
    case "$":
      return [cursor, lineEndAt(text, cursor)];
    case "0":
      return [lineStartAt(text, cursor), cursor];
    case "b":
      for (let step = 0; step < count; step += 1) end = wordBackward(text, end);
      return [end, cursor];
    case "%": {
      const match = matchingBracket(text, cursor);
      if (match === undefined) return undefined;
      return match >= cursor ? [cursor, match + 1] : [match, cursor + 1];
    }
    default:
      return undefined;
  }
}

/** Index of the bracket matching the first bracket at or after `cursor` on its line, or undefined. */
export function matchingBracket(text: string, cursor: number): number | undefined {
  const pairs: Record<string, string> = { "(": ")", "[": "]", "{": "}", ")": "(", "]": "[", "}": "{" };
  const end = lineEndAt(text, cursor);
  let at = cursor;
  while (at < end && !(text[at]! in pairs)) at += 1;
  if (at >= end) return undefined;
  const open = text[at]!;
  const close = pairs[open]!;
  const forward = "([{".includes(open);
  let depth = 0;
  for (let index = at; index >= 0 && index < text.length; index += forward ? 1 : -1) {
    const char = text[index]!;
    if (char === open) depth += 1;
    else if (char === close) {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return undefined;
}

export function deleteLines(text: string, cursor: number, count: number): Edit & { removed: string } {
  const start = lineStartAt(text, cursor);
  let end = start;
  for (let line = 0; line < count && end <= text.length; line += 1) {
    const lineEnd = lineEndAt(text, end);
    end = lineEnd + 1;
    if (lineEnd >= text.length) break;
  }
  const removedRaw = text.slice(start, Math.min(end, text.length));
  const removed = removedRaw.endsWith("\n") ? removedRaw : `${removedRaw}\n`;
  let next = text.slice(0, start) + text.slice(Math.min(end, text.length));
  if (end > text.length && start > 0) next = next.slice(0, -1);
  return { text: next, cursor: Math.min(start, Math.max(0, next.length)), removed };
}


const BRACKET_PAIRS: Readonly<Record<string, readonly [string, string]>> = {
  "(": ["(", ")"],
  ")": ["(", ")"],
  b: ["(", ")"],
  "[": ["[", "]"],
  "]": ["[", "]"],
  "{": ["{", "}"],
  "}": ["{", "}"],
  B: ["{", "}"],
  "<": ["<", ">"],
  ">": ["<", ">"],
};
const QUOTES = new Set(['"', "'", "`"]);

/** Whether `object` names a Vim text object (`w`, `W`, a quote or a bracket). */
export function isTextObjectKey(object: string): boolean {
  return object === "w" || object === "W" || QUOTES.has(object) || object in BRACKET_PAIRS;
}

function runClass(text: string, index: number, big: boolean): CharClass {
  const base = classOf(text[index]);
  return big && base !== 0 ? 1 : base;
}

function wordObject(text: string, cursor: number, kind: "i" | "a", big: boolean): [number, number] | undefined {
  if (text.length === 0 || cursor >= text.length || text[cursor] === "\n") return undefined;
  const here = runClass(text, cursor, big);
  let start = cursor;
  let end = cursor + 1;
  while (start > 0 && text[start - 1] !== "\n" && runClass(text, start - 1, big) === here) start -= 1;
  while (end < text.length && text[end] !== "\n" && runClass(text, end, big) === here) end += 1;
  if (kind === "i") return [start, end];
  if (here === 0) {
    // `aw` on whitespace takes the whitespace and the word after it.
    let wordEnd = end;
    if (wordEnd < text.length && text[wordEnd] !== "\n") {
      const cls = runClass(text, wordEnd, big);
      while (wordEnd < text.length && text[wordEnd] !== "\n" && runClass(text, wordEnd, big) === cls) wordEnd += 1;
    }
    return [start, wordEnd];
  }
  let trailing = end;
  while (trailing < text.length && text[trailing] !== "\n" && classOf(text[trailing]) === 0) trailing += 1;
  if (trailing > end) return [start, trailing];
  let leading = start;
  while (leading > 0 && text[leading - 1] !== "\n" && classOf(text[leading - 1]) === 0) leading -= 1;
  return [leading, end];
}

function quoteObject(text: string, cursor: number, kind: "i" | "a", quote: string): [number, number] | undefined {
  const lineStart = lineStartAt(text, cursor);
  const lineEnd = lineEndAt(text, cursor);
  const positions: number[] = [];
  for (let index = lineStart; index < lineEnd; index += 1) {
    if (text[index] === quote && text[index - 1] !== "\\") positions.push(index);
  }
  for (let pair = 0; pair + 1 < positions.length; pair += 2) {
    const open = positions[pair]!;
    const close = positions[pair + 1]!;
    if (cursor > close) continue;
    if (kind === "i") return [open + 1, close];
    let end = close + 1;
    while (end < lineEnd && /[ \t]/u.test(text[end] ?? "")) end += 1;
    if (end > close + 1) return [open, end];
    let start = open;
    while (start > lineStart && /[ \t]/u.test(text[start - 1] ?? "")) start -= 1;
    return [start, close + 1];
  }
  return undefined;
}

function bracketObject(text: string, cursor: number, kind: "i" | "a", object: string): [number, number] | undefined {
  const pair = BRACKET_PAIRS[object];
  if (!pair) return undefined;
  const [open, close] = pair;
  let start = -1;
  if (text[cursor] === open) {
    start = cursor;
  } else {
    let depth = text[cursor] === close ? 1 : 0;
    for (let index = cursor - 1; index >= 0; index -= 1) {
      const char = text[index];
      if (char === close) depth += 1;
      else if (char === open) {
        if (depth === 0) {
          start = index;
          break;
        }
        depth -= 1;
      }
    }
  }
  if (start === -1) return undefined;
  let depth = 0;
  for (let index = start + 1; index < text.length; index += 1) {
    const char = text[index];
    if (char === open) depth += 1;
    else if (char === close) {
      if (depth === 0) return kind === "i" ? [start + 1, index] : [start, index + 1];
      depth -= 1;
    }
  }
  return undefined;
}

/**
 * The range of a text object (`iw`, `aw`, `iW`, `aW`, `i"`, `a'`, `i(`, `a{`, ...) around the
 * cursor, or undefined when there is none. Quotes are matched within the current line.
 */
export function textObjectRange(
  text: string,
  cursor: number,
  kind: "i" | "a",
  object: string,
): [number, number] | undefined {
  if (object === "w" || object === "W") return wordObject(text, cursor, kind, object === "W");
  if (QUOTES.has(object)) return quoteObject(text, cursor, kind, object);
  return bracketObject(text, cursor, kind, object);
}
