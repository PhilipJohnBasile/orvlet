// Code map navigation (specs/code-map.md, "Symbols, outline, slices and dependencies" and
// "Architecture diagram"). Pure functions over a stored index and its graph; no I/O.
import { ancestorsOf, qualifiedName, type StoredCodeDefinition, type StoredCodeFile } from "./codeMapModel.js";
import { definersOf, type CodeGraph } from "./codeMapGraph.js";

const ARCHITECTURE_MAX_MODULES = 30;
const ARCHITECTURE_MAX_EDGES = 60;

// ---------------------------------------------------------------------------------------------
// Symbols and outline
// ---------------------------------------------------------------------------------------------

/** Higher is better; undefined when the query is not even a subsequence. */
export function fuzzySymbolScore(query: string, name: string, qualified: string): number | undefined {
  const wanted = query.trim();
  if (!wanted) return undefined;
  const lowerWanted = wanted.toLowerCase();
  if (name === wanted || qualified === wanted) return 1_000;
  const lowerName = name.toLowerCase();
  const lowerQualified = qualified.toLowerCase();
  if (lowerName === lowerWanted || lowerQualified === lowerWanted) return 900;
  if (lowerName.startsWith(lowerWanted)) return 700 - Math.min(100, name.length - wanted.length);
  const at = lowerQualified.indexOf(lowerWanted);
  if (at >= 0) return 500 - Math.min(100, at);
  // fzf-style subsequence: consecutive characters and word starts score higher, gaps lower.
  let score = 100;
  let position = 0;
  let previous = -2;
  for (const character of lowerWanted) {
    const found = lowerQualified.indexOf(character, position);
    if (found < 0) return undefined;
    if (found === previous + 1) score += 5;
    const before = qualified[found - 1];
    if (found === 0 || before === "." || before === "_" || (before && /[a-z]/u.test(before) && /[A-Z]/u.test(qualified[found]!))) {
      score += 10;
    }
    score -= Math.min(10, found - position);
    previous = found;
    position = found + 1;
  }
  return Math.max(1, score);
}

export interface SymbolMatch {
  file: number;
  definition: number;
  qualified: string;
  score: number;
}

export function findSymbols(
  files: readonly StoredCodeFile[],
  query: string,
  limit: number,
  rankOf?: (file: number, definition: number) => number,
): SymbolMatch[] {
  const matches: SymbolMatch[] = [];
  files.forEach((file, fileIndex) => {
    file.definitions.forEach((definition, position) => {
      const qualified = qualifiedName(file, position);
      const score = fuzzySymbolScore(query, definition.name, qualified);
      if (score !== undefined) matches.push({ file: fileIndex, definition: position, qualified, score });
    });
  });
  const rank = rankOf ?? (() => 0);
  return matches
    .sort(
      (left, right) =>
        right.score - left.score ||
        rank(right.file, right.definition) - rank(left.file, left.definition) ||
        left.qualified.localeCompare(right.qualified),
    )
    .slice(0, limit);
}

function lineRange(definition: Pick<StoredCodeDefinition, "line" | "endLine">): string {
  return definition.line === definition.endLine ? `line ${definition.line}` : `lines ${definition.line}–${definition.endLine}`;
}

export function renderSymbolMatches(files: readonly StoredCodeFile[], matches: readonly SymbolMatch[]): string {
  return matches
    .map((match) => {
      const file = files[match.file]!;
      const definition = file.definitions[match.definition]!;
      return `${definition.kind} ${match.qualified} — ${file.path}, ${lineRange(definition)}\n    ${definition.signature}`;
    })
    .join("\n");
}

export function renderOutline(file: StoredCodeFile): string {
  const lines = [`${file.path} (${file.language}, ${file.definitions.length} definitions):`];
  file.definitions.forEach((definition, position) => {
    const depth = ancestorsOf(file, position).length;
    lines.push(`${"  ".repeat(depth + 1)}${definition.kind} ${definition.name} (${lineRange(definition)}): ${definition.signature}`);
  });
  return lines.join("\n");
}

// ---------------------------------------------------------------------------------------------
// Scope-aware slice
// ---------------------------------------------------------------------------------------------

const SLICE_MAX_LINES = 200;
const SLICE_HEAD_LINES = 100;
const SLICE_TAIL_LINES = 50;
const SLICE_CONTEXT_LINES = 20;
const SLICE_MAX_IMPORT_LINES = 40;

function numbered(lineNumber: number, text: string): string {
  return `${String(lineNumber).padStart(6)}  ${text}`;
}

/** The innermost definition containing `line`, if any. */
export function innermostDefinition(file: StoredCodeFile, line: number): number | undefined {
  let best: number | undefined;
  file.definitions.forEach((definition, position) => {
    if (definition.line > line || definition.endLine < line) return;
    const current = best === undefined ? undefined : file.definitions[best]!;
    if (!current || definition.endLine - definition.line <= current.endLine - current.line) best = position;
  });
  return best;
}

export function renderScopeSlice(file: StoredCodeFile, text: string, line: number): string {
  const lines = text.replace(/\r\n?/gu, "\n").split("\n");
  const output = [`${file.path}, line ${line}:`];
  const importPattern =
    file.language === "python"
      ? /^\s*(?:import|from)\s/u
      : file.language === "rust"
        ? /^\s*(?:pub(?:\([^)]*\))?\s+)?use\s/u
        : file.language === "java"
          ? /^\s*import\s/u
          : /^\s*(?:import\b|export\s+(?:\*|\{[^}]*\})\s+from\b)/u;
  const imports: string[] = [];
  for (let index = 0; index < Math.min(lines.length, 400) && imports.length < SLICE_MAX_IMPORT_LINES; index += 1) {
    if (importPattern.test(lines[index]!)) imports.push(numbered(index + 1, lines[index]!));
  }
  if (imports.length > 0) output.push(...imports, "⋮");
  const target = innermostDefinition(file, line);
  if (target === undefined) {
    const start = Math.max(1, line - SLICE_CONTEXT_LINES);
    const end = Math.min(lines.length, line + SLICE_CONTEXT_LINES);
    for (let current = start; current <= end; current += 1) output.push(numbered(current, lines[current - 1] ?? ""));
    return output.join("\n");
  }
  for (const ancestor of ancestorsOf(file, target)) {
    const definition = file.definitions[ancestor]!;
    output.push(numbered(definition.line, lines[definition.line - 1] ?? definition.signature), "⋮");
  }
  const definition = file.definitions[target]!;
  const start = definition.line;
  const end = Math.min(definition.endLine, lines.length);
  const span = end - start + 1;
  if (span <= SLICE_MAX_LINES) {
    for (let current = start; current <= end; current += 1) output.push(numbered(current, lines[current - 1] ?? ""));
  } else {
    for (let current = start; current < start + SLICE_HEAD_LINES; current += 1) output.push(numbered(current, lines[current - 1] ?? ""));
    output.push(`⋮ (${span - SLICE_HEAD_LINES - SLICE_TAIL_LINES} lines not shown)`);
    for (let current = end - SLICE_TAIL_LINES + 1; current <= end; current += 1) output.push(numbered(current, lines[current - 1] ?? ""));
  }
  return output.join("\n");
}

// ---------------------------------------------------------------------------------------------
// Dependencies
// ---------------------------------------------------------------------------------------------

function definitionLabel(files: readonly StoredCodeFile[], fileIndex: number, position: number): string {
  const file = files[fileIndex]!;
  const definition = file.definitions[position]!;
  return `${definition.kind} ${qualifiedName(file, position)} — ${file.path}, ${lineRange(definition)}`;
}

/** Definitions of `name`, preferring the same file, then files imported by `fromFile`. */
function resolveCallTargets(graph: CodeGraph, fromFile: number, name: string): [number, number][] {
  const files = graph.files;
  const found: [number, number][] = [];
  const local = files[fromFile]!.definitions.findIndex((definition) => definition.name === name);
  if (local >= 0) return [[fromFile, local]];
  const imported = new Set(files[fromFile]!.imports.map((entry) => entry.resolved).filter(Boolean));
  const definers = definersOf(graph, name);
  const ordered = [...definers].sort((left, right) => Number(imported.has(files[right]!.path)) - Number(imported.has(files[left]!.path)));
  for (const fileIndex of ordered.slice(0, 3)) {
    const position = files[fileIndex]!.definitions.findIndex((definition) => definition.name === name);
    if (position >= 0) found.push([fileIndex, position]);
  }
  return found;
}

function isWithin(file: StoredCodeFile, inner: number, outer: number): boolean {
  let current: number | undefined = inner;
  let guard = 0;
  while (current !== undefined && guard < 64) {
    if (current === outer) return true;
    current = file.definitions[current]?.parent;
    guard += 1;
  }
  return false;
}

export function renderSymbolDependencies(graph: CodeGraph, symbol: string, limit: number): string | undefined {
  const files = graph.files;
  const wanted = symbol.trim();
  const targets: [number, number][] = [];
  files.forEach((file, fileIndex) => {
    file.definitions.forEach((definition, position) => {
      if (definition.name === wanted || qualifiedName(file, position) === wanted) targets.push([fileIndex, position]);
    });
  });
  if (targets.length === 0) return undefined;
  const name = files[targets[0]![0]]!.definitions[targets[0]![1]]!.name;
  const sections: string[] = [];
  sections.push(`Definitions of ${wanted}:`, ...targets.slice(0, limit).map(([file, position]) => `  ${definitionLabel(files, file, position)}`));

  const callees = new Map<string, string>();
  for (const [fileIndex, position] of targets.slice(0, 5)) {
    const file = files[fileIndex]!;
    for (const [caller, called] of file.calls) {
      if (caller < 0 || !isWithin(file, caller, position) || callees.has(called)) continue;
      const resolved = resolveCallTargets(graph, fileIndex, called);
      if (resolved.length > 0) callees.set(called, resolved.map(([target, at]) => definitionLabel(files, target, at)).join("; "));
    }
  }
  sections.push(`Calls (${callees.size}):`, ...[...callees.values()].slice(0, limit).map((label) => `  ${label}`));

  const callers: string[] = [];
  files.forEach((file, fileIndex) => {
    for (const [caller, called] of file.calls) {
      if (called !== name) continue;
      const resolved = resolveCallTargets(graph, fileIndex, called);
      if (!resolved.some(([target, at]) => targets.some(([file2, position]) => file2 === target && position === at))) continue;
      callers.push(caller < 0 ? `module code — ${file.path}` : definitionLabel(files, fileIndex, caller));
    }
  });
  sections.push(`Called by (${callers.length}):`, ...callers.slice(0, limit).map((label) => `  ${label}`));

  const referencedBy = files
    .map((file, fileIndex) => ({ file, fileIndex, count: (file.references[name] ?? 0) + (file.references[`.${name}`] ?? 0) }))
    .filter((entry) => entry.count > 0 && !targets.some(([file]) => file === entry.fileIndex))
    .sort((left, right) => right.count - left.count);
  sections.push(
    `Referenced in ${referencedBy.length} other files:`,
    ...referencedBy.slice(0, limit).map((entry) => `  ${entry.file.path} (${entry.count})`),
  );
  return sections.join("\n");
}

export interface SymbolRelation {
  kind: "calls" | "calledBy";
  file: number;
  /** Definition index, or -1 for module code. */
  definition: number;
}

/**
 * Structured calls and callers of one definition (the data behind `renderSymbolDependencies`), for
 * task context packets. Each list holds at most `limit` entries, deduplicated.
 */
export function collectSymbolRelations(graph: CodeGraph, fileIndex: number, position: number, limit: number): SymbolRelation[] {
  const files = graph.files;
  const file = files[fileIndex]!;
  const name = file.definitions[position]!.name;
  const relations: SymbolRelation[] = [];
  const seen = new Set<string>();
  const push = (relation: SymbolRelation): void => {
    const key = `${relation.kind}:${relation.file}:${relation.definition}`;
    if (seen.has(key)) return;
    seen.add(key);
    relations.push(relation);
  };
  let calls = 0;
  const called = new Set<string>();
  for (const [caller, calledName] of file.calls) {
    if (calls >= limit) break;
    if (caller < 0 || !isWithin(file, caller, position) || called.has(calledName)) continue;
    called.add(calledName);
    for (const [target, at] of resolveCallTargets(graph, fileIndex, calledName)) {
      if (target === fileIndex && at === position) continue;
      push({ kind: "calls", file: target, definition: at });
      calls += 1;
    }
  }
  let callers = 0;
  files.forEach((other, otherIndex) => {
    for (const [caller, calledName] of other.calls) {
      if (callers >= limit || calledName !== name) continue;
      const resolved = resolveCallTargets(graph, otherIndex, calledName);
      if (!resolved.some(([target, at]) => target === fileIndex && at === position)) continue;
      push({ kind: "calledBy", file: otherIndex, definition: caller });
      callers += 1;
    }
  });
  return relations;
}

export function renderFileDependencies(graph: CodeGraph, fileIndex: number, limit: number): string {
  const files = graph.files;
  const file = files[fileIndex]!;
  const edgeWeight = (from: number, to: number): number => {
    let total = 0;
    for (const value of graph.contributions[from]!.get(to)?.values() ?? []) total += value;
    return total;
  };
  const outgoing = [...graph.contributions[fileIndex]!.keys()]
    .map((to) => ({ to, weight: edgeWeight(fileIndex, to) }))
    .sort((left, right) => right.weight - left.weight);
  const incoming: { from: number; weight: number }[] = [];
  graph.contributions.forEach((targets, from) => {
    if (targets.has(fileIndex)) incoming.push({ from, weight: edgeWeight(from, fileIndex) });
  });
  incoming.sort((left, right) => right.weight - left.weight);
  const imports = file.imports.map((entry) => `  ${entry.specifier}${entry.resolved ? ` → ${entry.resolved}` : " (not in this project)"}`);
  const importedBy = files
    .filter((other) => other.imports.some((entry) => entry.resolved === file.path))
    .map((other) => `  ${other.path}`);
  return [
    `${file.path}`,
    `Imports (${imports.length}):`,
    ...imports.slice(0, limit),
    `Imported by (${importedBy.length}):`,
    ...importedBy.slice(0, limit),
    `Depends on (by references and imports, ${outgoing.length} files):`,
    ...outgoing.slice(0, limit).map((entry) => `  ${files[entry.to]!.path} (weight ${entry.weight.toFixed(1)})`),
    `Used by (${incoming.length} files):`,
    ...incoming.slice(0, limit).map((entry) => `  ${files[entry.from]!.path} (weight ${entry.weight.toFixed(1)})`),
  ].join("\n");
}

// ---------------------------------------------------------------------------------------------
// Architecture diagram
// ---------------------------------------------------------------------------------------------

function moduleOf(path: string, depth: number): string {
  const segments = path.split("/");
  segments.pop();
  if (segments.length === 0) return "(root)";
  return segments.slice(0, depth).join("/");
}

function mermaidLabel(text: string): string {
  return text.replaceAll('"', "#quot;").replace(/[\r\n]+/gu, " ");
}

export interface ArchitectureDiagram {
  mermaid: string;
  modules: number;
  edges: number;
  depth: number;
}

export function buildArchitectureDiagram(graph: CodeGraph): ArchitectureDiagram {
  const files = graph.files;
  let depth = 1;
  for (let candidate = 3; candidate >= 1; candidate -= 1) {
    const modules = new Set(files.map((file) => moduleOf(file.path, candidate)));
    if (modules.size <= ARCHITECTURE_MAX_MODULES) {
      depth = candidate;
      break;
    }
  }
  const moduleNames = files.map((file) => moduleOf(file.path, depth));
  const counts = new Map<string, number>();
  for (const name of moduleNames) counts.set(name, (counts.get(name) ?? 0) + 1);
  // Beyond the limit, the smallest modules are left out of the drawing.
  const kept = [...counts.entries()]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .slice(0, ARCHITECTURE_MAX_MODULES)
    .map(([name]) => name)
    .sort((left, right) => left.localeCompare(right));
  const ids = new Map(kept.map((name, index) => [name, `m${index}`]));
  const weights = new Map<string, number>();
  graph.contributions.forEach((targets, from) => {
    const source = moduleNames[from]!;
    for (const [to, byName] of targets) {
      const target = moduleNames[to]!;
      if (source === target || !ids.has(source) || !ids.has(target)) continue;
      let weight = 0;
      for (const value of byName.values()) weight += value;
      const key = `${source}\u0000${target}`;
      weights.set(key, (weights.get(key) ?? 0) + weight);
    }
  });
  const edges = [...weights.entries()].sort((left, right) => right[1] - left[1]).slice(0, ARCHITECTURE_MAX_EDGES);
  const thickFrom = edges.length > 0 ? edges[Math.max(0, Math.ceil(edges.length / 4) - 1)]![1] : Infinity;
  const lines = ["flowchart LR"];
  for (const name of kept) lines.push(`  ${ids.get(name)}["${mermaidLabel(name)} (${counts.get(name)} ${counts.get(name) === 1 ? "file" : "files"})"]`);
  for (const [key, weight] of edges) {
    const [source, target] = key.split("\u0000") as [string, string];
    lines.push(`  ${ids.get(source)} ${weight >= thickFrom ? "==>" : "-->"} ${ids.get(target)}`);
  }
  return { mermaid: lines.join("\n"), modules: kept.length, edges: edges.length, depth };
}
