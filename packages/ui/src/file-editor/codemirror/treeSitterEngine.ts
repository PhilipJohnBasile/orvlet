// Tree-sitter parsing, highlighting, injections and folds for the file editor's worker
// (specs/file-editor.md, "Syntax highlighting"). Runs wherever `web-tree-sitter` runs: the module
// worker in the app and Node in tests. Grammar bytes and query sources are handed in, so this module
// imports no assets.
import { Language, Parser, Query, type Node as SyntaxNode, type Point, type Range, type Tree } from "web-tree-sitter";
import {
  captureStyleIndex,
  NO_STYLE,
  treeSitterLanguageForInjection,
  type TreeSitterLanguageId,
} from "./treeSitterLanguages.js";
import type { TreeSitterChange } from "./treeSitterProtocol.js";

export interface TreeSitterGrammarSource {
  loadWasm(): Promise<Uint8Array>;
  highlights: string;
  injections?: string;
  folds?: string;
  /**
   * Which of several patterns capturing the same node wins. Upstream queries differ: the current
   * JavaScript, TypeScript and Python queries list general patterns first ("last" wins), the CSS
   * and JSON queries list specific patterns first ("first" wins). Defaults to "last".
   */
  precedence?: "first" | "last";
}

export type TreeSitterGrammarSources = Partial<Record<TreeSitterLanguageId, TreeSitterGrammarSource>>;

interface LoadedGrammar {
  language: Language;
  precedence: "first" | "last";
  highlights: Query;
  injections: Query | null;
  folds: Query | null;
}

interface OpenDocument {
  languageId: TreeSitterLanguageId;
  text: string;
  version: number;
  tree: Tree;
  /** Injected-language trees for this version, keyed by language and ranges. */
  injected: Map<string, Tree>;
}

export const MAX_INJECTION_DEPTH = 3;
export const MAX_FOLD_RANGES = 5_000;
const MAX_SPANS = 250_000;
const MAX_INJECTED_TREES = 256;
/**
 * Query ranges in web-tree-sitter are byte offsets of the UTF-16 text it parses, while node indices
 * are UTF-16 code units; this converts a code-unit range into query options.
 */
function queryRange(from: number, to: number): { startIndex: number; endIndex: number } {
  return { startIndex: from * 2, endIndex: to * 2 };
}

let runtimeReady: Promise<void> | null = null;

/** Initializes the WebAssembly runtime once per thread. */
export function initTreeSitterRuntime(locateRuntimeWasm?: string): Promise<void> {
  runtimeReady ??= Parser.init(
    locateRuntimeWasm ? { locateFile: () => locateRuntimeWasm } : undefined,
  );
  return runtimeReady;
}

function pointAt(text: string, index: number): Point {
  let row = 0;
  let lineStart = 0;
  for (let next = text.indexOf("\n"); next !== -1 && next < index; next = text.indexOf("\n", next + 1)) {
    row += 1;
    lineStart = next + 1;
  }
  return { row, column: index - lineStart };
}

function advancePoint(start: Point, inserted: string): Point {
  const lastBreak = inserted.lastIndexOf("\n");
  if (lastBreak === -1) return { row: start.row, column: start.column + inserted.length };
  let rows = 0;
  for (let next = inserted.indexOf("\n"); next !== -1; next = inserted.indexOf("\n", next + 1)) rows += 1;
  return { row: start.row + rows, column: inserted.length - lastBreak - 1 };
}

interface Span {
  from: number;
  to: number;
  style: number;
  rank: number;
}

export class TreeSitterEngine {
  private readonly parser = new Parser();
  private readonly grammars = new Map<TreeSitterLanguageId, Promise<LoadedGrammar>>();
  private readonly documents = new Map<string, OpenDocument>();

  constructor(private readonly sources: TreeSitterGrammarSources) {}

  static async create(sources: TreeSitterGrammarSources, locateRuntimeWasm?: string): Promise<TreeSitterEngine> {
    await initTreeSitterRuntime(locateRuntimeWasm);
    return new TreeSitterEngine(sources);
  }

  hasGrammar(languageId: TreeSitterLanguageId): boolean {
    return Boolean(this.sources[languageId]);
  }

  grammar(languageId: TreeSitterLanguageId): Promise<LoadedGrammar> {
    let loaded = this.grammars.get(languageId);
    if (!loaded) {
      const source = this.sources[languageId];
      if (!source) return Promise.reject(new Error(`No grammar for ${languageId}`));
      loaded = (async () => {
        const language = await Language.load(await source.loadWasm());
        return {
          language,
          precedence: source.precedence ?? "last",
          highlights: new Query(language, source.highlights),
          injections: source.injections ? new Query(language, source.injections) : null,
          folds: source.folds ? new Query(language, source.folds) : null,
        };
      })();
      // A failed load is not cached, so the view's fallback decision is the only consequence.
      loaded.catch(() => this.grammars.delete(languageId));
      this.grammars.set(languageId, loaded);
    }
    return loaded;
  }

  private parse(language: Language, text: string, oldTree?: Tree | null, includedRanges?: Range[]): Tree {
    this.parser.setLanguage(language);
    const tree = this.parser.parse(text, oldTree ?? null, includedRanges ? { includedRanges } : undefined);
    if (!tree) throw new Error("Parsing was cancelled");
    return tree;
  }

  /** A standalone parse of `text`; the caller deletes the tree (conflict syntax analysis). */
  async parseStandalone(languageId: TreeSitterLanguageId, text: string): Promise<Tree> {
    const grammar = await this.grammar(languageId);
    return this.parse(grammar.language, text);
  }

  async open(docId: string, languageId: TreeSitterLanguageId, text: string, version: number): Promise<void> {
    const grammar = await this.grammar(languageId);
    this.close(docId);
    this.documents.set(docId, {
      languageId,
      text,
      version,
      tree: this.parse(grammar.language, text),
      injected: new Map(),
    });
  }

  version(docId: string): number | null {
    return this.documents.get(docId)?.version ?? null;
  }

  /**
   * Applies changes made against `baseVersion`. Returns "resync" when the document is unknown, the
   * base version is not the current one, or the resulting length does not match.
   */
  async edit(
    docId: string,
    version: number,
    baseVersion: number,
    changes: readonly TreeSitterChange[],
    length: number,
  ): Promise<"ok" | "resync"> {
    const document = this.documents.get(docId);
    if (!document || document.version !== baseVersion) return "resync";
    let text = document.text;
    const tree = document.tree;
    // Descending order keeps every change's coordinates valid in the text it is applied to.
    for (let index = changes.length - 1; index >= 0; index -= 1) {
      const [from, to, insert] = changes[index]!;
      if (to > text.length) return "resync";
      const startPosition = pointAt(text, from);
      tree.edit({
        startIndex: from,
        oldEndIndex: to,
        newEndIndex: from + insert.length,
        startPosition,
        oldEndPosition: pointAt(text, to),
        newEndPosition: advancePoint(startPosition, insert),
      });
      text = text.slice(0, from) + insert + text.slice(to);
    }
    if (text.length !== length) return "resync";
    const grammar = await this.grammar(document.languageId);
    const next = this.parse(grammar.language, text, tree);
    tree.delete();
    this.clearInjected(document);
    document.tree = next;
    document.text = text;
    document.version = version;
    return "ok";
  }

  close(docId: string): void {
    const document = this.documents.get(docId);
    if (!document) return;
    this.clearInjected(document);
    document.tree.delete();
    this.documents.delete(docId);
  }

  private clearInjected(document: OpenDocument): void {
    for (const tree of document.injected.values()) tree.delete();
    document.injected.clear();
  }

  /** Flat `[from, to, style]` triples for [from, to), sorted by `from` then longest first. */
  async highlight(docId: string, from: number, to: number): Promise<Uint32Array> {
    const document = this.documents.get(docId);
    if (!document) return new Uint32Array();
    const end = Math.min(to, document.text.length);
    const spans = new Map<string, Span>();
    await this.collect(document, document.languageId, document.tree, 0, from, end, spans);
    const ordered = [...spans.values()]
      .filter((span) => span.style !== NO_STYLE && span.to > span.from)
      .sort((a, b) => a.from - b.from || b.to - a.to)
      .slice(0, MAX_SPANS);
    const result = new Uint32Array(ordered.length * 3);
    ordered.forEach((span, index) => {
      result[index * 3] = span.from;
      result[index * 3 + 1] = span.to;
      result[index * 3 + 2] = span.style;
    });
    return result;
  }

  private async collect(
    document: OpenDocument,
    languageId: TreeSitterLanguageId,
    tree: Tree,
    depth: number,
    from: number,
    to: number,
    spans: Map<string, Span>,
  ): Promise<void> {
    if (from >= to) return;
    const grammar = await this.grammar(languageId);
    for (const capture of grammar.highlights.captures(tree.rootNode, queryRange(from, to))) {
      const node = capture.node;
      if (node.endIndex <= from || node.startIndex >= to) continue;
      // For the same range the grammar's precedence decides; injected layers win over their host.
      const patternRank = grammar.precedence === "last" ? capture.patternIndex : 100_000 - capture.patternIndex;
      const rank = depth * 1_000_000 + patternRank;
      const key = `${node.startIndex}:${node.endIndex}`;
      const existing = spans.get(key);
      if (existing && existing.rank > rank) continue;
      spans.set(key, {
        from: node.startIndex,
        to: node.endIndex,
        style: captureStyleIndex(capture.name),
        rank,
      });
    }
    if (!grammar.injections || depth + 1 > MAX_INJECTION_DEPTH) return;
    for (const match of grammar.injections.matches(tree.rootNode, queryRange(from, to))) {
      let languageName = match.setProperties?.["injection.language"] ?? null;
      const contents: SyntaxNode[] = [];
      for (const capture of match.captures) {
        if (capture.name === "injection.content") contents.push(capture.node);
        else if (capture.name === "injection.language") languageName = capture.node.text;
      }
      const injectedId = treeSitterLanguageForInjection(languageName);
      if (!injectedId || !this.hasGrammar(injectedId) || contents.length === 0) continue;
      const ranges: Range[] = contents
        .filter((node) => node.endIndex > node.startIndex)
        .sort((a, b) => a.startIndex - b.startIndex)
        .map((node) => ({
          startIndex: node.startIndex,
          endIndex: node.endIndex,
          startPosition: node.startPosition,
          endPosition: node.endPosition,
        }));
      if (ranges.length === 0) continue;
      const key = `${depth}:${injectedId}:${ranges.map((range) => `${range.startIndex}-${range.endIndex}`).join(",")}`;
      let injected = document.injected.get(key);
      if (!injected) {
        if (document.injected.size >= MAX_INJECTED_TREES) this.clearInjected(document);
        const injectedGrammar = await this.grammar(injectedId);
        injected = this.parse(injectedGrammar.language, document.text, null, ranges);
        document.injected.set(key, injected);
      }
      const rangeFrom = Math.max(from, ranges[0]!.startIndex);
      const rangeTo = Math.min(to, ranges[ranges.length - 1]!.endIndex);
      await this.collect(document, injectedId, injected, depth + 1, rangeFrom, rangeTo, spans);
    }
  }

  /** Flat `[from, to]` pairs of foldable regions (from the end of the first line), sorted by `from`. */
  async folds(docId: string): Promise<Uint32Array> {
    const document = this.documents.get(docId);
    if (!document) return new Uint32Array();
    const grammar = await this.grammar(document.languageId);
    if (!grammar.folds) return new Uint32Array();
    const text = document.text;
    const byStart = new Map<number, number>();
    for (const capture of grammar.folds.captures(document.tree.rootNode)) {
      const node = capture.node;
      if (node.endPosition.row <= node.startPosition.row) continue;
      const lineEnd = text.indexOf("\n", node.startIndex);
      if (lineEnd === -1) continue;
      let end = node.endIndex;
      // Keep a closing bracket on its own line visible, like CodeMirror's own folds.
      const last = node.lastChild;
      if (last && !last.isNamed && last.startPosition.row === node.endPosition.row && last.endIndex - last.startIndex <= 2) {
        end = last.startIndex;
      }
      if (end <= lineEnd) continue;
      const existing = byStart.get(lineEnd);
      if (existing === undefined || existing < end) byStart.set(lineEnd, end);
      if (byStart.size >= MAX_FOLD_RANGES) break;
    }
    const starts = [...byStart.keys()].sort((a, b) => a - b);
    const result = new Uint32Array(starts.length * 2);
    starts.forEach((start, index) => {
      result[index * 2] = start;
      result[index * 2 + 1] = byStart.get(start)!;
    });
    return result;
  }
}
