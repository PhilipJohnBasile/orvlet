// Syntax errors and the declarations a line range touches, from a real Tree-sitter parse
// (specs/merge-conflicts.md, "Syntax-aware conflict analysis"). Runs next to the engine: in the
// Tree-sitter worker in the app and in Node in tests.
import type { Node as SyntaxNode } from "web-tree-sitter";
import type { TreeSitterEngine } from "./treeSitterEngine.js";
import type { TreeSitterLanguageId } from "./treeSitterLanguages.js";

export const SYNTAX_OUTLINE_MAX_ERRORS = 20;
export const SYNTAX_OUTLINE_MAX_DECLARATIONS = 20;

/** 0-based inclusive rows; `endRow < startRow` marks an empty range just before `startRow`. */
export type SyntaxOutlineRange = readonly [startRow: number, endRow: number];

export interface SyntaxDeclaration {
  /** Node kind in plain words, e.g. "function", "class", "method". */
  kind: string;
  name: string;
  /** Enclosing declarations and this one, e.g. "class Greeter › method greet". */
  path: string;
  /** 0-based inclusive rows of the declaration node (absent in older producers). */
  fromRow?: number;
  toRow?: number;
  /** UTF-16 code-unit bounds of the declaration node. */
  from?: number;
  to?: number;
}

export interface SyntaxOutline {
  errorCount: number;
  /** 0-based rows of the first syntax errors or missing tokens. */
  errorRows: number[];
  /** Innermost declarations that intersect each requested range. */
  ranges: SyntaxDeclaration[][];
}

/** Declaration node types per grammar, with the word shown to the user. */
const DECLARATION_KINDS: Record<string, string> = {
  function_declaration: "function",
  generator_function_declaration: "function",
  class_declaration: "class",
  abstract_class_declaration: "class",
  method_definition: "method",
  public_field_definition: "field",
  variable_declarator: "variable",
  interface_declaration: "interface",
  type_alias_declaration: "type",
  enum_declaration: "enum",
  function_definition: "function",
  class_definition: "class",
  pair: "key",
  rule_set: "rule",
  at_rule: "at-rule",
  element: "element",
};

function declarationName(node: SyntaxNode): string {
  const named =
    node.childForFieldName("name") ??
    node.childForFieldName("key") ??
    (node.type === "rule_set" ? node.namedChildren.find((child) => child?.type === "selectors") : null) ??
    (node.type === "element"
      ? node.namedChildren.find((child) => child?.type === "start_tag")?.namedChildren.find((child) => child?.type === "tag_name")
      : null) ??
    (node.type === "at_rule" ? node.namedChildren.find((child) => child?.type === "at_keyword") : null);
  const text = named?.text ?? "";
  return text.replace(/\s+/gu, " ").trim().slice(0, 120) || "(anonymous)";
}

function intersects(node: SyntaxNode, range: SyntaxOutlineRange): boolean {
  const [start, end] = range;
  if (end < start) {
    // An empty range between rows start-1 and start: the node must span that boundary.
    return node.startPosition.row < start && node.endPosition.row >= start;
  }
  return node.startPosition.row <= end && node.endPosition.row >= start;
}

function collectDeclarations(
  node: SyntaxNode,
  range: SyntaxOutlineRange,
  path: string[],
  out: SyntaxDeclaration[],
): boolean {
  let foundInside = false;
  for (const child of node.namedChildren) {
    if (!child || !intersects(child, range)) continue;
    const kind = DECLARATION_KINDS[child.type];
    if (kind) {
      const name = declarationName(child);
      const label = `${kind} ${name}`;
      const nested = collectDeclarations(child, range, [...path, label], out);
      if (!nested && out.length < SYNTAX_OUTLINE_MAX_DECLARATIONS) {
        out.push({
          kind,
          name,
          path: [...path, label].join(" › "),
          fromRow: child.startPosition.row,
          toRow: child.endPosition.row,
          from: child.startIndex,
          to: child.endIndex,
        });
      }
      foundInside = true;
    } else if (collectDeclarations(child, range, path, out)) {
      foundInside = true;
    }
  }
  return foundInside;
}

function collectErrors(node: SyntaxNode, rows: number[]): number {
  let count = 0;
  if (node.isError || node.isMissing) {
    if (rows.length < SYNTAX_OUTLINE_MAX_ERRORS) rows.push(node.startPosition.row);
    count += 1;
    if (node.isMissing) return count;
  }
  for (const child of node.children) {
    if (child && (child.hasError || child.isMissing || child.isError)) count += collectErrors(child, rows);
  }
  return count;
}

export async function outlineSyntax(
  engine: TreeSitterEngine,
  languageId: TreeSitterLanguageId,
  text: string,
  ranges: readonly SyntaxOutlineRange[],
): Promise<SyntaxOutline> {
  const tree = await engine.parseStandalone(languageId, text);
  try {
    const errorRows: number[] = [];
    const errorCount = tree.rootNode.hasError ? collectErrors(tree.rootNode, errorRows) : 0;
    return {
      errorCount,
      errorRows,
      ranges: ranges.map((range) => {
        const declarations: SyntaxDeclaration[] = [];
        collectDeclarations(tree.rootNode, range, [], declarations);
        return declarations;
      }),
    };
  } finally {
    tree.delete();
  }
}

/** A declaration node with its live bounds and text, for composer context pins (row 1169). */
export interface SymbolBoundary {
  kind: string;
  name: string;
  path: string;
  /** 0-based inclusive rows. */
  fromRow: number;
  toRow: number;
  /** UTF-16 code-unit bounds. */
  from: number;
  to: number;
  code: string;
}

/** Lightweight declaration item for the Go to Symbol outline list (specs/file-editor.md). */
export interface DocumentOutlineSymbol {
  kind: string;
  name: string;
  container?: string;
  /** 1-based line and column of the declaration start. */
  line: number;
  column: number;
}

export const DOCUMENT_OUTLINE_MAX_SYMBOLS = 500;

interface DeclarationNode {
  node: SyntaxNode;
  kind: string;
  name: string;
  path: string;
}

function collectDeclarationNodes(node: SyntaxNode, path: string[], out: DeclarationNode[]): void {
  for (const child of node.namedChildren) {
    if (!child) continue;
    const kind = DECLARATION_KINDS[child.type];
    if (kind) {
      const name = declarationName(child);
      const nextPath = [...path, `${kind} ${name}`];
      out.push({ node: child, kind, name, path: nextPath.join(" › ") });
      collectDeclarationNodes(child, nextPath, out);
    } else {
      collectDeclarationNodes(child, path, out);
    }
  }
}

function boundary(declaration: DeclarationNode, text: string): SymbolBoundary {
  const node = declaration.node;
  return {
    kind: declaration.kind,
    name: declaration.name,
    path: declaration.path,
    fromRow: node.startPosition.row,
    toRow: node.endPosition.row,
    from: node.startIndex,
    to: node.endIndex,
    code: text.slice(node.startIndex, node.endIndex),
  };
}

async function declarationNodes(
  engine: TreeSitterEngine,
  languageId: TreeSitterLanguageId,
  text: string,
): Promise<{ nodes: DeclarationNode[]; dispose(): void }> {
  const tree = await engine.parseStandalone(languageId, text);
  const nodes: DeclarationNode[] = [];
  collectDeclarationNodes(tree.rootNode, [], nodes);
  return { nodes, dispose: () => tree.delete() };
}

/**
 * The innermost declaration that contains `row` (0-based), with its current bounds and text. This is
 * the AST boundary a pin locks and re-resolves on every send (row 1169).
 */
export async function resolveSymbolAt(
  engine: TreeSitterEngine,
  languageId: TreeSitterLanguageId,
  text: string,
  row: number,
): Promise<SymbolBoundary | null> {
  const { nodes, dispose } = await declarationNodes(engine, languageId, text);
  try {
    let best: DeclarationNode | null = null;
    for (const candidate of nodes) {
      if (candidate.node.startPosition.row > row || candidate.node.endPosition.row < row) continue;
      if (!best || candidate.path.length >= best.path.length) best = candidate;
    }
    return best ? boundary(best, text) : null;
  } finally {
    dispose();
  }
}

/**
 * The declaration named `name` closest to `nearRow` in the current text. A pinned symbol is found
 * again after the file moved, so its bounds follow the edit (row 1169).
 */
export async function resolveSymbolByName(
  engine: TreeSitterEngine,
  languageId: TreeSitterLanguageId,
  text: string,
  name: string,
  nearRow?: number,
): Promise<SymbolBoundary | null> {
  const { nodes, dispose } = await declarationNodes(engine, languageId, text);
  try {
    const matches = nodes.filter((candidate) => candidate.name === name);
    if (matches.length === 0) return null;
    const target =
      nearRow === undefined
        ? matches[0]!
        : matches.reduce((best, candidate) =>
            Math.abs(candidate.node.startPosition.row - nearRow) <
            Math.abs(best.node.startPosition.row - nearRow)
              ? candidate
              : best,
          );
    return boundary(target, text);
  } finally {
    dispose();
  }
}

/** Lists up to `limit` declarations in document order for the Go to Symbol jump list. */
export async function listDocumentSymbols(
  engine: TreeSitterEngine,
  languageId: TreeSitterLanguageId,
  text: string,
  limit = DOCUMENT_OUTLINE_MAX_SYMBOLS,
): Promise<DocumentOutlineSymbol[]> {
  const { nodes, dispose } = await declarationNodes(engine, languageId, text);
  try {
    const cap = Math.max(1, Math.min(DOCUMENT_OUTLINE_MAX_SYMBOLS, limit));
    const symbols: DocumentOutlineSymbol[] = [];
    for (const candidate of nodes) {
      if (symbols.length >= cap) break;
      const parts = candidate.path.split(" › ");
      const container = parts.length > 1 ? parts.slice(0, -1).join(" › ") : undefined;
      symbols.push({
        kind: candidate.kind,
        name: candidate.name,
        ...(container ? { container } : {}),
        line: candidate.node.startPosition.row + 1,
        column: candidate.node.startPosition.column + 1,
      });
    }
    return symbols;
  } finally {
    dispose();
  }
}
