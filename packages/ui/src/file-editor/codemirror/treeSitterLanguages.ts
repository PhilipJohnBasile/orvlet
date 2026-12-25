// Languages with a bundled Tree-sitter grammar, and the mapping from query capture names to the
// editor's highlight styles (specs/file-editor.md, "Syntax highlighting"). Pure data: used by the
// worker and by the editor view.

export const TREE_SITTER_LANGUAGE_IDS = ["javascript", "typescript", "tsx", "html", "css", "json", "python"] as const;
export type TreeSitterLanguageId = (typeof TREE_SITTER_LANGUAGE_IDS)[number];

export function isTreeSitterLanguageId(value: unknown): value is TreeSitterLanguageId {
  return typeof value === "string" && (TREE_SITTER_LANGUAGE_IDS as readonly string[]).includes(value);
}

const EXTENSION_LANGUAGES: Record<string, TreeSitterLanguageId> = {
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "javascript",
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "tsx",
  html: "html",
  htm: "html",
  xhtml: "html",
  css: "css",
  json: "json",
  jsonc: "json",
  py: "python",
  pyw: "python",
  pyi: "python",
};

/** File extensions (with the dot) a bundled Tree-sitter grammar highlights; installed grammars yield to them. */
export function treeSitterExtensions(): string[] {
  return Object.keys(EXTENSION_LANGUAGES).map((extension) => `.${extension}`);
}

/** The Tree-sitter language for a file name, or null when no bundled grammar covers it. */
export function treeSitterLanguageForFileName(fileName: string): TreeSitterLanguageId | null {
  const base = fileName.split(/[\\/]/u).pop() ?? fileName;
  const dot = base.lastIndexOf(".");
  if (dot <= 0 && !base.startsWith(".")) return null;
  const extension = base.slice(dot + 1).toLowerCase();
  return EXTENSION_LANGUAGES[extension] ?? null;
}

/** Names an injection query may use for a language (`#set! injection.language` or a template tag). */
const INJECTION_ALIASES: Record<string, TreeSitterLanguageId> = {
  javascript: "javascript",
  js: "javascript",
  jsx: "javascript",
  typescript: "typescript",
  ts: "typescript",
  tsx: "tsx",
  html: "html",
  css: "css",
  json: "json",
  python: "python",
  py: "python",
};

export function treeSitterLanguageForInjection(name: string | null | undefined): TreeSitterLanguageId | null {
  if (!name) return null;
  return INJECTION_ALIASES[name.trim().toLowerCase()] ?? null;
}

/**
 * Upstream Tree-sitter capture names the editor styles, indexed by position: the worker sends the
 * index, the view maps each name onto one Lezer tag (`treeSitterTags.ts`) and the palette styles the
 * tags. A capture resolves to its longest listed parent (`function.method.call` → `function.method`,
 * `keyword.return` → `keyword`); names outside the list and helper captures (`_name`) get no style.
 */
export const CAPTURE_NAMES = [
  "keyword",
  "keyword.modifier",
  "keyword.conditional",
  "keyword.repeat",
  "keyword.return",
  "keyword.exception",
  "keyword.operator",
  "keyword.function",
  "keyword.type",
  "keyword.import",
  "keyword.directive",
  "include",
  "repeat",
  "conditional",
  "exception",
  "variable",
  "variable.builtin",
  "variable.parameter",
  "variable.member",
  "parameter",
  "type",
  "type.builtin",
  "type.definition",
  "constructor",
  "function",
  "function.builtin",
  "function.method",
  "function.macro",
  "method",
  "property",
  "field",
  "attribute",
  "constant",
  "constant.builtin",
  "module",
  "namespace",
  "label",
  "number",
  "number.float",
  "float",
  "boolean",
  "character",
  "character.special",
  "string",
  "string.escape",
  "string.special",
  "string.special.key",
  "string.regexp",
  "string.regex",
  "regex",
  "escape",
  "comment",
  "comment.documentation",
  "operator",
  "punctuation",
  "punctuation.delimiter",
  "punctuation.bracket",
  "punctuation.special",
  "tag",
  "tag.attribute",
  "tag.delimiter",
  "tag.error",
  "embedded",
  "markup.heading",
  "markup.link",
  "markup.list",
  "markup.raw",
  "diff.plus",
  "diff.minus",
] as const;
export type CaptureName = (typeof CAPTURE_NAMES)[number];

const CAPTURE_INDEX = new Map<string, number>(CAPTURE_NAMES.map((name, index) => [name, index]));
/** A capture without a style of its own still takes part in "later pattern wins" and hides earlier ones. */
export const NO_STYLE = -1;

/** The index of the listed capture a name resolves to, falling back to parents; NO_STYLE when none. */
export function captureStyleIndex(captureName: string): number {
  if (captureName.startsWith("_")) return NO_STYLE;
  let name = captureName.toLowerCase();
  for (;;) {
    const index = CAPTURE_INDEX.get(name);
    if (index !== undefined) return index;
    const dot = name.lastIndexOf(".");
    if (dot === -1) return NO_STYLE;
    name = name.slice(0, dot);
  }
}
