// How the bundled grammars' upstream queries are combined (specs/file-editor.md, "Syntax
// highlighting"). The JavaScript-family queries are written for "the later pattern wins", so the
// more specific file comes later; CSS and JSON list specific patterns first. Shared by the worker
// and the tests.
import { TREE_SITTER_FOLD_QUERIES } from "./treeSitterFoldQueries.js";
import type { TreeSitterGrammarSources } from "./treeSitterEngine.js";
import type { TreeSitterLanguageId } from "./treeSitterLanguages.js";

export interface BundledQuerySources {
  javascriptHighlights: string;
  javascriptJsxHighlights: string;
  javascriptParamsHighlights: string;
  javascriptInjections: string;
  typescriptHighlights: string;
  htmlHighlights: string;
  htmlInjections: string;
  cssHighlights: string;
  jsonHighlights: string;
  pythonHighlights: string;
}

export function bundledGrammarSources(
  wasm: Record<TreeSitterLanguageId, () => Promise<Uint8Array>>,
  queries: BundledQuerySources,
): TreeSitterGrammarSources {
  const javascript = [queries.javascriptHighlights, queries.javascriptJsxHighlights, queries.javascriptParamsHighlights].join("\n");
  // The JavaScript parameter query matches `formal_parameters` children that TypeScript wraps in
  // `required_parameter`; the TypeScript query captures parameters itself.
  const typescript = [queries.javascriptHighlights, queries.typescriptHighlights].join("\n");
  const tsx = [queries.javascriptHighlights, queries.javascriptJsxHighlights, queries.typescriptHighlights].join("\n");
  return {
    javascript: { loadWasm: wasm.javascript, highlights: javascript, injections: queries.javascriptInjections, folds: TREE_SITTER_FOLD_QUERIES.javascript },
    typescript: { loadWasm: wasm.typescript, highlights: typescript, injections: queries.javascriptInjections, folds: TREE_SITTER_FOLD_QUERIES.typescript },
    tsx: { loadWasm: wasm.tsx, highlights: tsx, injections: queries.javascriptInjections, folds: TREE_SITTER_FOLD_QUERIES.tsx },
    html: { loadWasm: wasm.html, highlights: queries.htmlHighlights, injections: queries.htmlInjections, folds: TREE_SITTER_FOLD_QUERIES.html, precedence: "first" },
    css: { loadWasm: wasm.css, highlights: queries.cssHighlights, folds: TREE_SITTER_FOLD_QUERIES.css, precedence: "first" },
    json: { loadWasm: wasm.json, highlights: queries.jsonHighlights, folds: TREE_SITTER_FOLD_QUERIES.json, precedence: "first" },
    python: { loadWasm: wasm.python, highlights: queries.pythonHighlights, folds: TREE_SITTER_FOLD_QUERIES.python },
  };
}
