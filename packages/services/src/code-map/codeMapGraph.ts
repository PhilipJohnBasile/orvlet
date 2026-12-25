// Code map graph (specs/code-map.md, "Graph and ranking"): import resolution, the reference graph,
// PageRank and the token-budgeted repository map. Pure functions over a stored index; no I/O.
import { posix } from "node:path";
import { ESTIMATED_TOKEN_CHAR_DIVISOR } from "@orvlet/shared";
import { ancestorsOf, type StoredCodeDefinition, type StoredCodeFile } from "./codeMapModel.js";

const DAMPING = 0.85;
const MAX_ITERATIONS = 100;
const TOLERANCE = 1e-6;
const MAX_MAP_CANDIDATES = 5_000;
const GENERIC_DEFINER_COUNT = 5;

export function estimateCodeMapTokens(text: string): number {
  return Math.ceil(text.length / ESTIMATED_TOKEN_CHAR_DIVISOR);
}

// ---------------------------------------------------------------------------------------------
// Import resolution (at index time)
// ---------------------------------------------------------------------------------------------

const SCRIPT_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
const RUNTIME_EXTENSION = /\.(?:js|jsx|mjs|cjs)$/u;

function scriptCandidates(base: string): string[] {
  const candidates = [base];
  const stem = base.replace(RUNTIME_EXTENSION, "");
  for (const extension of SCRIPT_EXTENSIONS) candidates.push(`${stem}${extension}`);
  for (const extension of SCRIPT_EXTENSIONS) candidates.push(`${base}/index${extension}`);
  return candidates;
}

/** Sets `resolved` on every import that names an indexed file. */
export function resolveCodeImports(files: StoredCodeFile[]): void {
  const paths = new Set(files.map((file) => file.path));
  // Python modules by path suffix: "a/b.py" and "a/b/__init__.py" for `import a.b`.
  const pythonBySuffix = new Map<string, string>();
  for (const file of files) {
    if (file.language !== "python") continue;
    const segments = file.path.split("/");
    for (let start = segments.length - 1; start >= 0 && segments.length - start <= 8; start -= 1) {
      const suffix = segments.slice(start).join("/");
      const existing = pythonBySuffix.get(suffix);
      if (!existing || file.path.length < existing.length) pythonBySuffix.set(suffix, file.path);
    }
  }
  for (const file of files) {
    const directory = posix.dirname(file.path);
    for (const entry of file.imports) {
      delete entry.resolved;
      const specifier = entry.specifier;
      if (file.language === "python") {
        const dots = /^\.*/u.exec(specifier)![0].length;
        const rest = specifier.slice(dots).split(".").filter(Boolean).join("/");
        if (dots > 0) {
          let base = directory === "." ? "" : directory;
          for (let level = 1; level < dots; level += 1) base = posix.dirname(base) === "." ? "" : posix.dirname(base);
          const stem = [base, rest].filter(Boolean).join("/");
          const candidates = rest ? [`${stem}.py`, `${stem}.pyi`, `${stem}/__init__.py`] : [`${stem ? `${stem}/` : ""}__init__.py`];
          entry.resolved = candidates.find((candidate) => paths.has(candidate));
        } else if (rest) {
          entry.resolved = pythonBySuffix.get(`${rest}.py`) ?? pythonBySuffix.get(`${rest}/__init__.py`);
        }
      } else if (specifier.startsWith("./") || specifier.startsWith("../") || specifier === "." || specifier === "..") {
        const base = posix.normalize(posix.join(directory, specifier));
        entry.resolved = scriptCandidates(base).find((candidate) => candidate !== file.path && paths.has(candidate));
      }
      if (entry.resolved === undefined) delete entry.resolved;
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Graph and PageRank
// ---------------------------------------------------------------------------------------------

export interface CodeGraphFocus {
  focusFiles?: readonly string[];
  focusSymbols?: readonly string[];
}

export interface CodeGraph {
  files: readonly StoredCodeFile[];
  /**
   * Files defining each reference key: a bare name for exported top-level definitions, `.name` for
   * methods and other members (referenced by member calls).
   */
  definers: Map<string, number[]>;
  /** For each file: target file → name → weight ("" for import edges). */
  contributions: Map<number, Map<string, number>>[];
  /** Total outgoing weight per file. */
  outWeight: Float64Array;
}

/**
 * Globals of the JavaScript and Python runtimes: a project method or function with the same name
 * would otherwise collect every use of the builtin.
 */
const RUNTIME_GLOBALS = new Set(
  (
    "setTimeout clearTimeout setInterval clearInterval setImmediate queueMicrotask structuredClone console JSON Math " +
    "Promise Error TypeError RangeError Map Set WeakMap WeakSet Array Object String Number Boolean Symbol BigInt Date " +
    "RegExp Buffer URL URLSearchParams AbortController AbortSignal TextEncoder TextDecoder fetch require process " +
    "globalThis parseInt parseFloat isNaN encodeURIComponent decodeURIComponent then catch finally push pop map " +
    "filter reduce forEach find some every includes join split slice splice replace trim toString valueOf keys values " +
    "entries get set has delete add clear resolve reject emit on off once dispose parse stringify log warn error info debug " +
    "test exec match len print str int float dict list " +
    "tuple range open isinstance super self cls append extend items update format"
  ).split(" "),
);
/** Names used by more than this share of the files are damped in proportion (like an inverse document frequency). */
const COMMON_NAME_FILE_SHARE = 0.1;

/** A name that is unlikely to collide by chance: long with a camelCase, snake_case or kebab boundary. */
function isSpecificName(name: string): boolean {
  return name.length >= 8 && (/[a-z][A-Z]/u.test(name) || name.includes("_") || name.includes("-"));
}

/** The reference key a definition answers to, or undefined when other files cannot name it. */
export function definitionKey(definition: StoredCodeDefinition): string | undefined {
  if (definition.parent !== undefined) return `.${definition.name}`;
  return definition.exported ? definition.name : undefined;
}

/** Files defining `name` as a top-level definition or as a member. */
export function definersOf(graph: CodeGraph, name: string): number[] {
  return [...new Set([...(graph.definers.get(name) ?? []), ...(graph.definers.get(`.${name}`) ?? [])])];
}

export function buildCodeGraph(files: readonly StoredCodeFile[], focus: CodeGraphFocus = {}): CodeGraph {
  const definers = new Map<string, number[]>();
  files.forEach((file, index) => {
    const seen = new Set<string>();
    for (const definition of file.definitions) {
      const key = definitionKey(definition);
      if (key === undefined || seen.has(key)) continue;
      seen.add(key);
      const list = definers.get(key);
      if (list) list.push(index);
      else definers.set(key, [index]);
    }
  });
  const focusSymbols = new Set(focus.focusSymbols ?? []);
  const indexByPath = new Map(files.map((file, index) => [file.path, index]));
  const referencingFiles = new Map<string, number>();
  for (const file of files) {
    for (const name of Object.keys(file.references)) {
      if (definers.has(name)) referencingFiles.set(name, (referencingFiles.get(name) ?? 0) + 1);
    }
  }
  const commonThreshold = Math.max(20, files.length * COMMON_NAME_FILE_SHARE);
  const contributions: Map<number, Map<string, number>>[] = files.map(() => new Map());
  const outWeight = new Float64Array(files.length);
  const add = (from: number, to: number, name: string, weight: number): void => {
    let byName = contributions[from]!.get(to);
    if (!byName) {
      byName = new Map();
      contributions[from]!.set(to, byName);
    }
    byName.set(name, (byName.get(name) ?? 0) + weight);
    outWeight[from] = outWeight[from]! + weight;
  };
  files.forEach((file, from) => {
    for (const [key, count] of Object.entries(file.references)) {
      const targets = definers.get(key);
      if (!targets) continue;
      const name = key.startsWith(".") ? key.slice(1) : key;
      let multiplier = 1;
      if (focusSymbols.has(name)) multiplier *= 10;
      if (isSpecificName(name)) multiplier *= 10;
      if (name.startsWith("_")) multiplier *= 0.1;
      if (targets.length > GENERIC_DEFINER_COUNT) multiplier *= 0.1;
      if (RUNTIME_GLOBALS.has(name)) multiplier *= 0.05;
      const users = referencingFiles.get(key) ?? 0;
      if (users > commonThreshold && !focusSymbols.has(name)) multiplier *= commonThreshold / users;
      const weight = Math.sqrt(count) * multiplier;
      for (const to of targets) if (to !== from) add(from, to, key, weight);
    }
    for (const entry of file.imports) {
      const to = entry.resolved ? indexByPath.get(entry.resolved) : undefined;
      if (to !== undefined && to !== from) add(from, to, "", 1);
    }
  });
  return { files, definers, contributions, outWeight };
}

/** Files matched by a focus path: the exact relative path or a unique path suffix. */
export function matchFocusFiles(files: readonly StoredCodeFile[], focusFiles: readonly string[], root?: string): number[] {
  const matched = new Set<number>();
  for (const raw of focusFiles) {
    let wanted = raw.trim().replaceAll("\\", "/");
    if (root && wanted.startsWith(`${root.replaceAll("\\", "/").replace(/\/$/u, "")}/`)) {
      wanted = wanted.slice(root.replaceAll("\\", "/").replace(/\/$/u, "").length + 1);
    }
    wanted = wanted.replace(/^\.\//u, "");
    const exact = files.findIndex((file) => file.path === wanted);
    if (exact >= 0) {
      matched.add(exact);
      continue;
    }
    files.forEach((file, index) => {
      if (file.path.endsWith(`/${wanted}`)) matched.add(index);
    });
  }
  return [...matched];
}

export function personalizationFor(graph: CodeGraph, focus: CodeGraphFocus, root?: string): Float64Array {
  const count = graph.files.length;
  const vector = new Float64Array(count);
  const focused = new Set(matchFocusFiles(graph.files, focus.focusFiles ?? [], root));
  for (const symbol of focus.focusSymbols ?? []) for (const index of definersOf(graph, symbol)) focused.add(index);
  if (count === 0) return vector;
  vector.fill(1 / count);
  if (focused.size > 0) for (const index of focused) vector[index] = vector[index]! + 100 / focused.size;
  const total = vector.reduce((sum, value) => sum + value, 0);
  for (let index = 0; index < count; index += 1) vector[index] = vector[index]! / total;
  return vector;
}

export function pageRank(graph: CodeGraph, personalization: Float64Array): Float64Array {
  const count = graph.files.length;
  let rank = Float64Array.from(personalization);
  for (let iteration = 0; iteration < MAX_ITERATIONS; iteration += 1) {
    const next = new Float64Array(count);
    let dangling = 0;
    for (let from = 0; from < count; from += 1) {
      const out = graph.outWeight[from]!;
      if (out <= 0) {
        dangling += rank[from]!;
        continue;
      }
      for (const [to, byName] of graph.contributions[from]!) {
        let weight = 0;
        for (const value of byName.values()) weight += value;
        next[to] = next[to]! + (DAMPING * rank[from]! * weight) / out;
      }
    }
    let change = 0;
    for (let index = 0; index < count; index += 1) {
      next[index] = next[index]! + (1 - DAMPING) * personalization[index]! + DAMPING * dangling * personalization[index]!;
      change += Math.abs(next[index]! - rank[index]!);
    }
    rank = next;
    if (change < TOLERANCE) break;
  }
  return rank;
}

export interface RankedDefinition {
  file: number;
  definition: number;
  rank: number;
}

/** Definitions ordered by the rank their referencing files pass to them (Aider's repo map ranking). */
export function rankDefinitions(graph: CodeGraph, fileRank: Float64Array): RankedDefinition[] {
  const scores = new Map<string, number>();
  const credit = (file: number, definition: number, value: number): void => {
    const key = `${file}:${definition}`;
    scores.set(key, (scores.get(key) ?? 0) + value);
  };
  graph.files.forEach((file, index) => {
    const own = fileRank[index]! * 0.01;
    if (file.definitions.length > 0) file.definitions.forEach((_, definition) => credit(index, definition, own / file.definitions.length));
  });
  graph.contributions.forEach((targets, from) => {
    const out = graph.outWeight[from]!;
    if (out <= 0) return;
    for (const [to, byName] of targets) {
      const definitions = graph.files[to]!.definitions;
      for (const [key, weight] of byName) {
        if (!key) continue;
        const matches: number[] = [];
        definitions.forEach((definition, position) => {
          if (definitionKey(definition) === key) matches.push(position);
        });
        const share = (fileRank[from]! * weight) / out / Math.max(1, matches.length);
        for (const position of matches) credit(to, position, share);
      }
    }
  });
  return [...scores.entries()]
    .map(([key, rank]) => {
      const [file, definition] = key.split(":").map(Number) as [number, number];
      return { file, definition, rank };
    })
    .sort((left, right) => right.rank - left.rank || left.file - right.file || left.definition - right.definition);
}

// ---------------------------------------------------------------------------------------------
// Token-budgeted repository map
// ---------------------------------------------------------------------------------------------

function renderSelection(files: readonly StoredCodeFile[], selection: readonly RankedDefinition[]): string {
  const byFile = new Map<number, Set<number>>();
  for (const entry of selection) {
    let set = byFile.get(entry.file);
    if (!set) {
      set = new Set();
      byFile.set(entry.file, set);
    }
    set.add(entry.definition);
    for (const ancestor of ancestorsOf(files[entry.file]!, entry.definition)) set.add(ancestor);
  }
  const blocks: string[] = [];
  for (const [fileIndex, definitionSet] of byFile) {
    const file = files[fileIndex]!;
    const shown = [...definitionSet].sort((left, right) => file.definitions[left]!.line - file.definitions[right]!.line);
    const lines = [`${file.path}:`];
    let previousLine = 0;
    for (const position of shown) {
      const definition = file.definitions[position]!;
      if (definition.line > previousLine + 1) lines.push("⋮");
      const depth = ancestorsOf(file, position).length;
      lines.push(`│${"  ".repeat(depth)}${definition.signature}`);
      previousLine = definition.line;
    }
    lines.push("⋮");
    blocks.push(lines.join("\n"));
  }
  return blocks.join("\n");
}

export interface RepoMapRendering {
  text: string;
  tokens: number;
  files: number;
  definitions: number;
  truncated: boolean;
}

export function renderRepoMap(
  files: readonly StoredCodeFile[],
  ranked: readonly RankedDefinition[],
  budgetTokens: number,
): RepoMapRendering {
  const candidates = ranked.slice(0, MAX_MAP_CANDIDATES);
  let low = 0;
  let high = candidates.length;
  let best = "";
  let bestCount = 0;
  // The largest prefix of the ranking whose rendering fits the budget.
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const text = renderSelection(files, candidates.slice(0, middle));
    if (estimateCodeMapTokens(text) <= budgetTokens) {
      best = text;
      bestCount = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  const chosen = candidates.slice(0, bestCount);
  return {
    text: best,
    tokens: estimateCodeMapTokens(best),
    files: new Set(chosen.map((entry) => entry.file)).size,
    definitions: bestCount,
    truncated: bestCount < ranked.length,
  };
}
