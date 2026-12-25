// Tree-sitter extraction for the code map (specs/code-map.md, "Extraction (Tree-sitter)"). One walk
// of the syntax tree records definitions with their enclosing definition, referenced names, calls,
// import specifiers and static import bindings. The grammars are the file editor's bundled WASM.
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { Language, Parser, type Node as SyntaxNode, type Tree, type TreeCursor } from "web-tree-sitter";
import {
  CODE_MAP_MAX_CALLS_PER_FILE,
  CODE_MAP_MAX_DEFINITIONS_PER_FILE,
  CODE_MAP_MAX_IMPORTS_PER_FILE,
  CODE_MAP_MAX_REFERENCE_NAMES_PER_FILE,
  CODE_MAP_TREE_SITTER_WASM_DIR_ENV,
  type CodeMapDefinitionKind,
  type CodeMapLanguage,
} from "@orvlet/shared";
import { sharedExtractionWorker } from "../extraction/extractionWorkerClient.js";
import { javascriptImportBindings, javascriptReexportBindings, javascriptRequireBindings, pythonImportRecords, type ExtractedImportBinding } from "./codeMapImportBindings.js";
import { calledName, hasExportKeyword, isTopLevelDeclarator, lineText, memberRole, namespacePrefixes, pythonModuleAssignment, stringValue, type ParserAncestor } from "./codeMapParserHelpers.js";

export const CODE_MAP_PARSING_UNAVAILABLE = "Code map parsing is not available in this build.";

export interface ExtractedDefinition {
  name: string;
  kind: CodeMapDefinitionKind;
  /** 1-based, inclusive. */
  line: number;
  endLine: number;
  signature: string;
  /** Index of the enclosing definition in the same file. */
  parent?: number;
  /** Top-level definition other files can use: exported (ESM), or any in a file without ESM exports. */
  exported?: boolean;
  /** A top-level `export default` definition, imported using a local name rather than its name. */
  defaultExport?: boolean;
}

export interface ExtractedCodeFile {
  definitions: ExtractedDefinition[];
  /** Bare names (`createStore`, `Store`) and member calls as `.name` (`.get` for `store.get()`). */
  references: Record<string, number>;
  /** [caller definition index or -1 for module code, called name]. */
  calls: [number, string][];
  imports: string[];
  /** Static import bindings keyed by their specifier. */
  importBindings?: Record<string, ExtractedImportBinding[]>;
  /** The walk stopped at the nesting or node limit; what was reached is kept. */
  truncated?: boolean;
}

const GRAMMAR_FILES: Record<CodeMapLanguage, { packageName: string; file: string }> = {
  typescript: { packageName: "tree-sitter-typescript", file: "tree-sitter-typescript.wasm" },
  tsx: { packageName: "tree-sitter-typescript", file: "tree-sitter-tsx.wasm" },
  javascript: { packageName: "tree-sitter-javascript", file: "tree-sitter-javascript.wasm" },
  python: { packageName: "tree-sitter-python", file: "tree-sitter-python.wasm" },
  rust: { packageName: "tree-sitter-rust", file: "tree-sitter-rust.wasm" },
  java: { packageName: "tree-sitter-java", file: "tree-sitter-java.wasm" },
};

const require = createRequire(import.meta.url);

/** The packaged folder named by Main, else the module next to this source (development and tests). */
function wasmPath(packageName: string, file: string): string {
  const folder = process.env[CODE_MAP_TREE_SITTER_WASM_DIR_ENV]?.trim();
  if (folder) return join(folder, packageName, file);
  return require.resolve(`${packageName}/${file}`);
}

let runtime: Promise<void> | null = null;
const languages = new Map<CodeMapLanguage, Promise<Language>>();

function initRuntime(): Promise<void> {
  runtime ??= (async () => {
    let path: string;
    try {
      path = wasmPath("web-tree-sitter", "tree-sitter.wasm");
    } catch {
      throw new Error(CODE_MAP_PARSING_UNAVAILABLE);
    }
    await Parser.init({ locateFile: () => path });
  })();
  runtime.catch(() => {
    runtime = null;
  });
  return runtime;
}

async function loadLanguage(language: CodeMapLanguage): Promise<Language> {
  let loaded = languages.get(language);
  if (!loaded) {
    loaded = (async () => {
      await initRuntime();
      const { packageName, file } = GRAMMAR_FILES[language];
      let bytes: Uint8Array;
      try {
        bytes = new Uint8Array(await readFile(wasmPath(packageName, file)));
      } catch {
        throw new Error(CODE_MAP_PARSING_UNAVAILABLE);
      }
      return Language.load(bytes);
    })();
    loaded.catch(() => languages.delete(language));
    languages.set(language, loaded);
  }
  return loaded;
}

/** A parser per language, reused across files of one run. */
export interface CodeMapParser {
  parse(text: string, language: CodeMapLanguage): Promise<ExtractedCodeFile>;
  dispose(): void;
}

/** Time budget for parsing and extracting one file in the worker. */
export const CODE_MAP_PARSE_BUDGET_MS = 10_000;

/**
 * The Host's parser: each file is parsed in the extraction worker thread, never on the Host's event
 * loop, within {@link CODE_MAP_PARSE_BUDGET_MS}; a file over budget fails with ExtractionTimeoutError.
 */
export async function createCodeMapParser(): Promise<CodeMapParser> {
  const worker = sharedExtractionWorker();
  return {
    parse: (text, language) => worker.run<ExtractedCodeFile>({ kind: "parse", text, language }, CODE_MAP_PARSE_BUDGET_MS),
    dispose() {},
  };
}

/** Parses in the calling thread (the extraction worker itself, and extraction tests). */
export async function createInProcessCodeMapParser(): Promise<CodeMapParser> {
  await initRuntime();
  const parser = new Parser();
  return {
    async parse(text, language) {
      parser.setLanguage(await loadLanguage(language));
      const tree = parser.parse(text);
      if (!tree) throw new Error("Parsing was cancelled.");
      try {
        return extractFromTree(tree, text, language);
      } finally {
        tree.delete();
      }
    },
    dispose() {
      parser.delete();
    },
  };
}

const DEFINITION_NODES: Record<string, CodeMapDefinitionKind> = {
  function_declaration: "function",
  generator_function_declaration: "function",
  function_signature: "function",
  class_declaration: "class",
  abstract_class_declaration: "class",
  method_definition: "method",
  method_signature: "method",
  abstract_method_signature: "method",
  interface_declaration: "interface",
  type_alias_declaration: "type",
  enum_declaration: "enum",
  internal_module: "namespace",
  module: "namespace",
  // Python
  function_definition: "function",
  class_definition: "class",
  // Rust (a function inside an `impl` or a trait is a method)
  function_item: "function",
  function_signature_item: "function",
  struct_item: "class",
  union_item: "class",
  enum_item: "enum",
  trait_item: "interface",
  type_item: "type",
  mod_item: "namespace",
  // Java (class, interface and enum declarations share the TypeScript node names)
  method_declaration: "method",
  constructor_declaration: "method",
  record_declaration: "class",
  annotation_type_declaration: "interface",
};

/** Languages whose top-level definitions are always visible to other files (no export statement). */
const ALWAYS_EXPORTED: ReadonlySet<CodeMapLanguage> = new Set(["python", "rust", "java"]);

const REFERENCE_NODES = new Set([
  "identifier",
  "type_identifier",
  "property_identifier",
  "shorthand_property_identifier",
]);

const FUNCTION_VALUES = new Set(["arrow_function", "function_expression", "function", "generator_function"]);

/** An ancestor on the explicit cursor path; the node avoids climbing parent pointers during extraction. */
interface Ancestor extends ParserAncestor {
  node: SyntaxNode;
}

/** Deeper subtrees are not walked (linear time and bounded memory on pathological nesting). */
export const CODE_MAP_MAX_NESTING = 1_000;
/** Named nodes visited per file at most. */
export const CODE_MAP_MAX_NODES = 1_000_000;

/**
 * How a name is used as an object member: `store.get()` is a member call, `options.id` an uncalled
 * member access, anything else not a member. Field accesses name whatever object is at hand and
 * would credit any definition with that name, so only member calls count as references (of
 * methods), and bare names count as references of top-level definitions. Decided from the walk's
 * ancestors, never by climbing `node.parent` (which costs time proportional to the depth).
 */
export function extractFromTree(tree: Tree, text: string, language: CodeMapLanguage): ExtractedCodeFile {
  const lines = text.split("\n");
  const definitions: ExtractedDefinition[] = [];
  const references = new Map<string, number>();
  const calls = new Set<string>();
  const callList: [number, string][] = [];
  const imports = new Set<string>();
  const importBindings = new Map<string, ExtractedImportBinding[]>();
  const namespaceImports = new Set<string>();
  const namespaceImportBindings = new Map<string, ExtractedImportBinding[]>();
  const namespaceMemberCandidates = new Map<string, Map<string, number>>();
  let namespaceMemberCount = 0;
  let indexedNamespaceMemberCount = 0;
  let importBindingCount = 0;
  // Keep binding data below the file's syntax-node budget even for generated import lists.
  const maxImportBindings = 4_000;
  /** Node ids of identifiers that name a definition. */
  const definitionNameIds = new Set<number>();
  /** Enclosing definitions: index and the end byte of its node. */
  const scope: { index: number; end: number }[] = [];
  /** Top-level definitions written with `export`, and names in `export { a, b as c }`. */
  const exportedDefinitions = new Set<number>();
  const exportedNames = new Set<string>();
  let hasEsmExport = false;
  let hasEsmImport = false;

  const enclosing = (): number | undefined => scope.at(-1)?.index;
  let ancestors: Ancestor[] = [];
  const addDefinition = (node: SyntaxNode, nameNode: SyntaxNode, kind: CodeMapDefinitionKind): void => {
    if (definitions.length >= CODE_MAP_MAX_DEFINITIONS_PER_FILE) return;
    const parent = enclosing();
    const parentKind = parent !== undefined ? definitions[parent]?.kind : undefined;
    const resolvedKind: CodeMapDefinitionKind =
      kind === "function" && (parentKind === "class" || parentKind === "interface" || ancestors.some((ancestor) => ancestor.type === "impl_item"))
        ? "method"
        : kind;
    definitions.push({
      name: nameNode.text,
      kind: resolvedKind,
      line: node.startPosition.row + 1,
      endLine: node.endPosition.row + 1,
      signature: lineText(lines, node.startPosition.row),
      ...(parent !== undefined ? { parent } : {}),
    });
    definitionNameIds.add(nameNode.id);
    if (parent === undefined && !ALWAYS_EXPORTED.has(language) && hasExportKeyword(node.type, ancestors)) {
      exportedDefinitions.add(definitions.length - 1);
      if (ancestors.some((ancestor) => ancestor.defaultExport)) definitions[definitions.length - 1]!.defaultExport = true;
    }
    scope.push({ index: definitions.length - 1, end: node.endIndex });
  };
  const addCall = (name: string | undefined): void => {
    if (!name || callList.length >= CODE_MAP_MAX_CALLS_PER_FILE) return;
    const caller = enclosing() ?? -1;
    const key = `${caller}\u0000${name}`;
    if (calls.has(key)) return;
    calls.add(key);
    callList.push([caller, name]);
  };
  const addImport = (specifier: string | undefined, bindings: readonly ExtractedImportBinding[] = []): void => {
    if (!specifier || (!imports.has(specifier) && imports.size >= CODE_MAP_MAX_IMPORTS_PER_FILE)) return;
    imports.add(specifier);
    let stored = importBindings.get(specifier);
    if (!stored) {
      stored = [];
      importBindings.set(specifier, stored);
    }
    const seen = new Set(stored.map((binding) => `${binding.kind}\u0000${binding.importedName ?? ""}\u0000${binding.localName}`));
    for (const binding of bindings) {
      const key = `${binding.kind}\u0000${binding.importedName ?? ""}\u0000${binding.localName}`;
      if (seen.has(key) || importBindingCount >= maxImportBindings) continue;
      stored.push(binding);
      seen.add(key);
      importBindingCount += 1;
      if (binding.kind === "namespace") {
        namespaceImports.add(binding.localName);
        const byName = namespaceImportBindings.get(binding.localName);
        if (byName) byName.push(binding);
        else namespaceImportBindings.set(binding.localName, [binding]);
      }
    }
  };

  const visit = (node: SyntaxNode, field: string | null): void => {
    while (scope.length > 0 && node.startIndex >= scope.at(-1)!.end) scope.pop();
    const type = node.type;
    const kind = DEFINITION_NODES[type];
    if (kind) {
      const name = node.childForFieldName("name");
      if (name) addDefinition(node, name, kind);
    } else if (type === "variable_declarator" && isTopLevelDeclarator(ancestors, language)) {
      const name = node.childForFieldName("name");
      if (name?.type === "identifier") {
        const value = node.childForFieldName("value");
        addDefinition(node, name, value && FUNCTION_VALUES.has(value.type) ? "function" : "variable");
      }
    } else if (language === "python") {
      const assigned = pythonModuleAssignment(node, ancestors);
      if (assigned) addDefinition(node, assigned, "variable");
    }

    if (type === "call_expression") {
      const callee = node.childForFieldName("function");
      if (callee?.type === "import" || (callee?.type === "identifier" && callee.text === "require")) {
        addImport(stringValue(node.childForFieldName("arguments")?.namedChildren[0] ?? null), javascriptRequireBindings(ancestors.at(-1)?.node));
      } else {
        addCall(calledName(callee));
      }
    } else if (type === "new_expression") {
      addCall(calledName(node.childForFieldName("constructor")));
    } else if (type === "call") {
      addCall(calledName(node.childForFieldName("function")));
    } else if (type === "method_invocation" || type === "object_creation_expression") {
      // Java: `helper(x)`, `obj.run()`, `new Bar()`.
      addCall(type === "method_invocation" ? node.childForFieldName("name")?.text : calledName(node.childForFieldName("type")));
    } else if (type === "import_statement" && language !== "python") {
      hasEsmImport = true;
      addImport(stringValue(node.childForFieldName("source")), javascriptImportBindings(node));
    } else if (type === "export_statement") {
      hasEsmExport = true;
      addImport(stringValue(node.childForFieldName("source")), javascriptReexportBindings(node));
    } else if (type === "export_specifier") {
      const local = node.childForFieldName("name")?.text;
      if (local) exportedNames.add(local);
    } else if (language === "python" && (type === "import_statement" || type === "import_from_statement")) {
      for (const entry of pythonImportRecords(node)) addImport(entry.specifier, entry.bindings);
    }

    const role = REFERENCE_NODES.has(type) && !definitionNameIds.has(node.id) ? memberRole(field, ancestors) : "uncalled";
    const memberParent = ancestors.at(-1);
    const memberObject = memberParent &&
      ((memberParent.type === "member_expression" && field === "property") || (memberParent.type === "attribute" && field === "attribute"))
      ? memberParent.node.childForFieldName("object")?.text
      : undefined;
    if (role === "uncalled" && memberObject && node.text.length >= 2) {
      let names = namespaceMemberCandidates.get(memberObject);
      if (!names) {
        names = new Map();
        namespaceMemberCandidates.set(memberObject, names);
      }
      if (names.has(node.text)) {
        names.set(node.text, names.get(node.text)! + 1);
      } else if (namespaceMemberCount < CODE_MAP_MAX_REFERENCE_NAMES_PER_FILE) {
        names.set(node.text, 1);
        namespaceMemberCount += 1;
      }
    }
    if (role !== "uncalled") {
      const name = role === "called" ? `.${node.text}` : node.text;
      if (node.text.length >= 2 && (references.has(name) || references.size < CODE_MAP_MAX_REFERENCE_NAMES_PER_FILE)) {
        references.set(name, (references.get(name) ?? 0) + 1);
      }
    }
  };

  const cursor: TreeCursor = tree.walk();
  let truncated = false;
  let visited = 0;
  try {
    // Depth-first walk over named and anonymous nodes (anonymous ones are leaves); `ancestors`
    // mirrors the cursor's path, so no step climbs the tree.
    let descended = true;
    ancestors = [];
    for (;;) {
      if (descended && cursor.nodeIsNamed) {
        if (++visited > CODE_MAP_MAX_NODES) {
          truncated = true;
          break;
        }
        visit(cursor.currentNode, cursor.currentFieldName);
      }
      if (descended) {
        const currentNode = cursor.currentNode;
        const entry: Ancestor = {
          type: cursor.nodeType,
          field: cursor.currentFieldName,
          node: currentNode,
          ...(cursor.nodeType === "export_statement" && /^export\s+default\b/u.test(currentNode.text) ? { defaultExport: true } : {}),
        };
        if (ancestors.length >= CODE_MAP_MAX_NESTING) {
          if (cursor.gotoFirstChild()) {
            truncated = true;
            cursor.gotoParent();
          }
        } else if (cursor.gotoFirstChild()) {
          ancestors.push(entry);
          continue;
        }
      }
      if (cursor.gotoNextSibling()) {
        descended = true;
        continue;
      }
      if (!cursor.gotoParent()) break;
      ancestors.pop();
      descended = false;
    }
  } finally {
    cursor.delete();
  }
  const commonJs = (language === "javascript" || language === "typescript" || language === "tsx") && /\bmodule\.exports\b|\bexports\.[A-Za-z_$]/u.test(text);
  for (const [object, names] of namespaceMemberCandidates) {
    for (const prefix of namespacePrefixes(object, namespaceImports)) {
      for (const binding of namespaceImportBindings.get(prefix) ?? []) {
        const storedNames = new Set(binding.memberNames ?? []);
        for (const name of names.keys()) {
          if (storedNames.has(name) || indexedNamespaceMemberCount >= CODE_MAP_MAX_REFERENCE_NAMES_PER_FILE) continue;
          storedNames.add(name);
          indexedNamespaceMemberCount += 1;
        }
        if (storedNames.size > 0) binding.memberNames = [...storedNames];
      }
    }
  }
  definitions.forEach((definition, index) => {
    if (definition.parent !== undefined) return;
    // Python has no export statement. A CommonJS module or a plain script (no ESM import or export)
    // shares its top-level names; an ES module shares only what it exports, so a test or an entry
    // point that imports but exports nothing shares nothing.
    const exported =
      ALWAYS_EXPORTED.has(language) ||
      exportedDefinitions.has(index) ||
      exportedNames.has(definition.name) ||
      (!hasEsmExport && (commonJs || !hasEsmImport));
    if (exported) definition.exported = true;
  });
  return {
    definitions,
    references: Object.fromEntries(references),
    calls: callList,
    imports: [...imports],
    ...(importBindings.size > 0 ? { importBindings: Object.fromEntries(importBindings) } : {}),
    ...(truncated ? { truncated: true } : {}),
  };
}
