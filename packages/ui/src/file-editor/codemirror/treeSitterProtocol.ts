// Messages between the file editor and its Tree-sitter worker (specs/file-editor.md, "Syntax
// highlighting"). Both sides validate every message at runtime; an invalid one is dropped.
import { isTreeSitterLanguageId, type TreeSitterLanguageId } from "./treeSitterLanguages.js";
import {
  DOCUMENT_OUTLINE_MAX_SYMBOLS,
  type DocumentOutlineSymbol,
  type SymbolBoundary,
  type SyntaxDeclaration,
  type SyntaxOutline,
  type SyntaxOutlineRange,
} from "./treeSitterSyntaxOutline.js";

/** One change against the previous version: replace [from, to) with `insert`, ascending by `from`. */
export type TreeSitterChange = readonly [from: number, to: number, insert: string];

export type TreeSitterRequest =
  | { type: "open"; docId: string; languageId: TreeSitterLanguageId; text: string; version: number }
  | {
      type: "edit";
      docId: string;
      version: number;
      baseVersion: number;
      changes: TreeSitterChange[];
      /** Document length after the changes, to detect a lost or duplicated edit. */
      length: number;
    }
  | { type: "highlight"; docId: string; version: number; from: number; to: number }
  | { type: "close"; docId: string }
  /** Standalone parses for conflict analysis (specs/merge-conflicts.md); `docId` names the request. */
  | { type: "analyze"; docId: string; languageId: TreeSitterLanguageId; texts: SyntaxAnalysisText[] }
  /**
   * The AST boundary of one declaration: the innermost declaration at `row`, or the declaration
   * named `name` (closest to `row` when given). Composer context pins re-resolve with it (row 1169).
   */
  | { type: "declaration"; docId: string; languageId: TreeSitterLanguageId; text: string; row?: number; name?: string }
  /** Lists declarations for Go to Symbol outline jump (specs/file-editor.md). */
  | { type: "symbols"; docId: string; languageId: TreeSitterLanguageId; text: string };

export interface SyntaxAnalysisText {
  id: string;
  text: string;
  ranges: SyntaxOutlineRange[];
}

export const SYNTAX_ANALYSIS_MAX_TEXTS = 64;
export const SYNTAX_ANALYSIS_MAX_RANGES = 64;

export type TreeSitterResponse =
  | { type: "ready" }
  | {
      type: "highlights";
      docId: string;
      version: number;
      from: number;
      to: number;
      /** Flat `[from, to, style]` triples, sorted by `from`. */
      spans: Uint32Array;
    }
  | { type: "folds"; docId: string; version: number; ranges: Uint32Array }
  | { type: "resync"; docId: string }
  | { type: "analysis"; docId: string; results: Array<SyntaxOutline & { id: string }> }
  | { type: "declaration"; docId: string; boundary: SymbolBoundary | null }
  | { type: "symbols"; docId: string; symbols: DocumentOutlineSymbol[] }
  | { type: "failed"; docId?: string; message: string };

const MAX_DOC_ID = 128;
const MAX_TEXT = 8 * 1024 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isDocId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_DOC_ID;
}
function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function isText(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_TEXT;
}
function isChange(value: unknown): value is TreeSitterChange {
  return (
    Array.isArray(value) &&
    value.length === 3 &&
    isCount(value[0]) &&
    isCount(value[1]) &&
    value[1] >= value[0] &&
    isText(value[2])
  );
}
function isAscending(changes: readonly TreeSitterChange[]): boolean {
  for (let index = 1; index < changes.length; index += 1) {
    if (changes[index]![0] < changes[index - 1]![1]) return false;
  }
  return true;
}
function isRange(value: unknown): value is SyntaxOutlineRange {
  // An empty range is [row, row - 1].
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    isCount(value[0]) &&
    Number.isSafeInteger(value[1]) &&
    (value[1] as number) >= value[0] - 1
  );
}
function isAnalysisText(value: unknown): value is SyntaxAnalysisText {
  return (
    isRecord(value) &&
    isDocId(value.id) &&
    isText(value.text) &&
    Array.isArray(value.ranges) &&
    value.ranges.length <= SYNTAX_ANALYSIS_MAX_RANGES &&
    value.ranges.every(isRange)
  );
}
function isDeclaration(value: unknown): value is SyntaxDeclaration {
  return (
    isRecord(value) &&
    typeof value.kind === "string" &&
    typeof value.name === "string" &&
    typeof value.path === "string" &&
    value.path.length <= 2_000 &&
    (value.fromRow === undefined || isCount(value.fromRow)) &&
    (value.toRow === undefined || isCount(value.toRow)) &&
    (value.from === undefined || isCount(value.from)) &&
    (value.to === undefined || isCount(value.to))
  );
}
function isSymbolBoundary(value: unknown): value is SymbolBoundary {
  return (
    isRecord(value) &&
    typeof value.kind === "string" &&
    typeof value.name === "string" &&
    value.name.length <= 120 &&
    typeof value.path === "string" &&
    value.path.length <= 2_000 &&
    isCount(value.fromRow) &&
    isCount(value.toRow) &&
    isCount(value.from) &&
    isCount(value.to) &&
    typeof value.code === "string" &&
    value.code.length <= MAX_TEXT
  );
}
function isOutline(value: unknown): value is SyntaxOutline & { id: string } {
  return (
    isRecord(value) &&
    isDocId(value.id) &&
    isCount(value.errorCount) &&
    Array.isArray(value.errorRows) &&
    value.errorRows.every(isCount) &&
    Array.isArray(value.ranges) &&
    value.ranges.length <= SYNTAX_ANALYSIS_MAX_RANGES &&
    value.ranges.every((range) => Array.isArray(range) && range.every(isDeclaration))
  );
}
function isDocumentOutlineSymbol(value: unknown): value is DocumentOutlineSymbol {
  return (
    isRecord(value) &&
    typeof value.kind === "string" &&
    value.kind.length <= 64 &&
    typeof value.name === "string" &&
    value.name.length <= 160 &&
    (value.container === undefined || (typeof value.container === "string" && value.container.length <= 512)) &&
    isCount(value.line) &&
    value.line >= 1 &&
    isCount(value.column) &&
    value.column >= 1
  );
}
function isTriples(value: unknown, size: number): value is Uint32Array {
  return value instanceof Uint32Array && value.length % size === 0;
}

export function parseTreeSitterRequest(value: unknown): TreeSitterRequest | null {
  if (!isRecord(value)) return null;
  switch (value.type) {
    case "open":
      return isDocId(value.docId) && isTreeSitterLanguageId(value.languageId) && isText(value.text) && isCount(value.version)
        ? { type: "open", docId: value.docId, languageId: value.languageId, text: value.text, version: value.version }
        : null;
    case "edit": {
      const changes = value.changes;
      if (
        !isDocId(value.docId) ||
        !isCount(value.version) ||
        !isCount(value.baseVersion) ||
        !isCount(value.length) ||
        !Array.isArray(changes) ||
        !changes.every(isChange) ||
        !isAscending(changes)
      )
        return null;
      return {
        type: "edit",
        docId: value.docId,
        version: value.version,
        baseVersion: value.baseVersion,
        changes: changes as TreeSitterChange[],
        length: value.length,
      };
    }
    case "highlight":
      return isDocId(value.docId) && isCount(value.version) && isCount(value.from) && isCount(value.to) && value.to >= value.from
        ? { type: "highlight", docId: value.docId, version: value.version, from: value.from, to: value.to }
        : null;
    case "close":
      return isDocId(value.docId) ? { type: "close", docId: value.docId } : null;
    case "analyze":
      return isDocId(value.docId) &&
        isTreeSitterLanguageId(value.languageId) &&
        Array.isArray(value.texts) &&
        value.texts.length <= SYNTAX_ANALYSIS_MAX_TEXTS &&
        value.texts.every(isAnalysisText)
        ? { type: "analyze", docId: value.docId, languageId: value.languageId, texts: value.texts }
        : null;
    case "declaration":
      return isDocId(value.docId) &&
        isTreeSitterLanguageId(value.languageId) &&
        isText(value.text) &&
        (value.row === undefined || isCount(value.row)) &&
        (value.name === undefined || (typeof value.name === "string" && value.name.length > 0 && value.name.length <= 120)) &&
        (value.row !== undefined || value.name !== undefined)
        ? {
            type: "declaration",
            docId: value.docId,
            languageId: value.languageId,
            text: value.text,
            ...(value.row === undefined ? {} : { row: value.row }),
            ...(value.name === undefined ? {} : { name: value.name }),
          }
        : null;
    case "symbols":
      return isDocId(value.docId) && isTreeSitterLanguageId(value.languageId) && isText(value.text)
        ? { type: "symbols", docId: value.docId, languageId: value.languageId, text: value.text }
        : null;
    default:
      return null;
  }
}

export function parseTreeSitterResponse(value: unknown): TreeSitterResponse | null {
  if (!isRecord(value)) return null;
  switch (value.type) {
    case "ready":
      return { type: "ready" };
    case "highlights":
      return isDocId(value.docId) && isCount(value.version) && isCount(value.from) && isCount(value.to) && isTriples(value.spans, 3)
        ? { type: "highlights", docId: value.docId, version: value.version, from: value.from, to: value.to, spans: value.spans }
        : null;
    case "folds":
      return isDocId(value.docId) && isCount(value.version) && isTriples(value.ranges, 2)
        ? { type: "folds", docId: value.docId, version: value.version, ranges: value.ranges }
        : null;
    case "resync":
      return isDocId(value.docId) ? { type: "resync", docId: value.docId } : null;
    case "analysis":
      return isDocId(value.docId) &&
        Array.isArray(value.results) &&
        value.results.length <= SYNTAX_ANALYSIS_MAX_TEXTS &&
        value.results.every(isOutline)
        ? { type: "analysis", docId: value.docId, results: value.results }
        : null;
    case "declaration":
      return isDocId(value.docId) && (value.boundary === null || isSymbolBoundary(value.boundary))
        ? { type: "declaration", docId: value.docId, boundary: value.boundary as SymbolBoundary | null }
        : null;
    case "symbols":
      return isDocId(value.docId) &&
        Array.isArray(value.symbols) &&
        value.symbols.length <= DOCUMENT_OUTLINE_MAX_SYMBOLS &&
        value.symbols.every(isDocumentOutlineSymbol)
        ? { type: "symbols", docId: value.docId, symbols: value.symbols }
        : null;
    case "failed":
      return typeof value.message === "string" && (value.docId === undefined || isDocId(value.docId))
        ? { type: "failed", message: value.message.slice(0, 500), ...(value.docId === undefined ? {} : { docId: value.docId as string }) }
        : null;
    default:
      return null;
  }
}
