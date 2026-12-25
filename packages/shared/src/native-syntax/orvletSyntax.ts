// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// First-party zero-dependency syntax tokenizer, TextMate JSON rule evaluator, and Chromium 146 CSS Custom Highlight helper.
// Replaces shiki, @shikijs/*, and oniguruma WASM across UI, Workers, CodeMirror, and TUI.

export type BundledTheme = string;
export type BundledLanguage = string;

export interface ThemedToken {
  content: string;
  offset: number;
  color?: string;
  bgColor?: string;
  fontStyle?: number;
  htmlStyle?: string | Record<string, string>;
}

export interface TokenColorRule {
  name?: string;
  scope?: string | string[];
  settings: {
    foreground?: string;
    background?: string;
    fontStyle?: string;
  };
}

export interface ThemeRegistration {
  name?: string;
  displayName?: string;
  type?: "light" | "dark";
  fg?: string;
  bg?: string;
  colors?: Record<string, string>;
  tokenColors?: TokenColorRule[];
  settings?: TokenColorRule[];
}

export interface LanguageRegistration {
  name: string;
  scopeName?: string;
  aliases?: string[];
  [key: string]: unknown;
}

export type StateStack = number;
export const INITIAL: StateStack = 0;

export type SyntaxTokenKind = "plain" | "comment" | "keyword" | "string" | "number" | "type" | "fn" | "operator" | "tag";

export interface ThemePalette {
  fg: string;
  bg: string;
  colors: Record<SyntaxTokenKind, string>;
}

export const CURATED_LANGUAGE_ENTRIES: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["asm", []], ["c", ["h"]], ["cmake", []], ["cpp", ["c++", "cc", "cxx", "hh", "hpp", "hxx", "metal"]],
  ["csharp", ["c#", "cs"]], ["css", []], ["csv", []], ["dart", []], ["diff", ["patch"]],
  ["docker", ["dockerfile"]], ["dotenv", ["env", ".env"]], ["elixir", ["ex", "exs"]], ["fish", []],
  ["fsharp", ["f#", "fs"]], ["glsl", ["vert", "frag", "geom", "comp"]], ["go", []], ["graphql", ["gql"]],
  ["groovy", ["gradle"]], ["haskell", ["hs", "lhs"]], ["hcl", []], ["html", ["htm"]],
  ["ini", ["properties"]], ["java", []], ["javascript", ["js", "cjs", "mjs", "node"]], ["json", []],
  ["json5", []], ["jsonc", []], ["jsx", []], ["kotlin", ["kt", "kts"]], ["latex", ["tex"]],
  ["log", []], ["lua", []], ["make", ["makefile"]], ["markdown", ["md", "mdown", "mkd"]],
  ["mdx", []], ["nginx", []], ["nix", []], ["objective-c", ["objc", "m"]],
  ["objective-cpp", ["mm", "objcpp", "objc++"]], ["perl", ["pl", "pm"]],
  ["php", ["php3", "php4", "php5", "phtml"]], ["powershell", ["ps", "ps1", "pwsh", "psm1", "psd1"]],
  ["prisma", []], ["proto", ["protobuf"]], ["python", ["py", "pyi", "pyw"]], ["r", ["rscript"]],
  ["regexp", ["regex"]], ["ruby", ["rb", "gemspec", "rake"]], ["rust", ["rs"]], ["scala", ["sc"]],
  ["scss", []], ["shellscript", ["bash", "sh", "shell", "zsh", "ksh"]], ["sql", []], ["svelte", []],
  ["swift", []], ["terraform", ["tf", "tfvars"]], ["toml", []], ["tsx", []],
  ["typescript", ["ts", "cts", "mts"]], ["vue", []], ["wgsl", []], ["xml", ["xsd", "xsl", "svg"]],
  ["yaml", ["yml"]], ["zig", []],
];

export const bundledLanguagesInfo: ReadonlyArray<{ id: string; name: string; aliases: readonly string[] }> =
  CURATED_LANGUAGE_ENTRIES.map(([id, aliases]) => ({ id, name: id, aliases }));

export const bundledLanguages: Readonly<Record<string, () => Promise<{ default: LanguageRegistration[] }>>> =
  Object.fromEntries(
    CURATED_LANGUAGE_ENTRIES.map(([id, aliases]) => [
      id,
      async () => ({ default: [{ name: id, scopeName: `source.${id}`, aliases: [...aliases] }] }),
    ]),
  );

const DARK_BASE: ThemePalette = {
  fg: "#e6edf3",
  bg: "#0d1117",
  colors: {
    plain: "#e6edf3", comment: "#8b949e", keyword: "#ff7b72", string: "#a5d6ff",
    number: "#79c0ff", type: "#ffa657", fn: "#d2a8ff", operator: "#ff7b72", tag: "#7ee787",
  },
};

const LIGHT_BASE: ThemePalette = {
  fg: "#24292f",
  bg: "#ffffff",
  colors: {
    plain: "#24292f", comment: "#6e7781", keyword: "#cf222e", string: "#0a3069",
    number: "#0550ae", type: "#953800", fn: "#8250df", operator: "#cf222e", tag: "#116329",
  },
};

export const BUILTIN_SYNTAX_THEMES: Readonly<Record<string, ThemePalette>> = {
  "github-dark": DARK_BASE,
  "github-light": LIGHT_BASE,
  "github-dark-high-contrast": { ...DARK_BASE, fg: "#f0f3f6", colors: { ...DARK_BASE.colors, keyword: "#ff9492", string: "#addcff" } },
  "github-light-high-contrast": { ...LIGHT_BASE, fg: "#0e1116", colors: { ...LIGHT_BASE.colors, keyword: "#a0111f", string: "#032563" } },
  "vitesse-dark": { fg: "#dbd7ca", bg: "#121212", colors: { plain: "#dbd7ca", comment: "#758575", keyword: "#4d9375", string: "#c98a7d", number: "#4c9a91", type: "#5da994", fn: "#80a665", operator: "#cb7676", tag: "#4d9375" } },
  "vitesse-light": { fg: "#393a34", bg: "#ffffff", colors: { plain: "#393a34", comment: "#a0ada0", keyword: "#1e754f", string: "#b56959", number: "#2f798a", type: "#2e8f82", fn: "#59873a", operator: "#ab5959", tag: "#1e754f" } },
  "min-dark": { fg: "#b392f0", bg: "#1f1f1f", colors: { plain: "#e1e4e8", comment: "#6b737c", keyword: "#f97583", string: "#ffab70", number: "#f8f8f8", type: "#b392f0", fn: "#b392f0", operator: "#f97583", tag: "#85e89d" } },
  "min-light": { fg: "#24292e", bg: "#ffffff", colors: { plain: "#24292e", comment: "#c2c3c5", keyword: "#d32f2f", string: "#22863a", number: "#1976d2", type: "#6f42c1", fn: "#6f42c1", operator: "#d32f2f", tag: "#22863a" } },
  "catppuccin-mocha": { fg: "#cdd6f4", bg: "#1e1e2e", colors: { plain: "#cdd6f4", comment: "#6c7086", keyword: "#cba6f7", string: "#a6e3a1", number: "#fab387", type: "#f9e2af", fn: "#89b4fa", operator: "#89dceb", tag: "#cba6f7" } },
  "catppuccin-latte": { fg: "#4c4f69", bg: "#eff1f5", colors: { plain: "#4c4f69", comment: "#9ca0b0", keyword: "#8839ef", string: "#40a02b", number: "#fe640b", type: "#df8e1d", fn: "#1e66f5", operator: "#04a5e5", tag: "#8839ef" } },
};

/** Themes only the terminal app offers (specs/tui.md); the desktop treats these names as unsupported. */
export const TERMINAL_SYNTAX_THEMES: Readonly<Record<string, ThemePalette>> = {
  "github-dark-dimmed": { fg: "#adbac7", bg: "#22272e", colors: { plain: "#adbac7", comment: "#768390", keyword: "#f47067", string: "#96d0ff", number: "#6cb6ff", type: "#f69d50", fn: "#dcbdfb", operator: "#f47067", tag: "#8ddb8c" } },
  "one-dark-pro": { fg: "#abb2bf", bg: "#282c34", colors: { plain: "#abb2bf", comment: "#7f848e", keyword: "#c678dd", string: "#98c379", number: "#d19a66", type: "#e5c07b", fn: "#61afef", operator: "#56b6c2", tag: "#e06c75" } },
  "one-light": { fg: "#383a42", bg: "#fafafa", colors: { plain: "#383a42", comment: "#a0a1a7", keyword: "#a626a4", string: "#50a14f", number: "#986801", type: "#c18401", fn: "#4078f2", operator: "#0184bc", tag: "#e45649" } },
  dracula: { fg: "#f8f8f2", bg: "#282a36", colors: { plain: "#f8f8f2", comment: "#6272a4", keyword: "#ff79c6", string: "#f1fa8c", number: "#bd93f9", type: "#8be9fd", fn: "#50fa7b", operator: "#ff79c6", tag: "#ff79c6" } },
  nord: { fg: "#d8dee9", bg: "#2e3440", colors: { plain: "#d8dee9", comment: "#616e88", keyword: "#81a1c1", string: "#a3be8c", number: "#b48ead", type: "#8fbcbb", fn: "#88c0d0", operator: "#81a1c1", tag: "#81a1c1" } },
  monokai: { fg: "#f8f8f2", bg: "#272822", colors: { plain: "#f8f8f2", comment: "#88846f", keyword: "#f92672", string: "#e6db74", number: "#ae81ff", type: "#66d9ef", fn: "#a6e22e", operator: "#f92672", tag: "#f92672" } },
  "solarized-dark": { fg: "#839496", bg: "#002b36", colors: { plain: "#839496", comment: "#586e75", keyword: "#859900", string: "#2aa198", number: "#d33682", type: "#b58900", fn: "#268bd2", operator: "#859900", tag: "#268bd2" } },
  "solarized-light": { fg: "#657b83", bg: "#fdf6e3", colors: { plain: "#657b83", comment: "#93a1a1", keyword: "#859900", string: "#2aa198", number: "#d33682", type: "#b58900", fn: "#268bd2", operator: "#859900", tag: "#268bd2" } },
};

const KEYWORDS = new Set([
  "as", "async", "await", "break", "case", "catch", "class", "const", "continue", "default",
  "defer", "def", "del", "delete", "do", "elif", "else", "enum", "export", "extends", "false",
  "final", "finally", "fn", "for", "from", "func", "function", "guard", "if", "impl", "import",
  "in", "init", "interface", "internal", "is", "kernel", "let", "loop", "match", "mod", "mut",
  "namespace", "new", "nil", "none", "null", "override", "package", "private", "protocol", "pub",
  "public", "raise", "readonly", "return", "self", "Self", "select", "static", "struct", "super",
  "switch", "template", "this", "throw", "throws", "trait", "true", "try", "type", "typeof",
  "undefined", "unsafe", "use", "using", "var", "virtual", "void", "where", "while", "with", "yield",
  "SELECT", "FROM", "WHERE", "JOIN", "INSERT", "INTO", "UPDATE", "DELETE", "CREATE", "TABLE", "AND", "OR", "NOT",
]);

const CURATED_LANGUAGE_IDS: ReadonlyMap<string, string> = new Map(
  CURATED_LANGUAGE_ENTRIES.flatMap(([id, aliases]) => [[id, id] as const, ...aliases.map((alias) => [alias, id] as const)]),
);

/** The language id for an id, alias or file extension such as `ts`; undefined when it is not in the list. */
export function resolveBundledLanguage(language: string): BundledLanguage | undefined {
  return CURATED_LANGUAGE_IDS.get(language.toLowerCase());
}

function paletteFromRegistration(reg: ThemeRegistration): ThemePalette {
  // A registration of a built-in theme may carry only its name; its own token colors stay in use.
  const base = (reg.name ? BUILTIN_SYNTAX_THEMES[reg.name] : undefined) ?? (reg.type === "light" ? LIGHT_BASE : DARK_BASE);
  const fg = reg.fg ?? reg.colors?.["editor.foreground"] ?? base.fg;
  const bg = reg.bg ?? reg.colors?.["editor.background"] ?? base.bg;
  const colors = { ...base.colors, plain: fg === base.fg ? base.colors.plain : fg };
  const rules = reg.tokenColors ?? reg.settings ?? [];
  const pick = (needle: string): string | undefined => {
    for (const rule of rules) {
      const scopes = Array.isArray(rule.scope) ? rule.scope : rule.scope ? [rule.scope] : [];
      if (scopes.some((s) => s === needle) && rule.settings.foreground) return rule.settings.foreground;
    }
    for (const rule of rules) {
      const scopes = Array.isArray(rule.scope) ? rule.scope : rule.scope ? [rule.scope] : [];
      if (scopes.some((s) => s.includes(needle)) && rule.settings.foreground) return rule.settings.foreground;
    }
    return undefined;
  };
  colors.comment = pick("comment") ?? colors.comment;
  colors.keyword = pick("keyword") ?? pick("storage") ?? colors.keyword;
  colors.string = pick("string") ?? colors.string;
  colors.number = pick("constant.numeric") ?? pick("constant") ?? colors.number;
  colors.type = pick("entity.name.type") ?? pick("entity.name.class") ?? colors.type;
  colors.fn = pick("entity.name.function") ?? colors.fn;
  colors.operator = pick("keyword.operator") ?? pick("punctuation") ?? colors.operator;
  colors.tag = pick("entity.name.tag") ?? colors.tag;
  return { fg, bg, colors };
}

function tokenizeLineSpans(line: string, lang: string, inBlockComment: boolean): { spans: Array<{ text: string; kind: SyntaxTokenKind }>; inBlockComment: boolean } {
  const spans: Array<{ text: string; kind: SyntaxTokenKind }> = [];
  if (lang === "diff" || lang === "patch") {
    const kind: SyntaxTokenKind = line.startsWith("+") ? "tag" : line.startsWith("-") ? "keyword" : line.startsWith("@@") ? "fn" : "plain";
    return { spans: line ? [{ text: line, kind }] : [], inBlockComment: false };
  }

  let i = 0;
  let blockComment = inBlockComment;
  const hashComments = ["python", "shellscript", "yaml", "toml", "ruby", "perl", "r", "docker", "make", "cmake", "dotenv", "ini", "nix", "elixir", "fish", "powershell", "graphql"].includes(lang);
  const dashComments = ["sql", "lua", "haskell"].includes(lang);

  const push = (text: string, kind: SyntaxTokenKind) => {
    if (!text) return;
    const prev = spans[spans.length - 1];
    if (prev && prev.kind === kind) prev.text += text;
    else spans.push({ text, kind });
  };

  while (i < line.length) {
    if (blockComment) {
      const end = line.indexOf("*/", i);
      if (end === -1) { push(line.slice(i), "comment"); break; }
      push(line.slice(i, end + 2), "comment");
      i = end + 2;
      blockComment = false;
      continue;
    }
    const ch = line[i]!;
    if (ch === "/" && line[i + 1] === "/") { push(line.slice(i), "comment"); break; }
    if (ch === "/" && line[i + 1] === "*") {
      const end = line.indexOf("*/", i + 2);
      if (end === -1) { push(line.slice(i), "comment"); blockComment = true; break; }
      push(line.slice(i, end + 2), "comment");
      i = end + 2;
      continue;
    }
    if ((hashComments && ch === "#") || (dashComments && ch === "-" && line[i + 1] === "-")) {
      push(line.slice(i), "comment");
      break;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      let j = i + 1;
      while (j < line.length) {
        if (line[j] === "\\") { j += 2; continue; }
        if (line[j] === ch) { j += 1; break; }
        j += 1;
      }
      push(line.slice(i, j), "string");
      i = j;
      continue;
    }
    if (ch === "<" && (lang === "html" || lang === "xml" || lang === "vue" || lang === "svelte" || lang === "tsx" || lang === "jsx")) {
      const m = /^<\/?[A-Za-z][\w:-]*/u.exec(line.slice(i));
      if (m) { push(m[0], "tag"); i += m[0].length; continue; }
    }
    if (/[0-9]/u.test(ch) && (i === 0 || !/[A-Za-z0-9_$]/u.test(line[i - 1]!))) {
      const m = /^(?:0x[0-9a-fA-F_]+|0b[01_]+|0o[0-7_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?)/u.exec(line.slice(i));
      if (m) { push(m[0], "number"); i += m[0].length; continue; }
    }
    if (/[A-Za-z_$@]/u.test(ch)) {
      const m = /^[@A-Za-z_$][A-Za-z0-9_$]*/u.exec(line.slice(i));
      if (m) {
        const word = m[0]!;
        const after = line[i + word.length];
        let kind: SyntaxTokenKind = "plain";
        if (word.startsWith("@") || KEYWORDS.has(word)) kind = "keyword";
        else if (after === "(") kind = "fn";
        else if (/^[A-Z][A-Za-z0-9_]*$/u.test(word)) kind = "type";
        push(word, kind);
        i += word.length;
        continue;
      }
    }
    if ("=+-*/%&|^!<>?:~".includes(ch)) {
      push(ch, "operator");
      i += 1;
      continue;
    }
    push(ch, "plain");
    i += 1;
  }
  return { spans, inBlockComment: blockComment };
}

export interface HighlighterCore {
  codeToTokens(code: string, options: { lang: string; theme: string }): { tokens: ThemedToken[][]; fg: string; bg: string };
  loadLanguage(...langs: unknown[]): Promise<void>;
  loadTheme(...themes: unknown[]): Promise<void>;
  getLoadedLanguages(): string[];
  getLoadedThemes(): string[];
  dispose(): void;
}

export async function createOrvletHighlighter(options: {
  langs?: unknown[];
  themes?: unknown[];
} = {}): Promise<HighlighterCore> {
  const customThemes = new Map<string, ThemePalette>();
  const loadedLangs = new Set<string>(CURATED_LANGUAGE_ENTRIES.map(([id]) => id));
  const registerTheme = async (entry: unknown) => {
    if (!entry) return;
    if (typeof entry === "string") return;
    if (typeof entry === "function") {
      const mod = await (entry as () => Promise<{ default?: ThemeRegistration } | ThemeRegistration>)();
      const reg = (mod && typeof mod === "object" && "default" in mod ? mod.default : mod) as ThemeRegistration | undefined;
      if (reg?.name) customThemes.set(reg.name, paletteFromRegistration(reg));
      return;
    }
    if (typeof entry === "object" && "name" in entry && typeof (entry as ThemeRegistration).name === "string") {
      const reg = entry as ThemeRegistration;
      customThemes.set(reg.name!, paletteFromRegistration(reg));
    }
  };
  for (const t of options.themes ?? []) await registerTheme(t);

  return {
    codeToTokens(code: string, opts: { lang: string; theme: string }) {
      const pal = customThemes.get(opts.theme) ?? BUILTIN_SYNTAX_THEMES[opts.theme] ?? TERMINAL_SYNTAX_THEMES[opts.theme] ?? DARK_BASE;
      const lang = resolveBundledLanguage(opts.lang) ?? opts.lang.toLowerCase();
      const lines = code.split("\n");
      let inBlockComment = false;
      let offset = 0;
      const tokens: ThemedToken[][] = lines.map((line) => {
        const res = tokenizeLineSpans(line, lang, inBlockComment);
        inBlockComment = res.inBlockComment;
        let col = 0;
        const row: ThemedToken[] = res.spans.map((s) => {
          const tok: ThemedToken = {
            content: s.text,
            offset: offset + col,
            color: pal.colors[s.kind],
            ...(s.kind === "comment" ? { fontStyle: 1 } : {}),
          };
          col += s.text.length;
          return tok;
        });
        offset += line.length + 1;
        return row;
      });
      return { tokens, fg: pal.fg, bg: pal.bg };
    },
    async loadLanguage(...langs: unknown[]) {
      for (const l of langs) if (typeof l === "string") loadedLangs.add(l);
    },
    async loadTheme(...themes: unknown[]) {
      for (const t of themes) await registerTheme(t);
    },
    getLoadedLanguages() {
      return [...loadedLangs];
    },
    getLoadedThemes() {
      return [...new Set([...Object.keys(BUILTIN_SYNTAX_THEMES), ...customThemes.keys()])];
    },
    dispose() {
      customThemes.clear();
    },
  };
}

interface DomTextLike {
  readonly length: number;
}

interface DomRangeLike {
  setStart(node: DomTextLike, offset: number): void;
  setEnd(node: DomTextLike, offset: number): void;
}

interface CssHighlightsGlobal {
  CSS?: { highlights?: { set(key: string, value: unknown): void; delete(key: string): void } };
  Highlight?: new (...ranges: DomRangeLike[]) => unknown;
  Range?: new () => DomRangeLike;
}

/** Chromium 146 CSS Custom Highlight API hook: paints tokens natively with zero DOM <span> nodes. */
export function applyCssCustomHighlights(textNode: DomTextLike, code: string, lang: string): () => void {
  const g = globalThis as unknown as CssHighlightsGlobal;
  const highlights = g.CSS?.highlights;
  const HighlightCtor = g.Highlight;
  const RangeCtor = g.Range;
  if (!highlights || !HighlightCtor || !RangeCtor) {
    return () => undefined;
  }
  const buckets = new Map<SyntaxTokenKind, DomRangeLike[]>();
  const lines = code.split("\n");
  let offset = 0;
  let inBlock = false;
  for (const line of lines) {
    const res = tokenizeLineSpans(line, lang.toLowerCase(), inBlock);
    inBlock = res.inBlockComment;
    let col = 0;
    for (const s of res.spans) {
      if (s.kind !== "plain" && s.text.length > 0 && offset + col + s.text.length <= textNode.length) {
        const range = new RangeCtor();
        range.setStart(textNode, offset + col);
        range.setEnd(textNode, offset + col + s.text.length);
        const list = buckets.get(s.kind) ?? [];
        list.push(range);
        buckets.set(s.kind, list);
      }
      col += s.text.length;
    }
    offset += line.length + 1;
  }
  const registered: string[] = [];
  for (const [kind, ranges] of buckets.entries()) {
    const key = `orvlet-tok-${kind}`;
    highlights.set(key, new HighlightCtor(...ranges));
    registered.push(key);
  }
  return () => {
    for (const key of registered) highlights.delete(key);
  };
}
