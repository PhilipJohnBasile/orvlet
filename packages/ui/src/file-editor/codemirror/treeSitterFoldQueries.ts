// Fold queries for the bundled Tree-sitter grammars (specs/file-editor.md, "Syntax highlighting").
// Orvlet's own: each lists the node types that fold when they span more than one line. The
// grammars' npm packages ship highlight and injection queries but no fold queries.
import type { TreeSitterLanguageId } from "./treeSitterLanguages.js";

const ECMASCRIPT_NODES = [
  "statement_block",
  "class_body",
  "object",
  "array",
  "object_pattern",
  "array_pattern",
  "template_string",
  "switch_body",
  "arguments",
  "formal_parameters",
  "named_imports",
  "comment",
];

function foldQuery(nodes: readonly string[]): string {
  return `[\n${nodes.map((node) => `  (${node})`).join("\n")}\n] @fold\n`;
}

export const TREE_SITTER_FOLD_QUERIES: Record<TreeSitterLanguageId, string> = {
  javascript: foldQuery([...ECMASCRIPT_NODES, "jsx_element"]),
  typescript: foldQuery([...ECMASCRIPT_NODES, "interface_body", "enum_body", "object_type"]),
  tsx: foldQuery([...ECMASCRIPT_NODES, "interface_body", "enum_body", "object_type", "jsx_element"]),
  html: foldQuery(["element", "script_element", "style_element", "comment"]),
  css: foldQuery(["block", "comment"]),
  json: foldQuery(["object", "array"]),
  python: foldQuery([
    "function_definition",
    "class_definition",
    "if_statement",
    "for_statement",
    "while_statement",
    "with_statement",
    "try_statement",
    "match_statement",
    "dictionary",
    "list",
    "set",
    "tuple",
    "string",
  ]),
};
