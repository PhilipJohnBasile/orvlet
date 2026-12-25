// Next-edit locations across dependent files (specs/next-edit-suggestions.md): from a built code map,
// the definitions a save changed and the lines of other files that use them. Reads the index as
// built (no refresh) and the referencing files through the code map's slice rules.
import { isAbsolute, join, relative } from "node:path";
import {
  CODE_MAP_REMOTE_UNSUPPORTED,
  codeMapNextEditRequestSchema,
  NEXT_EDIT_DEFAULT_LIMIT,
  NEXT_EDIT_NOT_BUILT,
  NEXT_EDIT_MAX_PER_FILE,
  NEXT_EDIT_MAX_SYMBOLS,
  NEXT_EDIT_PREVIEW_MAX_CHARS,
  type CodeMapNextEditLocation,
  type CodeMapNextEditRequest,
  type CodeMapNextEditResult,
  type CodeMapNextEditSymbol,
} from "@orvlet/shared";
import { resolveKnowledgeWorkspace } from "../knowledge/knowledgeModel.js";
import { CodeMapRequestError, readProjectFile } from "./codeMapAnswers.js";
import { definitionKey } from "./codeMapGraph.js";
import type { StoredCodeFile, StoredCodeImportBinding, StoredCodeMapIndex } from "./codeMapModel.js";

interface ChangedSymbol extends CodeMapNextEditSymbol {
  /** Reference keys other files use for it: `name` and/or `.name`. */
  keys: string[];
  /** Only files that import the edited file (a removed name no longer defined in the index). */
  importersOnly?: boolean;
  /** The indexed definition was the file's default export. */
  defaultExport?: boolean;
}

type OccurrencePattern =
  | { kind: "identifier"; name: string }
  | { kind: "member"; name: string }
  | { kind: "namespace"; namespace: string; name: string }
  | { kind: "renamed-import"; importedName: string; localName: string }
  | { kind: "alias-local"; importedName: string; localName: string };

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/** The index file of `path` (absolute inside the root, or relative to it), or undefined. */
export function indexedFileFor(index: StoredCodeMapIndex, path: string): number | undefined {
  const normalized = path.replaceAll("\\", "/");
  const relativePath = isAbsolute(normalized) ? relative(index.root, normalized).replaceAll("\\", "/") : normalized.replace(/^\.\//u, "");
  if (relativePath.startsWith("..") || isAbsolute(relativePath)) return undefined;
  const at = index.files.findIndex((file) => file.path === relativePath);
  return at >= 0 ? at : undefined;
}

function changedSymbols(index: StoredCodeMapIndex, fileIndex: number, request: CodeMapNextEditRequest): ChangedSymbol[] {
  const file = index.files[fileIndex]!;
  const lines = new Set(request.changedLines);
  const removed = new Set(request.removedNames);
  const symbols: ChangedSymbol[] = [];
  const named = new Set<string>();
  for (const definition of file.definitions) {
    const key = definitionKey(definition);
    if (key === undefined) continue;
    if (!lines.has(definition.line) && !removed.has(definition.name)) continue;
    if (named.has(key)) continue;
    named.add(key);
    symbols.push({
      name: definition.name,
      kind: definition.kind,
      line: definition.line,
      keys: [key],
      ...(definition.defaultExport ? { defaultExport: true } : {}),
    });
  }
  // A removed name the index no longer knows as a definition here (refreshed after a rename) still
  // counts for the files that import this one and use the name.
  for (const name of request.removedNames) {
    if (named.has(name) || named.has(`.${name}`)) continue;
    const imported = index.files.some((other, at) => at !== fileIndex && importsChangedName(other, file.path, name));
    if (!imported) continue;
    named.add(name);
    symbols.push({ name, kind: "name", line: 0, keys: [name], importersOnly: true });
  }
  symbols.sort((left, right) => left.line - right.line);
  return symbols.slice(0, NEXT_EDIT_MAX_SYMBOLS);
}

function referencingFiles(index: StoredCodeMapIndex, fileIndex: number, symbol: ChangedSymbol): { file: StoredCodeFile; count: number }[] {
  const edited = index.files[fileIndex]!;
  return index.files
    .map((file, at) => ({
      file,
      at,
      count: referenceCount(file, edited.path, symbol),
    }))
    .filter(
      (entry) =>
        entry.at !== fileIndex &&
        entry.count > 0 &&
        (!symbol.importersOnly || importsChangedName(entry.file, edited.path, symbol.name)),
    )
    .sort((left, right) => right.count - left.count || left.file.path.localeCompare(right.file.path))
    .map(({ file, count }) => ({ file, count }));
}

function matchingBindings(file: StoredCodeFile, editedPath: string): StoredCodeImportBinding[] {
  return file.imports.flatMap((entry) => (entry.resolved === editedPath ? entry.bindings ?? [] : []));
}

function referenceCount(file: StoredCodeFile, editedPath: string, symbol: ChangedSymbol): number {
  let count = symbol.keys.reduce((sum, key) => sum + (file.references[key] ?? 0), 0);
  for (const binding of matchingBindings(file, editedPath)) {
    if (binding.kind === "named" && binding.importedName === symbol.name) {
      count += Math.max(file.references[binding.localName] ?? 0, file.references[symbol.name] ?? 0);
    } else if (binding.kind === "default" && symbol.defaultExport) {
      count += file.references[binding.localName] ?? 0;
    } else if (binding.kind === "namespace") {
      count += Math.max(file.references[`.${symbol.name}`] ?? 0, binding.memberNames?.includes(symbol.name) ? 1 : 0);
    }
  }
  return count;
}

function importsChangedName(file: StoredCodeFile, editedPath: string, name: string): boolean {
  return matchingBindings(file, editedPath).some((binding) => {
    if (binding.kind === "namespace") return (file.references[`.${name}`] ?? 0) > 0 || binding.memberNames?.includes(name) === true;
    if (binding.kind === "named" && binding.importedName === name) return (file.references[name] ?? 0) > 0 || (file.references[binding.localName] ?? 0) > 0;
    return false;
  });
}

function occurrencePatterns(file: StoredCodeFile, editedPath: string, symbol: ChangedSymbol, request: CodeMapNextEditRequest): OccurrencePattern[] {
  const bindings = matchingBindings(file, editedPath);
  const patterns: OccurrencePattern[] = [];
  const renamed = request.removedNames.includes(symbol.name);
  let matchedNamedBinding = false;
  let matchedDefaultBinding = false;
  for (const binding of bindings) {
    if (binding.kind === "named" && binding.importedName === symbol.name) {
      matchedNamedBinding = true;
      if (binding.localName === symbol.name) {
        patterns.push({ kind: "identifier", name: symbol.name });
      } else if (renamed) {
        patterns.push({ kind: "renamed-import", importedName: symbol.name, localName: binding.localName });
      } else {
        patterns.push({ kind: "alias-local", importedName: symbol.name, localName: binding.localName });
      }
    } else if (binding.kind === "default" && symbol.defaultExport) {
      matchedDefaultBinding = true;
      if (!renamed) patterns.push({ kind: "alias-local", importedName: "default", localName: binding.localName });
    } else if (
      binding.kind === "namespace" &&
      ((file.references[`.${symbol.name}`] ?? 0) > 0 || binding.memberNames?.includes(symbol.name) === true)
    ) {
      patterns.push({ kind: "namespace", namespace: binding.localName, name: symbol.name });
    }
  }
  if (!matchedNamedBinding && !matchedDefaultBinding && patterns.length === 0) {
    for (const key of symbol.keys) {
      if ((file.references[key] ?? 0) > 0) patterns.push({ kind: key.startsWith(".") ? "member" : "identifier", name: symbol.name });
    }
  }
  const unique = new Map<string, OccurrencePattern>();
  for (const pattern of patterns) unique.set(JSON.stringify(pattern), pattern);
  return [...unique.values()];
}

const MAX_REEXPORT_HOPS = 3;

interface ReexportSurface {
  /** The barrel file that re-exports the symbol. */
  path: string;
  /** The name the barrel exports it under. */
  name: string;
  /** The module specifier text the barrel uses, and the name it re-exports from there. */
  specifier: string;
  sourceName: string;
  star: boolean;
}

/** Barrel files that re-export `name` of `path` (directly or through other barrels), at most three hops. */
function reexportSurfaces(index: StoredCodeMapIndex, path: string, name: string): ReexportSurface[] {
  const found: ReexportSurface[] = [];
  const visited = new Set<string>([`${path}\u0000${name}`]);
  let frontier = [{ path, name }];
  for (let hop = 0; hop < MAX_REEXPORT_HOPS && frontier.length > 0; hop += 1) {
    const next: { path: string; name: string }[] = [];
    for (const item of frontier) {
      for (const file of index.files) {
        for (const entry of file.imports) {
          if (entry.resolved !== item.path) continue;
          for (const binding of entry.bindings ?? []) {
            if (binding.kind !== "reexport") continue;
            const star = binding.importedName === "*";
            if (!star && binding.importedName !== item.name) continue;
            const surfaceName = star ? item.name : binding.localName;
            const key = `${file.path}\u0000${surfaceName}`;
            if (visited.has(key)) continue;
            visited.add(key);
            found.push({ path: file.path, name: surfaceName, specifier: entry.specifier, sourceName: item.name, star });
            next.push({ path: file.path, name: surfaceName });
          }
        }
      }
    }
    frontier = next;
  }
  return found;
}

/** The line and column where a barrel's `export { name } from "specifier"` names `name`. */
function reexportLine(text: string, surface: ReexportSurface): Hit | undefined {
  const blocks = /export\s+(?:type\s+)?\{([^}]*)\}\s*from\s*(["'])([^"']+)\2/gu;
  const word = new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExp(surface.sourceName)}(?![A-Za-z0-9_$])`, "u");
  for (let match = blocks.exec(text); match; match = blocks.exec(text)) {
    if (match[3] !== surface.specifier) continue;
    const inside = word.exec(match[1]!);
    if (!inside) continue;
    const offset = match.index + match[0].indexOf("{") + 1 + inside.index;
    const before = text.slice(0, offset);
    const line = before.split(/\r\n?|\n/u).length;
    const lineStart = Math.max(before.lastIndexOf("\n"), before.lastIndexOf("\r")) + 1;
    const lineText = text.split(/\r\n?|\n/u)[line - 1] ?? "";
    const trimmed = lineText.trim();
    return {
      line,
      column: offset - lineStart + 1,
      name: surface.sourceName,
      preview: trimmed.length > NEXT_EDIT_PREVIEW_MAX_CHARS ? `${trimmed.slice(0, NEXT_EDIT_PREVIEW_MAX_CHARS - 1)}…` : trimmed,
    };
  }
  return undefined;
}

/** A line that uses a changed symbol, and the name written there (an alias, or the symbol itself). */
interface Hit {
  line: number;
  column: number;
  name: string;
  preview: string;
}

/** Lines of `text` that use this symbol through an indexed import binding or reference key. */
function occurrences(text: string, patterns: readonly OccurrencePattern[]): Hit[] {
  const found: Hit[] = [];
  const lines = text.split(/\r\n?|\n/u);
  for (let at = 0; at < lines.length && found.length < NEXT_EDIT_MAX_PER_FILE; at += 1) {
    const line = lines[at]!;
    let column: number | undefined;
    let name = "";
    for (const pattern of patterns) {
      if (pattern.kind === "renamed-import") {
        const imported = new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExp(pattern.importedName)}(?![A-Za-z0-9_$])`, "u");
        const local = new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExp(pattern.localName)}(?![A-Za-z0-9_$])`, "u");
        const importedMatch = imported.exec(line);
        if (importedMatch && local.test(line) && /\bas\b|:/u.test(line)) {
          column = importedMatch.index + 1;
          name = pattern.importedName;
        }
      } else if (pattern.kind === "alias-local") {
        const imported = pattern.importedName === "default" ? undefined : new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExp(pattern.importedName)}(?![A-Za-z0-9_$])`, "u").exec(line);
        const local = new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExp(pattern.localName)}(?![A-Za-z0-9_$])`, "u").exec(line);
        const aliasDeclaration = pattern.importedName === "default" ? /^\s*import\b/u.test(line) : imported && local && /\bas\b|:/u.test(line);
        if (local && !aliasDeclaration) {
          column = local.index + 1;
          name = pattern.localName;
        }
      } else if (pattern.kind === "namespace") {
        const namespace = escapeRegExp(pattern.namespace);
        const member = escapeRegExp(pattern.name);
        const match = new RegExp(`(?<![A-Za-z0-9_$])${namespace}(?:\\s*(?:\\.|\\?\\.)\\s*[A-Za-z_$][A-Za-z0-9_$]*)*\\s*(?:\\.|\\?\\.)\\s*(${member})(?![A-Za-z0-9_$])`, "u").exec(line);
        if (match) {
          column = match.index + match[0].lastIndexOf(pattern.name) + 1;
          name = pattern.name;
        }
      } else {
        const source = pattern.kind === "member"
          ? `\\.\\s*(${escapeRegExp(pattern.name)})(?![A-Za-z0-9_$])`
          : `(?<![A-Za-z0-9_$])(${escapeRegExp(pattern.name)})(?![A-Za-z0-9_$])`;
        const match = new RegExp(source, "u").exec(line);
        if (match) {
          column = match.index + match[0].length - pattern.name.length + 1;
          name = pattern.name;
        }
      }
      if (column !== undefined) break;
    }
    if (column === undefined) continue;
    const trimmed = line.trim();
    found.push({ line: at + 1, column, name, preview: trimmed.length > NEXT_EDIT_PREVIEW_MAX_CHARS ? `${trimmed.slice(0, NEXT_EDIT_PREVIEW_MAX_CHARS - 1)}…` : trimmed });
  }
  return found;
}

export async function findNextEditLocations(
  index: StoredCodeMapIndex,
  request: CodeMapNextEditRequest,
  readFile: (root: string, relativePath: string) => Promise<string>,
): Promise<CodeMapNextEditResult> {
  const fileIndex = indexedFileFor(index, request.path);
  if (fileIndex === undefined) {
    return { status: "unavailable", message: "This file is not in the code map (only TypeScript, JavaScript and Python files are indexed)." };
  }
  const symbols = changedSymbols(index, fileIndex, request);
  const limit = request.limit ?? NEXT_EDIT_DEFAULT_LIMIT;
  const locations: CodeMapNextEditLocation[] = [];
  const seen = new Set<string>();
  const texts = new Map<string, string | null>();
  const textOf = async (path: string): Promise<string | null> => {
    let text = texts.get(path);
    if (text === undefined) {
      text = await readFile(index.root, path).catch(() => null);
      texts.set(path, text);
    }
    return text;
  };
  const add = (path: string, hit: Hit, symbol: string): void => {
    const key = `${path}:${hit.line}`;
    if (seen.has(key) || locations.length >= limit) return;
    seen.add(key);
    locations.push({
      path,
      absolutePath: join(index.root, path),
      line: hit.line,
      column: hit.column,
      symbol,
      ...(hit.name && hit.name !== symbol ? { usageName: hit.name } : {}),
      preview: hit.preview,
    });
  };
  const edited = index.files[fileIndex]!;
  for (const symbol of symbols) {
    for (const { file } of referencingFiles(index, fileIndex, symbol)) {
      if (locations.length >= limit) break;
      const text = await textOf(file.path);
      if (text === null) continue;
      for (const hit of occurrences(text, occurrencePatterns(file, edited.path, symbol, request))) add(file.path, hit, symbol.name);
    }
    // Barrel files: their own export line, then the files that import the name from them.
    for (const surface of reexportSurfaces(index, edited.path, symbol.name)) {
      if (locations.length >= limit) break;
      const barrelIndex = indexedFileFor(index, surface.path);
      if (barrelIndex === undefined) continue;
      if (!surface.star) {
        const barrelText = await textOf(surface.path);
        const hit = barrelText === null ? undefined : reexportLine(barrelText, surface);
        if (hit) add(surface.path, hit, symbol.name);
      }
      // A rename of the original name does not reach files that import it under an alias.
      if (surface.name !== symbol.name && request.removedNames.includes(symbol.name)) continue;
      const viaBarrel: ChangedSymbol = { ...symbol, name: surface.name, keys: [surface.name], importersOnly: true, defaultExport: false };
      for (const { file } of referencingFiles(index, barrelIndex, viaBarrel)) {
        if (locations.length >= limit) break;
        if (index.files[fileIndex]!.path === file.path) continue;
        const text = await textOf(file.path);
        if (text === null) continue;
        for (const hit of occurrences(text, occurrencePatterns(file, surface.path, viaBarrel, request))) add(file.path, hit, symbol.name);
      }
    }
  }
  // File order of first appearance (most references first), then line order within a file.
  const fileOrder = new Map<string, number>();
  for (const location of locations) if (!fileOrder.has(location.path)) fileOrder.set(location.path, fileOrder.size);
  locations.sort((left, right) => fileOrder.get(left.path)! - fileOrder.get(right.path)! || left.line - right.line);
  return {
    status: "ok",
    symbols: symbols.filter((symbol) => locations.some((location) => location.symbol === symbol.name)).map(({ name, kind, line }) => ({ name, kind, line })),
    locations,
  };
}

/** `ICodeMapService.nextEditLocations`: validates, resolves the workspace and answers from its built index. */
export async function answerNextEditLocations(
  raw: unknown,
  loadIndex: (workspaceKey: string) => Promise<StoredCodeMapIndex | undefined>,
): Promise<CodeMapNextEditResult> {
  const parsed = codeMapNextEditRequestSchema.safeParse(raw);
  if (!parsed.success) throw new CodeMapRequestError(`Invalid next-edit request: ${parsed.error.issues[0]?.message ?? "unexpected value"}`);
  const request = parsed.data;
  const workspace = resolveKnowledgeWorkspace(request.workspace);
  if (!workspace) return { status: "unavailable", message: "Open a project to use the code map." };
  if (workspace.remote) return { status: "unavailable", message: CODE_MAP_REMOTE_UNSUPPORTED };
  const index = await loadIndex(workspace.key);
  if (!index) return { status: "unavailable", message: NEXT_EDIT_NOT_BUILT };
  return findNextEditLocations(index, request, readProjectFile);
}
