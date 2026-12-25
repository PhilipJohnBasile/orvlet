/**
 * Editor add-ons installed from another editor's declarative files (specs/cross-editor-compatibility.md,
 * "Editor add-on owner: syntax grammars and file icon themes"). Pure: data shapes, runtime
 * validation, limits and resolvers. An installed add-on is data only — a TextMate grammar (JSON
 * rules and regular expressions) or a file-icon theme (icon associations and image data URIs). No
 * add-on carries or runs code; the Local Host store validates every record with these schemas.
 */
import { z } from "zod";

/** At most this many grammars and icon themes may be installed at once (each). */
export const EDITOR_ADDON_MAX_GRAMMARS = 64;
export const EDITOR_ADDON_MAX_ICON_THEMES = 16;
/** Serialized grammar rules larger than this are refused. */
export const EDITOR_GRAMMAR_MAX_BYTES = 1024 * 1024;
/** One icon image (before base64) larger than this is skipped. */
export const EDITOR_ICON_MAX_BYTES = 64 * 1024;
/** At most this many icon images are kept per icon theme. */
export const EDITOR_ICON_THEME_MAX_ICONS = 2500;
/** Serialized icon theme (data URIs included) larger than this is refused. */
export const EDITOR_ICON_THEME_MAX_BYTES = 16 * 1024 * 1024;
const MAX_ASSOCIATIONS = 20_000;
const MAX_GRAMMAR_DEPTH = 64;
const MAX_GRAMMAR_NODES = 200_000;

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:+-]{0,199}$/u;
const SCOPE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,199}$/u;
/** Only raster and SVG image data URIs; an SVG is only ever shown through <img>, which runs no script. */
const ICON_DATA_URI = /^data:image\/(?:svg\+xml|png|webp|gif|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/u;

export const editorAddonProvenanceSchema = z.strictObject({
  /** Where the files came from: an Open VSX package (`namespace.name`) or a local file. */
  source: z.enum(["open-vsx", "local-file"]),
  packageId: z.string().min(1).max(260).optional(),
  version: z.string().min(1).max(64).optional(),
  publisher: z.string().min(1).max(200).optional(),
  /** Verbatim license the source states; absent when it states none (never invented). */
  license: z.string().min(1).max(200).optional(),
  fileLabel: z.string().min(1).max(260).optional(),
});
export type EditorAddonProvenance = z.infer<typeof editorAddonProvenanceSchema>;

const fileExtensionSchema = z
  .string()
  .min(1)
  .max(64)
  .refine((value) => !value.includes("\u0000") && !/[\\/]/u.test(value), { message: "not a file name or extension" });

function isJsonTree(value: unknown): boolean {
  let nodes = 0;
  const visit = (node: unknown, depth: number): boolean => {
    nodes += 1;
    if (nodes > MAX_GRAMMAR_NODES || depth > MAX_GRAMMAR_DEPTH) return false;
    if (node === null || typeof node === "string" || typeof node === "boolean") return true;
    if (typeof node === "number") return Number.isFinite(node);
    if (Array.isArray(node)) return node.every((child) => visit(child, depth + 1));
    if (typeof node !== "object") return false;
    for (const [key, child] of Object.entries(node)) {
      if (key === "__proto__" || key === "constructor" || key === "prototype") return false;
      if (!visit(child, depth + 1)) return false;
    }
    return true;
  };
  return visit(value, 0);
}

/** A TextMate grammar's rules as plain JSON data: a scope name plus patterns/repository. */
// Checked on the value as given (not a parsed copy), so a `__proto__` key is seen and refused.
export const textMateGrammarSchema = z
  .unknown()
  .superRefine((value, context) => {
    const fail = (message: string) => context.addIssue({ code: "custom", message });
    if (typeof value !== "object" || value === null || Array.isArray(value)) return fail("the grammar is not an object");
    const grammar = value as Record<string, unknown>;
    if (typeof grammar.scopeName !== "string" || !SCOPE_PATTERN.test(grammar.scopeName))
      return fail("the grammar has no valid scopeName");
    if (grammar.patterns !== undefined && !Array.isArray(grammar.patterns)) return fail("the grammar's patterns are not a list");
    if (
      grammar.repository !== undefined &&
      (typeof grammar.repository !== "object" || grammar.repository === null || Array.isArray(grammar.repository))
    )
      return fail("the grammar's repository is not an object");
    if (!isJsonTree(grammar)) fail("the grammar is not plain data within the size limits");
  })
  .transform((value) => value as TextMateGrammarData);
export type TextMateGrammarData = Record<string, unknown>;

export const editorGrammarAddonSchema = z.strictObject({
  kind: z.literal("grammar"),
  id: z.string().regex(ID_PATTERN),
  /** The declaring editor's language id (for example `toml`). */
  languageId: z.string().min(1).max(100),
  label: z.string().min(1).max(100),
  /** Lowercase file extensions including the dot (`.toml`). */
  extensions: z.array(fileExtensionSchema).max(200),
  /** Exact file names (`Cargo.lock`). */
  filenames: z.array(fileExtensionSchema).max(200),
  scopeName: z.string().regex(SCOPE_PATTERN),
  grammar: textMateGrammarSchema,
  provenance: editorAddonProvenanceSchema,
});
export type EditorGrammarAddon = z.infer<typeof editorGrammarAddonSchema>;

const associationMap = z.record(z.string().min(1).max(200), z.string().min(1).max(200));

export const fileIconAssociationsSchema = z.strictObject({
  file: z.string().min(1).max(200).optional(),
  folder: z.string().min(1).max(200).optional(),
  folderExpanded: z.string().min(1).max(200).optional(),
  fileExtensions: associationMap.optional(),
  fileNames: associationMap.optional(),
  folderNames: associationMap.optional(),
  folderNamesExpanded: associationMap.optional(),
  languageIds: associationMap.optional(),
});
export type FileIconAssociations = z.infer<typeof fileIconAssociationsSchema>;

export const editorFileIconThemeAddonSchema = z
  .strictObject({
    kind: z.literal("icon-theme"),
    id: z.string().regex(ID_PATTERN),
    label: z.string().min(1).max(100),
    /** Icon id → image data URI. */
    icons: z.record(z.string().min(1).max(200), z.string().max(Math.ceil((EDITOR_ICON_MAX_BYTES * 4) / 3) + 64).regex(ICON_DATA_URI)),
    associations: fileIconAssociationsSchema,
    /** Associations VS Code uses while a light color theme is active. */
    light: fileIconAssociationsSchema.optional(),
    provenance: editorAddonProvenanceSchema,
  })
  .refine((theme) => Object.keys(theme.icons).length <= EDITOR_ICON_THEME_MAX_ICONS, {
    message: `at most ${EDITOR_ICON_THEME_MAX_ICONS} icons`,
  })
  .refine((theme) => associationCount(theme.associations) + associationCount(theme.light) <= MAX_ASSOCIATIONS, {
    message: "too many icon associations",
  });
export type EditorFileIconThemeAddon = z.infer<typeof editorFileIconThemeAddonSchema>;

function associationCount(associations: FileIconAssociations | undefined): number {
  if (!associations) return 0;
  return (
    Object.keys(associations.fileExtensions ?? {}).length +
    Object.keys(associations.fileNames ?? {}).length +
    Object.keys(associations.folderNames ?? {}).length +
    Object.keys(associations.folderNamesExpanded ?? {}).length +
    Object.keys(associations.languageIds ?? {}).length
  );
}

export const editorAddonSchema = z.union([editorGrammarAddonSchema, editorFileIconThemeAddonSchema]);
export type EditorAddon = EditorGrammarAddon | EditorFileIconThemeAddon;

export type EditorAddonValidation = { ok: true; addon: EditorAddon } | { ok: false; error: string };

/** Runtime-validates an add-on record (from the renderer or the store file) including size limits. */
export function validateEditorAddon(value: unknown): EditorAddonValidation {
  const parsed = editorAddonSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue && issue.path.length > 0 ? `${issue.path.map(String).join(".")}: ` : "";
    return { ok: false, error: `Not a valid editor add-on: ${path}${issue?.message ?? "invalid"}` };
  }
  const addon = parsed.data as EditorAddon;
  const size = new TextEncoder().encode(JSON.stringify(addon.kind === "grammar" ? addon.grammar : addon)).byteLength;
  if (addon.kind === "grammar" && size > EDITOR_GRAMMAR_MAX_BYTES)
    return { ok: false, error: "The grammar is larger than 1 MiB." };
  if (addon.kind === "icon-theme" && size > EDITOR_ICON_THEME_MAX_BYTES)
    return { ok: false, error: "The icon theme is larger than 16 MiB." };
  return { ok: true, addon };
}

/** What the store lists without the (large) grammar rules or icon images. */
export interface EditorAddonSummary {
  id: string;
  kind: EditorAddon["kind"];
  label: string;
  provenance: EditorAddonProvenance;
  languageId?: string;
  extensions?: string[];
  filenames?: string[];
  scopeName?: string;
  iconCount?: number;
}

export interface EditorAddonList {
  addons: EditorAddonSummary[];
  /** The file icon theme the file tree uses; absent means Orvlet's built-in icons. */
  activeIconThemeId?: string;
}

export function summarizeEditorAddon(addon: EditorAddon): EditorAddonSummary {
  if (addon.kind === "grammar") {
    return {
      id: addon.id,
      kind: addon.kind,
      label: addon.label,
      provenance: addon.provenance,
      languageId: addon.languageId,
      extensions: addon.extensions,
      filenames: addon.filenames,
      scopeName: addon.scopeName,
    };
  }
  return {
    id: addon.id,
    kind: addon.kind,
    label: addon.label,
    provenance: addon.provenance,
    iconCount: Object.keys(addon.icons).length,
  };
}

// ------------------------------------------------------------------ grammar file matching

/**
 * The installed grammar for a file name: an exact file name first, then the longest matching
 * extension (`.d.ts` before `.ts`). Case-insensitive. Pure.
 */
export function findGrammarForFileName<T extends Pick<EditorAddonSummary, "kind" | "extensions" | "filenames">>(
  addons: readonly T[],
  fileName: string,
): T | undefined {
  const base = (fileName.split(/[\\/]/u).pop() ?? fileName).toLowerCase();
  let best: { addon: T; length: number } | undefined;
  for (const addon of addons) {
    if (addon.kind !== "grammar") continue;
    if ((addon.filenames ?? []).some((name) => name.toLowerCase() === base)) return addon;
    for (const extension of addon.extensions ?? []) {
      const suffix = extension.toLowerCase();
      if (base.endsWith(suffix) && base.length > suffix.length && (!best || suffix.length > best.length))
        best = { addon, length: suffix.length };
    }
  }
  return best?.addon;
}

// ------------------------------------------------------------------ TextMate scopes → Orvlet syntax

/** Orvlet's syntax families (specs/file-editor.md, "Palette"); each has one `--ed-*` slot. */
export const SYNTAX_FAMILIES = [
  "keyword",
  "string",
  "string-special",
  "value",
  "constant",
  "type",
  "function",
  "property",
  "parameter",
  "tag",
  "comment",
  "punctuation",
  "meta",
  "invalid",
  "inserted",
  "deleted",
  "heading",
] as const;
export type SyntaxFamily = (typeof SYNTAX_FAMILIES)[number];

/** Scope prefixes in TextMate naming-convention order; the first (most specific) match wins. */
const SCOPE_FAMILIES: readonly (readonly [string, SyntaxFamily])[] = [
  ["comment", "comment"],
  ["punctuation.definition.comment", "comment"],
  ["invalid", "invalid"],
  ["markup.inserted", "inserted"],
  ["markup.deleted", "deleted"],
  ["markup.heading", "heading"],
  ["string.regexp", "string-special"],
  ["constant.character.escape", "string-special"],
  ["punctuation.definition.string", "string"],
  ["string", "string"],
  ["constant.numeric", "value"],
  ["constant.language", "value"],
  ["constant.character", "string"],
  ["constant", "constant"],
  ["variable.other.constant", "constant"],
  ["entity.name.function", "function"],
  ["support.function", "function"],
  ["meta.function-call", "function"],
  ["entity.name.type", "type"],
  ["entity.name.class", "type"],
  ["entity.name.namespace", "type"],
  ["entity.other.inherited-class", "type"],
  ["support.type", "type"],
  ["support.class", "type"],
  ["storage.type", "keyword"],
  ["storage.modifier", "keyword"],
  ["keyword.operator", "punctuation"],
  ["keyword", "keyword"],
  ["entity.name.tag", "tag"],
  ["entity.other.attribute-name", "property"],
  ["support.type.property-name", "property"],
  ["variable.other.property", "property"],
  ["variable.other.member", "property"],
  ["variable.object.property", "property"],
  ["variable.parameter", "parameter"],
  ["variable.language", "keyword"],
  ["variable", "parameter"],
  ["entity.name.section", "heading"],
  ["entity.name", "type"],
  ["punctuation", "punctuation"],
  ["meta.preprocessor", "meta"],
  ["meta.annotation", "meta"],
  ["meta.decorator", "meta"],
];

function familyOfScope(scope: string): SyntaxFamily | undefined {
  for (const [prefix, family] of SCOPE_FAMILIES) {
    if (scope === prefix || scope.startsWith(`${prefix}.`)) return family;
  }
  return undefined;
}

/**
 * The Orvlet syntax family for a token's TextMate scope stack (outermost first). The innermost
 * scope with a known family wins, so `string.quoted` inside `meta.embedded` is a string. Scopes
 * outside the naming convention return undefined: the text keeps the editor's plain color.
 */
export function syntaxFamilyForScopes(scopes: readonly string[]): SyntaxFamily | undefined {
  for (let index = scopes.length - 1; index >= 0; index -= 1) {
    const family = familyOfScope(scopes[index]!);
    if (family) return family;
  }
  return undefined;
}

// ------------------------------------------------------------------ file icon resolution

/**
 * VS Code's built-in language ids and the file extensions/names they claim by default. Icon
 * themes associate many icons by language id; this public, factual table lets those associations
 * resolve for common files. Installed grammars add their own declared languages on top.
 */
export const VS_CODE_DEFAULT_LANGUAGE_FILES: Readonly<Record<string, { extensions?: string[]; filenames?: string[] }>> = {
  bat: { extensions: [".bat", ".cmd"] },
  c: { extensions: [".c", ".i"] },
  clojure: { extensions: [".clj", ".cljs", ".cljc", ".cljx", ".clojure", ".edn"] },
  coffeescript: { extensions: [".coffee", ".cson", ".iced"] },
  cpp: { extensions: [".cpp", ".cc", ".cxx", ".c++", ".hpp", ".hh", ".hxx", ".h++", ".h", ".ii", ".ino", ".inl", ".ipp", ".ixx", ".tpp", ".txx"] },
  csharp: { extensions: [".cs", ".csx", ".cake"] },
  css: { extensions: [".css"] },
  dart: { extensions: [".dart"] },
  diff: { extensions: [".diff", ".patch", ".rej"] },
  dockerfile: { extensions: [".dockerfile", ".containerfile"], filenames: ["Dockerfile", "Containerfile"] },
  fsharp: { extensions: [".fs", ".fsi", ".fsx", ".fsscript"] },
  "git-commit": { filenames: ["COMMIT_EDITMSG", "MERGE_MSG"] },
  "git-rebase": { filenames: ["git-rebase-todo"] },
  go: { extensions: [".go"] },
  groovy: { extensions: [".groovy", ".gvy", ".gradle", ".jenkinsfile", ".nf"], filenames: ["Jenkinsfile"] },
  handlebars: { extensions: [".handlebars", ".hbs", ".hjs"] },
  html: { extensions: [".html", ".htm", ".shtml", ".xhtml", ".xht", ".mdoc", ".jsp", ".asp", ".aspx", ".jshtm", ".volt", ".ejs", ".rhtml"] },
  ignore: { extensions: [".gitignore_global", ".gitignore", ".git-blame-ignore-revs"], filenames: [".gitignore", ".npmignore", ".dockerignore"] },
  ini: { extensions: [".ini"] },
  java: { extensions: [".java", ".jav"] },
  javascript: { extensions: [".js", ".es6", ".mjs", ".cjs", ".pac"], filenames: ["jakefile"] },
  javascriptreact: { extensions: [".jsx"] },
  json: { extensions: [".json", ".bowerrc", ".jscsrc", ".webmanifest", ".js.map", ".css.map", ".ts.map", ".har", ".jslintrc", ".jsonld", ".geojson", ".ipynb", ".vuerc"], filenames: ["composer.lock", ".watchmanconfig"] },
  jsonc: { extensions: [".jsonc", ".eslintrc", ".eslintrc.json", ".jsfmtrc", ".jshintrc", ".swcrc", ".hintrc", ".babelrc"], filenames: ["tsconfig.json", "jsconfig.json", ".code-workspace"] },
  julia: { extensions: [".jl"] },
  latex: { extensions: [".tex", ".ltx", ".ctx"] },
  less: { extensions: [".less"] },
  lua: { extensions: [".lua"] },
  makefile: { extensions: [".mak", ".mk"], filenames: ["Makefile", "makefile", "GNUmakefile", "OCamlMakefile"] },
  markdown: { extensions: [".md", ".mkd", ".mdwn", ".mdown", ".markdown", ".markdn", ".mdtxt", ".mdtext", ".workbook"] },
  "objective-c": { extensions: [".m"] },
  "objective-cpp": { extensions: [".mm"] },
  perl: { extensions: [".pl", ".pm", ".pod", ".t", ".PL", ".psgi"] },
  php: { extensions: [".php", ".php4", ".php5", ".phtml", ".ctp"] },
  plaintext: { extensions: [".txt"] },
  powershell: { extensions: [".ps1", ".psm1", ".psd1", ".pssc", ".psrc"] },
  properties: { extensions: [".properties", ".cfg", ".conf", ".directory", ".gitattributes", ".gitconfig", ".gitmodules", ".editorconfig", ".repo"], filenames: ["gitconfig", ".env"] },
  python: { extensions: [".py", ".rpy", ".pyw", ".cpy", ".gyp", ".gypi", ".pyi", ".ipy", ".pyt"], filenames: ["SConstruct", "SConscript"] },
  r: { extensions: [".r", ".rhistory", ".rprofile", ".rt"] },
  razor: { extensions: [".cshtml", ".razor"] },
  ruby: { extensions: [".rb", ".rbx", ".rjs", ".gemspec", ".rake", ".ru", ".erb", ".podspec", ".rbi"], filenames: ["rakefile", "gemfile", "guardfile", "podfile", "capfile", "Gemfile", "Rakefile"] },
  rust: { extensions: [".rs"] },
  scss: { extensions: [".scss"] },
  shellscript: { extensions: [".sh", ".bash", ".bashrc", ".bash_aliases", ".bash_profile", ".bash_login", ".ebuild", ".profile", ".bash_logout", ".xprofile", ".zsh", ".zshrc", ".zprofile", ".zlogin", ".zlogout", ".zshenv", ".zsh-theme", ".ksh", ".csh", ".cshrc", ".tcshrc", ".yashrc", ".yash_profile"], filenames: ["APKBUILD", "PKGBUILD", ".envrc", ".hushlogin", "zshrc", "zshenv", "zlogin", "zprofile", "zlogout", "bashrc_Apple_Terminal", "zshrc_Apple_Terminal"] },
  sql: { extensions: [".sql", ".dsql"] },
  swift: { extensions: [".swift"] },
  typescript: { extensions: [".ts", ".cts", ".mts"] },
  typescriptreact: { extensions: [".tsx"] },
  vb: { extensions: [".vb", ".brs", ".vbs", ".bas", ".vba"] },
  xml: { extensions: [".xml", ".xsd", ".ascx", ".atom", ".axml", ".bpmn", ".csl", ".csproj", ".dita", ".ditamap", ".dtd", ".ent", ".mod", ".dtml", ".fsproj", ".fxml", ".iml", ".isml", ".jmx", ".launch", ".menu", ".mxml", ".nuspec", ".opml", ".owl", ".proj", ".props", ".pt", ".publishsettings", ".pubxml", ".rdf", ".rng", ".rss", ".shproj", ".storyboard", ".svg", ".targets", ".tld", ".tmx", ".vbproj", ".vcxproj", ".wsdl", ".wxi", ".wxl", ".wxs", ".xaml", ".xbl", ".xib", ".xlf", ".xliff", ".xpdl", ".xul", ".xoml"] },
  xsl: { extensions: [".xsl", ".xslt"] },
  yaml: { extensions: [".yml", ".eyaml", ".eyml", ".yaml", ".cff"] },
};

export interface LanguageFileClaim {
  languageId: string;
  extensions?: readonly string[];
  filenames?: readonly string[];
}

/** The language id a file name belongs to: installed grammars' declarations first, then VS Code's defaults. */
export function languageIdForFileName(fileName: string, installed: readonly LanguageFileClaim[] = []): string | undefined {
  const claims: LanguageFileClaim[] = [
    ...installed,
    ...Object.entries(VS_CODE_DEFAULT_LANGUAGE_FILES).map(([languageId, files]) => ({ languageId, ...files })),
  ];
  const base = fileName.split(/[\\/]/u).pop() ?? fileName;
  const lower = base.toLowerCase();
  for (const claim of claims) {
    if ((claim.filenames ?? []).some((name) => name === base || name.toLowerCase() === lower)) return claim.languageId;
  }
  let best: { languageId: string; length: number } | undefined;
  for (const claim of claims) {
    for (const extension of claim.extensions ?? []) {
      const suffix = extension.toLowerCase();
      if (lower.endsWith(suffix) && (!best || suffix.length > best.length)) best = { languageId: claim.languageId, length: suffix.length };
    }
  }
  return best?.languageId;
}

/**
 * The icon data URI an icon theme gives a file or folder, following VS Code's documented order:
 * folder → folderNames(Expanded) → folder(Expanded); file → fileNames → fileExtensions (longest
 * first, `d.ts` before `ts`) → languageIds → file. Light-theme associations override the base
 * ones while the app is light. Returns undefined when the theme has no icon for it (the built-in
 * icon is then used). Pure.
 */
export function resolveThemeFileIcon(
  theme: Pick<EditorFileIconThemeAddon, "icons" | "associations" | "light">,
  input: { name: string; kind: "file" | "directory"; expanded?: boolean; light?: boolean; languageId?: string },
): string | undefined {
  const layers = input.light && theme.light ? [theme.light, theme.associations] : [theme.associations];
  const icon = (id: string | undefined) => (id ? theme.icons[id] : undefined);
  const lookup = (pick: (associations: FileIconAssociations) => string | undefined) => {
    for (const layer of layers) {
      const found = icon(pick(layer));
      if (found) return found;
    }
    return undefined;
  };
  const lower = input.name.toLowerCase();
  if (input.kind === "directory") {
    return (
      (input.expanded ? lookup((layer) => layer.folderNamesExpanded?.[lower]) : undefined) ??
      lookup((layer) => layer.folderNames?.[lower]) ??
      (input.expanded ? lookup((layer) => layer.folderExpanded) : undefined) ??
      lookup((layer) => layer.folder)
    );
  }
  const byName = lookup((layer) => layer.fileNames?.[lower] ?? layer.fileNames?.[input.name]);
  if (byName) return byName;
  const parts = lower.split(".");
  for (let index = 1; index < parts.length; index += 1) {
    const extension = parts.slice(index).join(".");
    const found = lookup((layer) => layer.fileExtensions?.[extension]);
    if (found) return found;
  }
  if (input.languageId) {
    const found = lookup((layer) => layer.languageIds?.[input.languageId!]);
    if (found) return found;
  }
  return lookup((layer) => layer.file);
}
