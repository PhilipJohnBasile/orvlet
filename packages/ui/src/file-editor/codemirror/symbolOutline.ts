// Document symbol outline collection & filtering for Go to Symbol (specs/file-editor.md):
// 1. LSP `textDocument/documentSymbol` when an attached language server supports it.
// 2. Shared Tree-sitter worker (`type: "symbols"`) for bundled grammars (even when untrusted/offline).
// 3. Markdown ATX headings for `.md` / `.markdown`.
import { LSPPlugin } from "@codemirror/lsp-client";
import type { EditorView } from "@codemirror/view";
import { createTreeSitterWorker } from "./editorSetup.js";
import type { TreeSitterWorkerLike } from "./treeSitterHighlighting.js";
import { treeSitterLanguageForFileName, type TreeSitterLanguageId } from "./treeSitterLanguages.js";
import { parseTreeSitterResponse } from "./treeSitterProtocol.js";
import { DOCUMENT_OUTLINE_MAX_SYMBOLS, type DocumentOutlineSymbol } from "./treeSitterSyntaxOutline.js";

const LSP_SYMBOL_KINDS: Record<number, string> = {
  1: "file",
  2: "module",
  3: "namespace",
  4: "package",
  5: "class",
  6: "method",
  7: "property",
  8: "field",
  9: "constructor",
  10: "enum",
  11: "interface",
  12: "function",
  13: "variable",
  14: "constant",
  15: "string",
  16: "number",
  17: "boolean",
  18: "array",
  19: "object",
  20: "key",
  21: "null",
  22: "member",
  23: "struct",
  24: "event",
  25: "operator",
  26: "type",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function positionOfRange(range: unknown): { line: number; column: number } | null {
  if (!isRecord(range) || !isRecord(range.start)) return null;
  const line = range.start.line;
  const character = range.start.character;
  if (typeof line !== "number" || !Number.isInteger(line) || line < 0) return null;
  if (typeof character !== "number" || !Number.isInteger(character) || character < 0) return null;
  return { line: line + 1, column: character + 1 };
}

/** Normalizes LSP `DocumentSymbol[]` (hierarchical) or `SymbolInformation[]` (flat). */
export function normalizeLspDocumentSymbols(
  result: unknown,
  limit = DOCUMENT_OUTLINE_MAX_SYMBOLS,
): DocumentOutlineSymbol[] {
  if (!Array.isArray(result)) return [];
  const cap = Math.max(1, Math.min(DOCUMENT_OUTLINE_MAX_SYMBOLS, limit));
  const out: DocumentOutlineSymbol[] = [];

  const visit = (item: unknown, container?: string) => {
    if (out.length >= cap || !isRecord(item) || typeof item.name !== "string") return;
    const name = item.name.trim().slice(0, 160);
    if (!name) return;
    const kind = typeof item.kind === "number" ? (LSP_SYMBOL_KINDS[item.kind] ?? "symbol") : "symbol";
    const locRange = isRecord(item.location) ? item.location.range : undefined;
    const pos = positionOfRange(item.selectionRange ?? item.range ?? locRange);
    if (!pos) return;
    const itemContainer =
      typeof item.containerName === "string" && item.containerName.trim()
        ? item.containerName.trim().slice(0, 200)
        : container;
    out.push({
      kind,
      name,
      ...(itemContainer ? { container: itemContainer } : {}),
      line: pos.line,
      column: pos.column,
    });
    if (Array.isArray(item.children)) {
      const nextContainer = itemContainer ? `${itemContainer} › ${name}` : name;
      for (const child of item.children) visit(child, nextContainer);
    }
  };

  for (const entry of result) visit(entry);
  return out;
}

/** Parses Markdown ATX headings (`#`..`######`), skipping fenced code blocks. */
export function parseMarkdownHeadingSymbols(
  text: string,
  limit = DOCUMENT_OUTLINE_MAX_SYMBOLS,
): DocumentOutlineSymbol[] {
  const cap = Math.max(1, Math.min(DOCUMENT_OUTLINE_MAX_SYMBOLS, limit));
  const symbols: DocumentOutlineSymbol[] = [];
  const stack: Array<{ level: number; name: string }> = [];
  let fenceChar: string | null = null;
  let fenceLen = 0;

  const lines = text.split("\n");
  for (let index = 0; index < lines.length && symbols.length < cap; index += 1) {
    const line = lines[index]!;
    const fence = /^\s{0,3}(`{3,}|~{3,})/u.exec(line);
    if (fence) {
      const marker = fence[1]!;
      if (!fenceChar) {
        fenceChar = marker[0]!;
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen && /^\s*$/u.test(line.slice(fence[0].length))) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }
    if (fenceChar) continue;
    const match = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/u.exec(line);
    if (!match) continue;
    const level = match[1]!.length;
    const name = match[2]!.trim().slice(0, 160);
    if (!name) continue;
    while (stack.length > 0 && stack[stack.length - 1]!.level >= level) stack.pop();
    const container = stack.length > 0 ? stack.map((item) => item.name).join(" › ") : undefined;
    symbols.push({
      kind: `h${level}`,
      name,
      ...(container ? { container } : {}),
      line: index + 1,
      column: 1,
    });
    stack.push({ level, name });
  }
  return symbols;
}

let symbolRequestSequence = 0;

/** Queries the shared Tree-sitter worker for all declarations in `text`. */
export function listTreeSitterSymbolsInWorker(
  languageId: TreeSitterLanguageId,
  text: string,
  createWorker: () => TreeSitterWorkerLike = createTreeSitterWorker,
  timeoutMs = 8_000,
): Promise<DocumentOutlineSymbol[]> {
  const docId = `outline-${++symbolRequestSequence}`;
  let worker: TreeSitterWorkerLike | null = null;
  return new Promise((resolve, reject) => {
    const finish = (fn: () => void) => {
      clearTimeout(timer);
      worker?.terminate();
      fn();
    };
    const timer = setTimeout(() => finish(() => reject(new Error("Symbol outline timed out."))), timeoutMs);
    try {
      worker = createWorker();
    } catch (error) {
      clearTimeout(timer);
      reject(error);
      return;
    }
    worker.addEventListener("message", (event: MessageEvent) => {
      const response = parseTreeSitterResponse(event.data);
      if (!response || !("docId" in response) || response.docId !== docId) return;
      if (response.type === "symbols") finish(() => resolve(response.symbols));
      else if (response.type === "failed") finish(() => reject(new Error(response.message)));
    });
    worker.addEventListener("error", () => finish(() => reject(new Error("The syntax worker stopped."))));
    worker.postMessage({ type: "symbols", docId, languageId, text });
  });
}

export interface OutlineCollectionResult {
  source: "lsp" | "tree-sitter" | "markdown" | "none";
  symbols: DocumentOutlineSymbol[];
}

/** Collects document symbols for an open editor view (LSP first, then Tree-sitter, then Markdown). */
export async function collectEditorSymbols(
  view: EditorView,
  fileName: string,
): Promise<OutlineCollectionResult> {
  const plugin = LSPPlugin.get(view);
  if (plugin && plugin.client.serverCapabilities?.documentSymbolProvider) {
    try {
      plugin.client.sync();
      const raw = await plugin.client.request("textDocument/documentSymbol", {
        textDocument: { uri: plugin.uri },
      });
      return { source: "lsp", symbols: normalizeLspDocumentSymbols(raw) };
    } catch {
      // Fall back to local syntax outline if the server rejects or times out.
    }
  }
  const text = view.state.doc.toString();
  const treeSitterId = treeSitterLanguageForFileName(fileName);
  if (treeSitterId) {
    const symbols = await listTreeSitterSymbolsInWorker(treeSitterId, text);
    return { source: "tree-sitter", symbols };
  }
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".md") || lower.endsWith(".markdown")) {
    return { source: "markdown", symbols: parseMarkdownHeadingSymbols(text) };
  }
  return { source: "none", symbols: [] };
}

/** Filters symbols by case-insensitive substring or subsequence match, ranked by match quality. */
export function filterOutlineSymbols(
  symbols: readonly DocumentOutlineSymbol[],
  rawQuery: string,
): DocumentOutlineSymbol[] {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return [...symbols];
  const scored: Array<{ symbol: DocumentOutlineSymbol; score: number; index: number }> = [];
  symbols.forEach((symbol, index) => {
    const name = symbol.name.toLowerCase();
    const full = `${symbol.kind} ${symbol.container ?? ""} ${symbol.name}`.toLowerCase();
    if (name === query) {
      scored.push({ symbol, score: 0, index });
      return;
    }
    if (name.startsWith(query)) {
      scored.push({ symbol, score: 1, index });
      return;
    }
    const subIdx = name.indexOf(query);
    if (subIdx >= 0) {
      scored.push({ symbol, score: 2 + subIdx * 0.001, index });
      return;
    }
    if (full.includes(query)) {
      scored.push({ symbol, score: 3, index });
      return;
    }
    // Subsequence match on symbol name.
    let qi = 0;
    for (let si = 0; si < name.length && qi < query.length; si += 1) {
      if (name[si] === query[qi]) qi += 1;
    }
    if (qi === query.length) {
      scored.push({ symbol, score: 4, index });
    }
  });
  scored.sort((a, b) => a.score - b.score || a.index - b.index);
  return scored.map((entry) => entry.symbol);
}

const LANGUAGE_LABELS: Record<string, string> = {
  ts: "TypeScript",
  mts: "TypeScript",
  cts: "TypeScript",
  tsx: "TSX",
  js: "JavaScript",
  mjs: "JavaScript",
  cjs: "JavaScript",
  jsx: "JSX",
  py: "Python",
  pyi: "Python",
  pyw: "Python",
  rs: "Rust",
  go: "Go",
  swift: "Swift",
  c: "C",
  h: "C / C++",
  cc: "C++",
  cpp: "C++",
  cxx: "C++",
  hpp: "C++",
  hh: "C++",
  m: "Objective-C",
  mm: "Objective-C++",
  java: "Java",
  kt: "Kotlin",
  rb: "Ruby",
  php: "PHP",
  cs: "C#",
  html: "HTML",
  htm: "HTML",
  css: "CSS",
  scss: "SCSS",
  less: "Less",
  json: "JSON",
  jsonc: "JSONC",
  jsonl: "JSONL",
  ndjson: "NDJSON",
  md: "Markdown",
  markdown: "Markdown",
  yaml: "YAML",
  yml: "YAML",
  toml: "TOML",
  xml: "XML",
  svg: "SVG",
  sql: "SQL",
  sh: "Shell",
  bash: "Shell",
  zsh: "Shell",
  tex: "LaTeX",
  dockerfile: "Dockerfile",
  makefile: "Makefile",
};

/** Human-readable language label for the editor status bar. */
export function languageDisplayNameForFile(fileName: string): string {
  const base = (fileName.split(/[\\/]/u).pop() ?? fileName).toLowerCase();
  if (LANGUAGE_LABELS[base]) return LANGUAGE_LABELS[base]!;
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "Plain text";
  const ext = base.slice(dot + 1);
  return LANGUAGE_LABELS[ext] ?? ext.toUpperCase();
}
