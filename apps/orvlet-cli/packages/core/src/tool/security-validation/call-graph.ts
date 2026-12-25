// Static, name-based call graph for reachability tracing (specs/security-finding-validation.md,
// "Reachability"). Pure: the caller supplies file texts. A trace is a lead, never proof.

import type { SecurityReachability, SecurityReachabilityStep } from "@orvlet/contracts";

const JS_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", ".mts", ".cts"]);
const PY_EXTENSIONS = new Set([".py"]);
const KEYWORDS = new Set([
  "if", "for", "while", "switch", "catch", "return", "function", "typeof", "new", "await", "async", "yield",
  "else", "do", "try", "with", "delete", "void", "in", "of", "instanceof", "constructor", "super", "import",
  "export", "class", "def", "lambda", "print", "elif", "not", "and", "or", "except", "assert", "del", "pass",
]);

export interface FunctionDefinition {
  symbol: string;
  file: string;
  /** 1-based first and last line of the body. */
  startLine: number;
  endLine: number;
  calls: Set<string>;
}

export interface CallGraph {
  definitions: FunctionDefinition[];
  bySymbol: Map<string, FunctionDefinition[]>;
}

export function isTraceableFile(file: string): boolean {
  const dot = file.lastIndexOf(".");
  const extension = dot >= 0 ? file.slice(dot).toLowerCase() : "";
  return JS_EXTENSIONS.has(extension) || PY_EXTENSIONS.has(extension);
}

const JS_DEFINITION_PATTERNS: readonly RegExp[] = [
  /\bfunction\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/u,
  /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*(?::[^=]+)?=>|[A-Za-z_$][\w$]*\s*=>)/u,
  /^\s*(?:(?:public|private|protected|static|async|override|readonly)\s+)*([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*(?::[^{]+)?\{\s*$/u,
];

function definitionName(line: string): string | undefined {
  for (const pattern of JS_DEFINITION_PATTERNS) {
    const match = pattern.exec(line);
    if (match?.[1] && !KEYWORDS.has(match[1])) return match[1];
  }
  return undefined;
}

/** Drops string literal contents and line comments so braces and calls inside them do not count. */
function codeOnly(line: string, python: boolean): string {
  let out = "";
  let quote: string | undefined;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]!;
    if (quote) {
      if (char === "\\") index += 1;
      else if (char === quote) {
        quote = undefined;
        out += char;
      }
      continue;
    }
    if (char === '"' || char === "'" || char === "`") {
      quote = char;
      out += char;
      continue;
    }
    if (python ? char === "#" : char === "/" && line[index + 1] === "/") break;
    out += char;
  }
  return out;
}

function callsIn(code: string, self: string | undefined): string[] {
  const names: string[] = [];
  for (const match of code.matchAll(/([A-Za-z_$][\w$]*)\s*\(/gu)) {
    const name = match[1]!;
    if (KEYWORDS.has(name) || name === self) continue;
    names.push(name);
  }
  return names;
}

function javascriptDefinitions(file: string, lines: readonly string[]): FunctionDefinition[] {
  const code = lines.map((line) => codeOnly(line, false));
  const definitions: FunctionDefinition[] = [];
  for (let index = 0; index < code.length; index += 1) {
    const symbol = definitionName(code[index]!);
    if (!symbol) continue;
    // The body ends at the brace matching the first `{` at or after the definition line; an
    // expression-bodied arrow function ends at the first line with no open brace.
    let depth = 0;
    let opened = false;
    let end = index;
    for (let cursor = index; cursor < code.length; cursor += 1) {
      for (const char of code[cursor]!) {
        if (char === "{") {
          depth += 1;
          opened = true;
        } else if (char === "}") depth -= 1;
      }
      end = cursor;
      if ((opened && depth <= 0) || (!opened && cursor > index + 2)) break;
      if (!opened && /;\s*$/u.test(code[cursor]!)) break;
    }
    const calls = new Set<string>();
    for (let cursor = index; cursor <= end; cursor += 1) {
      const text = cursor === index ? code[cursor]!.slice(code[cursor]!.indexOf(symbol) + symbol.length) : code[cursor]!;
      for (const call of callsIn(text, symbol)) calls.add(call);
    }
    definitions.push({ symbol, file, startLine: index + 1, endLine: end + 1, calls });
  }
  return definitions;
}

function pythonDefinitions(file: string, lines: readonly string[]): FunctionDefinition[] {
  const code = lines.map((line) => codeOnly(line, true));
  const definitions: FunctionDefinition[] = [];
  for (let index = 0; index < code.length; index += 1) {
    const match = /^(\s*)(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/u.exec(code[index]!);
    if (!match) continue;
    const indent = match[1]!.length;
    const symbol = match[2]!;
    let end = index;
    for (let cursor = index + 1; cursor < code.length; cursor += 1) {
      const text = code[cursor]!;
      if (text.trim() === "") continue;
      if (text.length - text.trimStart().length <= indent) break;
      end = cursor;
    }
    const calls = new Set<string>();
    for (let cursor = index + 1; cursor <= end; cursor += 1) for (const call of callsIn(code[cursor]!, undefined)) calls.add(call);
    definitions.push({ symbol, file, startLine: index + 1, endLine: end + 1, calls });
  }
  return definitions;
}

export function buildCallGraph(files: ReadonlyArray<{ file: string; content: string }>): CallGraph {
  const definitions: FunctionDefinition[] = [];
  for (const { file, content } of files) {
    const lines = content.split(/\r?\n/u);
    definitions.push(...(file.toLowerCase().endsWith(".py") ? pythonDefinitions(file, lines) : javascriptDefinitions(file, lines)));
  }
  const bySymbol = new Map<string, FunctionDefinition[]>();
  for (const definition of definitions) {
    const list = bySymbol.get(definition.symbol) ?? [];
    list.push(definition);
    bySymbol.set(definition.symbol, list);
  }
  return { definitions, bySymbol };
}

export function findDefinition(graph: CallGraph, file: string, symbol: string): FunctionDefinition | undefined {
  return graph.bySymbol.get(symbol)?.find((definition) => definition.file === file);
}

/** The innermost function whose body holds the line. */
export function definitionAt(graph: CallGraph, file: string, line: number): FunctionDefinition | undefined {
  let best: FunctionDefinition | undefined;
  for (const definition of graph.definitions) {
    if (definition.file !== file || line < definition.startLine || line > definition.endLine) continue;
    if (!best || definition.endLine - definition.startLine < best.endLine - best.startLine) best = definition;
  }
  return best;
}

function step(definition: FunctionDefinition): SecurityReachabilityStep {
  return { symbol: definition.symbol, file: definition.file, line: definition.startLine };
}

/** Shortest call chain from `from` to `to` (breadth first; a name resolves to every definition of it). */
export function traceReachability(graph: CallGraph, from: FunctionDefinition, to: FunctionDefinition): SecurityReachability {
  const key = (definition: FunctionDefinition) => `${definition.file}\0${definition.startLine}`;
  const previous = new Map<string, FunctionDefinition | null>([[key(from), null]]);
  const queue: FunctionDefinition[] = [from];
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (key(current) === key(to)) {
      const path: SecurityReachabilityStep[] = [];
      for (let cursor: FunctionDefinition | null | undefined = current; cursor; cursor = previous.get(key(cursor))) path.unshift(step(cursor));
      return { status: "reachable", path: path.slice(0, 200) };
    }
    for (const call of current.calls) {
      for (const next of graph.bySymbol.get(call) ?? []) {
        if (previous.has(key(next))) continue;
        previous.set(key(next), current);
        queue.push(next);
      }
    }
  }
  return {
    status: "unreachable",
    path: [],
    reason: `No call chain from ${from.symbol} (${from.file}) to ${to.symbol} (${to.file}) in the static call graph. Calls through callbacks, dynamic dispatch or renamed imports are not modeled, so this does not prove the code is unreachable.`,
  };
}
