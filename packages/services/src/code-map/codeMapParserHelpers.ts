// Pure syntax-tree helpers shared by the bounded code-map extraction walk.
import { CODE_MAP_SIGNATURE_MAX_CHARS, type CodeMapLanguage } from "@orvlet/shared";
import type { Node as SyntaxNode } from "web-tree-sitter";

export interface ParserAncestor {
  type: string;
  field: string | null;
  defaultExport?: boolean;
}

export function lineText(lines: readonly string[], row: number): string {
  const text = (lines[row] ?? "").trim();
  return text.length > CODE_MAP_SIGNATURE_MAX_CHARS ? `${text.slice(0, CODE_MAP_SIGNATURE_MAX_CHARS - 1)}…` : text;
}

export function stringValue(node: SyntaxNode | null): string | undefined {
  if (!node) return undefined;
  if (node.type === "string" || node.type === "template_string") {
    const fragment = node.namedChildren.find((child) => child?.type === "string_fragment" || child?.type === "string_content");
    if (fragment) return fragment.text;
    const raw = node.text;
    return raw.length >= 2 ? raw.slice(1, -1) : undefined;
  }
  return undefined;
}

export function calledName(node: SyntaxNode | null): string | undefined {
  if (!node) return undefined;
  if (node.type === "identifier" || node.type === "type_identifier") return node.text;
  if (node.type === "member_expression") return node.childForFieldName("property")?.text;
  if (node.type === "attribute") return node.childForFieldName("attribute")?.text;
  // Rust: `self.store.get()` and `Store::new()`.
  if (node.type === "field_expression") return node.childForFieldName("field")?.text;
  if (node.type === "scoped_identifier") return node.childForFieldName("name")?.text;
  return undefined;
}

export function isTopLevelDeclarator(ancestors: readonly ParserAncestor[], language: CodeMapLanguage): boolean {
  if (language === "python") return false;
  const declaration = ancestors.at(-1);
  if (!declaration || (declaration.type !== "lexical_declaration" && declaration.type !== "variable_declaration")) return false;
  const holder = ancestors.at(-2);
  return holder?.type === "program" || (holder?.type === "export_statement" && ancestors.at(-3)?.type === "program");
}

export function pythonModuleAssignment(node: SyntaxNode, ancestors: readonly ParserAncestor[]): SyntaxNode | undefined {
  // module-level `NAME = …`: expression_statement > assignment(left: identifier) directly under module.
  if (node.type !== "assignment") return undefined;
  if (ancestors.at(-1)?.type !== "expression_statement" || ancestors.at(-2)?.type !== "module") return undefined;
  const left = node.childForFieldName("left");
  return left?.type === "identifier" ? left : undefined;
}

export function memberRole(field: string | null, ancestors: readonly ParserAncestor[]): "none" | "called" | "uncalled" {
  const parent = ancestors.at(-1);
  if (!parent) return "none";
  const member = (parent.type === "member_expression" && field === "property") || (parent.type === "attribute" && field === "attribute");
  if (!member) return "none";
  const call = ancestors.at(-2);
  return (call?.type === "call_expression" || call?.type === "call") && parent.field === "function" ? "called" : "uncalled";
}

export function namespacePrefixes(objectText: string | undefined, imports: ReadonlySet<string>): string[] {
  if (!objectText) return [];
  const prefixes: string[] = [];
  if (imports.has(objectText)) prefixes.push(objectText);
  for (let dot = objectText.indexOf("."); dot >= 0; dot = objectText.indexOf(".", dot + 1)) {
    const prefix = objectText.slice(0, dot);
    if (imports.has(prefix)) prefixes.push(prefix);
  }
  return prefixes;
}

export function hasExportKeyword(type: string, ancestors: readonly ParserAncestor[]): boolean {
  const holder = type === "variable_declarator" ? ancestors.at(-2) : ancestors.at(-1);
  return holder?.type === "export_statement";
}
