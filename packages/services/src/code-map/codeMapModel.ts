// Stored shape of a code map index (specs/code-map.md, "Storage"). Pure types and helpers.
import type { CodeMapDefinitionKind, CodeMapLanguage } from "@orvlet/shared";

export const CODE_MAP_SCHEMA_VERSION = 1;
/** Bumped whenever extraction or chunking changes; older indexes are rebuilt on the next run. */
export const CODE_MAP_EXTRACTOR_VERSION = 4;

export interface StoredCodeDefinition {
  name: string;
  kind: CodeMapDefinitionKind;
  line: number;
  endLine: number;
  signature: string;
  parent?: number;
  /** Top-level definition other files can use (see codeMapParser). */
  exported?: boolean;
  /** A top-level `export default` definition, imported using a local name rather than its name. */
  defaultExport?: boolean;
}

export interface StoredCodeImportBinding {
  kind: "named" | "namespace" | "default" | "reexport";
  /** Exported name for a named binding; for a re-export the name in the source module (`*` for `export *`). */
  importedName?: string;
  /** Name used in this file. For namespace imports, may be dotted (`import package.module`). */
  localName: string;
  /** Member spellings accessed through this namespace in the indexed file. */
  memberNames?: string[];
}

export interface StoredCodeImport {
  specifier: string;
  /** Relative path of the indexed file it resolves to. */
  resolved?: string;
  /** Static bindings extracted from this import; absent in older index versions. */
  bindings?: StoredCodeImportBinding[];
}

export interface StoredCodeFile {
  /** Relative to the root, with "/" separators. */
  path: string;
  language: CodeMapLanguage;
  size: number;
  mtimeMs: number;
  sha256: string;
  definitions: StoredCodeDefinition[];
  references: Record<string, number>;
  calls: [number, string][];
  imports: StoredCodeImport[];
}

export interface StoredCodeChunk {
  path: string;
  startLine: number;
  endLine: number;
  symbol?: string;
  text: string;
  sha256: string;
  vector?: string;
  vectorIdentity?: string;
}

/** Source revision observed when an index was built (specs/code-map.md, "Task context packets"). */
export interface StoredCodeRevision {
  /** Commit of HEAD; absent when the project is not a Git repository or Git was not found. */
  git?: string;
  branch?: string;
  /** Tracked files differed from HEAD when observed. */
  dirty?: boolean;
  /** Why no commit was observed. */
  note?: string;
}

export interface StoredCodeMapIndex {
  schemaVersion: typeof CODE_MAP_SCHEMA_VERSION;
  extractorVersion: number;
  workspaceKey: string;
  root: string;
  indexedAt: number;
  /** Absent in indexes built before packets existed. */
  revision?: StoredCodeRevision;
  files: StoredCodeFile[];
  chunks: StoredCodeChunk[];
  skipped: { path: string; reason: string }[];
  limitReached?: boolean;
  embeddingError?: string;
}

/** `Class.method` for a definition, from its enclosing definitions. */
export function qualifiedName(file: Pick<StoredCodeFile, "definitions">, index: number): string {
  const names: string[] = [];
  let current: number | undefined = index;
  let guard = 0;
  while (current !== undefined && guard < 64) {
    const definition: StoredCodeDefinition | undefined = file.definitions[current];
    if (!definition) break;
    names.unshift(definition.name);
    current = definition.parent;
    guard += 1;
  }
  return names.join(".");
}

/** Definitions enclosing `index`, outermost first (not including it). */
export function ancestorsOf(file: Pick<StoredCodeFile, "definitions">, index: number): number[] {
  const chain: number[] = [];
  let current = file.definitions[index]?.parent;
  let guard = 0;
  while (current !== undefined && guard < 64) {
    chain.unshift(current);
    current = file.definitions[current]?.parent;
    guard += 1;
  }
  return chain;
}
