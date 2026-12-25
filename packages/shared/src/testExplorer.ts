// Source scan for the Test Explorer (specs/test-explorer.md, "Discovery"). It finds `describe`/
// `suite` and `it`/`test` calls whose name is a string literal and nests them by the call's
// parentheses. It never runs the code; tests with computed names appear after a run instead.
import type { TestExplorerItem } from "./debug-workbench.js";

const CALLEES: Record<string, "suite" | "test"> = { describe: "suite", suite: "suite", it: "test", test: "test" };
const MODIFIERS = new Set(["skip", "only", "todo"]);

/** Item id: `<file>::<outer name> › … › <name>`. */
export function testItemId(path: string, namePath: readonly string[]): string {
  return `${path}::${namePath.join(" › ")}`;
}

function isIdentifierChar(char: string | undefined): boolean {
  return char !== undefined && /[\w$]/u.test(char);
}

interface OpenCall {
  id: string;
  namePath: string[];
  /** Parenthesis depth inside the call's argument list. */
  depth: number;
}

/** Reads a string literal starting at `start` (a quote); returns its text and end, or null. */
function readStringLiteral(source: string, start: number): { text: string; end: number; computed: boolean } | null {
  const quote = source[start];
  if (quote !== '"' && quote !== "'" && quote !== "`") return null;
  let text = "";
  let computed = false;
  for (let index = start + 1; index < source.length; index += 1) {
    const char = source[index]!;
    if (char === "\\") {
      const next = source[index + 1];
      text += next === "n" ? "\n" : next === "t" ? "\t" : (next ?? "");
      index += 1;
      continue;
    }
    if (char === quote) return { text, end: index + 1, computed };
    if (quote === "`" && char === "$" && source[index + 1] === "{") computed = true;
    if (quote !== "`" && char === "\n") return null;
    text += char;
  }
  return null;
}

/** Skips a string, template or comment at `index`; returns the index after it, or -1 when none starts there. */
function skipNonCode(source: string, index: number): number {
  const char = source[index];
  if (char === "/" && source[index + 1] === "/") {
    const end = source.indexOf("\n", index);
    return end === -1 ? source.length : end;
  }
  if (char === "/" && source[index + 1] === "*") {
    const end = source.indexOf("*/", index + 2);
    return end === -1 ? source.length : end + 2;
  }
  if (char === '"' || char === "'" || char === "`") {
    const literal = readStringLiteral(source, index);
    if (literal) return literal.end;
    const lineEnd = source.indexOf("\n", index);
    return lineEnd === -1 ? source.length : lineEnd;
  }
  return -1;
}

function skipSpace(source: string, index: number): number {
  let position = index;
  for (;;) {
    while (position < source.length && /\s/u.test(source[position]!)) position += 1;
    if (source[position] === "/" && (source[position + 1] === "/" || source[position + 1] === "*")) {
      position = skipNonCode(source, position);
      continue;
    }
    return position;
  }
}

/**
 * Suites and tests of one file, in source order. `line` is 1-based. Items get status `idle`.
 */
export function scanTestSource(path: string, source: string, maxItems = 20_000): TestExplorerItem[] {
  const items: TestExplorerItem[] = [];
  const open: OpenCall[] = [];
  const lineStarts: number[] = [0];
  for (let index = 0; index < source.length; index += 1) if (source[index] === "\n") lineStarts.push(index + 1);
  const lineOf = (offset: number): number => {
    let low = 0;
    let high = lineStarts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (lineStarts[middle]! <= offset) low = middle;
      else high = middle - 1;
    }
    return low + 1;
  };
  let depth = 0;
  let index = 0;
  while (index < source.length && items.length < maxItems) {
    const skipped = skipNonCode(source, index);
    if (skipped !== -1) {
      index = skipped;
      continue;
    }
    const char = source[index]!;
    if (char === "(") {
      depth += 1;
      index += 1;
      continue;
    }
    if (char === ")") {
      depth -= 1;
      while (open.length > 0 && open[open.length - 1]!.depth > depth) open.pop();
      index += 1;
      continue;
    }
    if (!/[A-Za-z_$]/u.test(char) || isIdentifierChar(source[index - 1])) {
      index += 1;
      continue;
    }
    let end = index;
    while (isIdentifierChar(source[end])) end += 1;
    const word = source.slice(index, end);
    const kind = CALLEES[word];
    // `x.test(` is a node:test subtest (`t.test`) only inside another test; other member calls are not tests.
    const memberAccess = source[index - 1] === ".";
    if (!kind || (memberAccess && !(word === "test" && open.length > 0))) {
      index = end;
      continue;
    }
    let cursor = skipSpace(source, end);
    while (source[cursor] === ".") {
      const modifierStart = skipSpace(source, cursor + 1);
      let modifierEnd = modifierStart;
      while (isIdentifierChar(source[modifierEnd])) modifierEnd += 1;
      if (!MODIFIERS.has(source.slice(modifierStart, modifierEnd))) break;
      cursor = skipSpace(source, modifierEnd);
    }
    if (source[cursor] !== "(") {
      index = end;
      continue;
    }
    const nameStart = skipSpace(source, cursor + 1);
    const literal = readStringLiteral(source, nameStart);
    if (!literal || literal.computed) {
      index = end;
      continue;
    }
    const parent = open[open.length - 1];
    const label = literal.text;
    const namePath = [...(parent?.namePath ?? []), label];
    const id = testItemId(path, namePath);
    items.push({
      id,
      kind,
      label,
      namePath,
      path,
      line: lineOf(index),
      ...(parent ? { parentId: parent.id } : {}),
      status: "idle",
    });
    // Enter the argument list; the call's children are found until its closing parenthesis.
    depth += 1;
    open.push({ id, namePath, depth });
    index = literal.end;
  }
  return items;
}

/** True when the text imports or requires `node:test`. */
export function importsNodeTest(source: string): boolean {
  return /(?:from\s*|import\s*\(\s*|require\s*\(\s*|import\s+)["']node:test["']/u.test(source);
}
