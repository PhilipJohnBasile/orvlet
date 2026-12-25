// Static import bindings extracted alongside a built code map (specs/next-edit-import-bindings-v153-row-1236.md).
import type { Node as SyntaxNode } from "web-tree-sitter";

export interface ExtractedImportBinding {
  kind: "named" | "namespace" | "default" | "reexport";
  /** Exported name for a named binding; for a re-export the name in the source module (`*` for `export *`). */
  importedName?: string;
  /** Name used in this file. For namespace imports, may be dotted (`import package.module`). */
  localName: string;
  /** Member spellings accessed through this namespace in the indexed file. */
  memberNames?: string[];
}

export function pythonImports(node: SyntaxNode): string[] {
  if (node.type === "import_statement") {
    return node.namedChildren.flatMap((child) => {
      if (child?.type === "dotted_name") return [child.text];
      if (child?.type === "aliased_import") return [child.childForFieldName("name")?.text ?? ""].filter(Boolean);
      return [];
    });
  }
  if (node.type === "import_from_statement") {
    const module = node.childForFieldName("module_name");
    if (!module) return [];
    if (module.type !== "relative_import") return [module.text];
    // `from . import a, b` names modules of the package; `from .x import y` names `.x`.
    const prefix = module.namedChildren.find((child) => child?.type === "import_prefix")?.text ?? ".";
    const dotted = module.namedChildren.find((child) => child?.type === "dotted_name")?.text;
    if (dotted) return [`${prefix}${dotted}`];
    return node.childrenForFieldName("name").flatMap((name) => {
      const text = name?.type === "aliased_import" ? name.childForFieldName("name")?.text : name?.text;
      return text ? [`${prefix}${text}`] : [];
    });
  }
  return [];
}

function importedName(node: SyntaxNode): string {
  return node.type === "aliased_import" ? node.childForFieldName("name")?.text ?? "" : node.text;
}

function localImportName(node: SyntaxNode): string {
  if (node.type !== "aliased_import") return node.text;
  return node.childForFieldName("alias")?.text ?? node.childForFieldName("name")?.text ?? "";
}

/**
 * Bindings of an ES `export ... from "x"`: `export { a as b } from` re-exports `a` as `b`, and
 * `export * from` re-exports every name (`*`). `export * as ns from` stays a plain import edge.
 */
export function javascriptReexportBindings(node: SyntaxNode): ExtractedImportBinding[] {
  if (!node.childForFieldName("source")) return [];
  const clause = node.namedChildren.find((child) => child?.type === "export_clause");
  if (clause) {
    return clause.namedChildren.flatMap((specifier) => {
      if (specifier?.type !== "export_specifier") return [];
      const name = specifier.childForFieldName("name")?.text;
      const exportedName = specifier.childForFieldName("alias")?.text ?? name;
      return name && exportedName ? [{ kind: "reexport" as const, importedName: name, localName: exportedName }] : [];
    });
  }
  const hasNamespaceExport = node.namedChildren.some((child) => child?.type === "namespace_export");
  const isStar = node.children.some((child) => child?.type === "*");
  return isStar && !hasNamespaceExport ? [{ kind: "reexport", importedName: "*", localName: "*" }] : [];
}

/** Bindings in an ES module import; re-exports are handled by `javascriptReexportBindings`. */
export function javascriptImportBindings(node: SyntaxNode): ExtractedImportBinding[] {
  const clause = node.namedChildren.find((child) => child?.type === "import_clause");
  if (!clause) return [];
  const bindings: ExtractedImportBinding[] = [];
  for (const child of clause.namedChildren) {
    if (child?.type === "identifier") {
      bindings.push({ kind: "default", localName: child.text });
    } else if (child?.type === "namespace_import") {
      const localName = child.namedChildren.at(-1)?.text;
      if (localName) bindings.push({ kind: "namespace", localName });
    } else if (child?.type === "named_imports") {
      for (const specifier of child.namedChildren) {
        if (specifier?.type !== "import_specifier") continue;
        const name = specifier.childForFieldName("name")?.text;
        const localName = specifier.childForFieldName("alias")?.text ?? name;
        if (name && localName) bindings.push({ kind: "named", importedName: name, localName });
      }
    }
  }
  return bindings;
}

/** CommonJS names assigned directly from `require("…")`, including destructured exports. */
export function javascriptRequireBindings(declarator: SyntaxNode | undefined): ExtractedImportBinding[] {
  if (declarator?.type !== "variable_declarator") return [];
  const name = declarator.childForFieldName("name");
  if (name?.type === "identifier") return [{ kind: "namespace", localName: name.text }];
  if (name?.type !== "object_pattern") return [];
  return name.namedChildren.flatMap((child) => {
    if (child?.type === "pair_pattern") {
      const importedName = child.childForFieldName("key")?.text;
      const localName = child.childForFieldName("value")?.text ?? importedName;
      return importedName && localName ? [{ kind: "named" as const, importedName, localName }] : [];
    }
    if (child?.type === "shorthand_property_identifier_pattern") {
      return [{ kind: "named" as const, importedName: child.text, localName: child.text }];
    }
    return [];
  });
}

/** Static Python bindings paired with the module paths already returned by `pythonImports`. */
export function pythonImportRecords(node: SyntaxNode): { specifier: string; bindings: ExtractedImportBinding[] }[] {
  const specifiers = pythonImports(node);
  if (node.type === "import_statement") {
    return node.namedChildren.flatMap((item) => {
      if (item?.type !== "dotted_name" && item?.type !== "aliased_import") return [];
      const specifier = importedName(item);
      const localName = localImportName(item);
      return specifier && localName ? [{ specifier, bindings: [{ kind: "namespace", localName }] }] : [];
    });
  }
  if (node.type !== "import_from_statement") return [];
  const module = node.childForFieldName("module_name");
  if (!module) return [];
  const names = node.childrenForFieldName("name");
  const relativeModuleHasPath = module.type === "relative_import" && module.namedChildren.some((child) => child?.type === "dotted_name");
  if (module.type === "relative_import" && !relativeModuleHasPath) {
    return names.flatMap((item, index) => {
      if (!item) return [];
      const localName = localImportName(item);
      const specifier = specifiers[index];
      return localName && specifier ? [{ specifier, bindings: [{ kind: "namespace", localName }] }] : [];
    });
  }
  const bindings = names.flatMap((item) => {
    if (!item) return [];
    const name = importedName(item);
    const localName = localImportName(item);
    return name && name !== "*" && localName ? [{ kind: "named" as const, importedName: name, localName }] : [];
  });
  return [{ specifier: module.text, bindings }];
}
