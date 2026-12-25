/** Nova theme CSS translation; see cross-editor-translation.ts. Pure, data only. */
import { cssSegments, normalizeNovaColor } from "./cross-editor-nova-colors.js";
import type { ThemeAppearance, ThemeTokenName } from "./color-themes.js";
import {
  MAX_LISTED_IGNORED_KEYS,
  MAX_LISTED_UNSUPPORTED_ITEMS,
  NOVA_THEME_MAX_BYTES,
  emptyReport,
  fileStem,
  finishTranslation,
  mapTokens,
  type CrossEditorThemeProvenanceInput,
  type CrossEditorThemeTranslation,
} from "./cross-editor-translation-core.js";

function stripCssComments(text: string): string {
  let out = "";
  let inString: string | undefined;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (inString) {
      out += char;
      if (char === "\\") {
        out += text[index + 1] ?? "";
        index += 1;
      } else if (char === inString) {
        inString = undefined;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      inString = char;
      out += char;
    } else if (char === "/" && text[index + 1] === "*") {
      index += 2;
      while (index < text.length && !(text[index] === "*" && text[index + 1] === "/")) index += 1;
      index += 1;
      out += " ";
    } else {
      out += char;
    }
  }
  return out;
}

interface NovaRule {
  selectors: string[];
  declarations: Map<string, string>;
}

function setDeclaration(target: Map<string, string>, key: string, value: string) {
  const previous = target.get(key);
  if (previous && /(?:^|:)background(?:-color)?$/u.test(key)) {
    const property = key.includes(":") ? key : `:${key}`;
    const next = normalizeNovaColor(value, property);
    const current = normalizeNovaColor(previous, property);
    if (next?.fallback && current && !current.fallback) return;
  }
  target.set(key, value);
}

function parseNovaRules(text: string): { rules: NovaRule[]; atRules: string[] } {
  const rules: NovaRule[] = [];
  const atRules: string[] = [];
  let depth = 0;
  let selector = "";
  let declarations = new Map<string, string>();
  for (const { value, delimiter } of cssSegments(text, "{};")) {
    if (depth === 0) {
      if (value.startsWith("@")) atRules.push(/^@[\w-]+/u.exec(value)?.[0] ?? "@");
      if (delimiter !== "{") continue;
      selector = value.startsWith("@") ? "" : value;
      declarations = new Map();
      depth = 1;
      continue;
    }
    if (delimiter === "{") depth += 1;
    if (depth === 1 && selector) {
      const colon = value.indexOf(":");
      if (colon >= 0) {
        const property = value.slice(0, colon).trim().toLowerCase();
        const raw = value.slice(colon + 1).trim().replace(/\s*!important\s*$/iu, "");
        if (property && raw) setDeclaration(declarations, property, raw);
      }
    }
    if (delimiter === "}") depth -= 1;
    if (delimiter === "}" && depth === 0 && selector) {
      rules.push({ selectors: selector.split(",").map((part) => part.trim()).filter(Boolean), declarations });
    }
  }
  return { rules, atRules };
}

function canonicalSelector(selector: string): string {
  return selector.toLowerCase().split(".").sort().join(".");
}

function canonicalFallbacks(fallbacks: Partial<Record<ThemeTokenName, readonly string[]>>) {
  return Object.fromEntries(Object.entries(fallbacks).map(([token, keys]) => [
    token,
    keys.map((key) => {
      const colon = key.indexOf(":");
      return canonicalSelector(key.slice(0, colon)) + key.slice(colon);
    }),
  ]));
}

const NOVA_TERMINAL_SELECTORS: readonly (readonly [ThemeTokenName, string])[] = [
  ["terminal-black", "terminal.black"],
  ["terminal-red", "terminal.red"],
  ["terminal-green", "terminal.green"],
  ["terminal-yellow", "terminal.yellow"],
  ["terminal-blue", "terminal.blue"],
  ["terminal-magenta", "terminal.magenta"],
  ["terminal-cyan", "terminal.cyan"],
  ["terminal-white", "terminal.white"],
  ["terminal-bright-black", "terminal.bright-black"],
  ["terminal-bright-red", "terminal.bright-red"],
  ["terminal-bright-green", "terminal.bright-green"],
  ["terminal-bright-yellow", "terminal.bright-yellow"],
  ["terminal-bright-blue", "terminal.bright-blue"],
  ["terminal-bright-magenta", "terminal.bright-magenta"],
  ["terminal-bright-cyan", "terminal.bright-cyan"],
  ["terminal-bright-white", "terminal.bright-white"],
];

const NOVA_FALLBACKS: Partial<Record<ThemeTokenName, readonly string[]>> = {
  background: ["meta.document:background-color", "meta.document:background"],
  "background-alt": ["meta.window:background-color", "meta.window:background"],
  "background-win-alt": ["meta.titlebar:background-color", "meta.titlebar:background"],
  header: ["meta.titlebar:background-color", "meta.titlebar:background"],
  sidebar: ["meta.window:background-color", "meta.window:background"],
  panel: ["meta.window:background-color", "meta.window:background"],
  foreground: ["meta.text:color"],
  "foreground-subtlest": ["meta.gutter:color"],
  border: [
    "meta.window:border-color",
    "meta.document:border-color",
    "meta.indentguide:border-color",
    "meta.window:border",
    "meta.document:border",
  ],
  input: ["meta.textfield:background-color", "meta.textfield:background"],
  "input-border": ["meta.textfield:border-color", "meta.textfield:border"],
  "input-border-focused": ["meta.textfield.active:border-color", "meta.textfield.active:border"],
  selected: ["meta.text.selected:background-color", "meta.text.selected:background"],
  primary: ["meta.button.selected:background-color", "meta.button.selected:background"],
  "primary-foreground": ["meta.button.selected:color"],
  secondary: ["meta.button:background-color", "meta.button:background"],
  "terminal-bg": ["meta.document:background-color", "meta.document:background"],
  "terminal-fg": ["meta.text:color"],
  "terminal-selection": ["meta.text.selected:background-color", "meta.text.selected:background"],
  ...Object.fromEntries(
    NOVA_TERMINAL_SELECTORS.map(([token, selector]) => [token, [`${selector}:color`]]),
  ),
};

/**
 * Nova syntax selectors (Nova's theme documentation, syntax highlighting) mapped onto Orvlet's
 * optional editor syntax tokens, one per palette slot. Each token takes the `color` of the first
 * selector in its order that the theme sets; every other syntax selector is reported.
 */
const NOVA_SYNTAX_FALLBACKS: Partial<Record<ThemeTokenName, readonly string[]>> = {
  "syntax-keyword": ["keyword:color", "keyword.construct:color", "keyword.modifier:color", "declaration:color"],
  "syntax-string": ["string:color"],
  "syntax-string-special": ["regex:color", "string.escape:color", "string.regex:color"],
  "syntax-value": ["value.number:color", "value:color", "value.boolean:color", "value.null:color"],
  "syntax-constant": ["identifier.constant:color", "identifier.core:color"],
  "syntax-type": ["identifier.type:color", "identifier.type.class:color", "identifier.namespace:color"],
  "syntax-function": ["identifier.function:color", "identifier.method:color"],
  "syntax-property": ["identifier.property:color", "tag.attribute.name:color", "identifier.key:color"],
  "syntax-parameter": ["identifier.argument:color", "identifier.variable:color", "identifier:color"],
  "syntax-tag": ["tag:color", "tag.framework:color"],
  "syntax-comment": ["comment:color"],
  "syntax-punctuation": ["operator:color", "bracket:color"],
  "syntax-meta": ["processing:color", "identifier.decorator:color"],
};

/**
 * Translates a Nova theme CSS file into an Orvlet user theme (Nova has no theme JSON format).
 * Parses the file as data only: selectors and declarations are extracted with a small scanner and
 * no CSS is applied, evaluated or passed through.
 */
export function translateNovaThemeFile(
  text: string,
  input: CrossEditorThemeProvenanceInput = {},
): CrossEditorThemeTranslation {
  const report = emptyReport("nova-css", input);
  const fail = (error: string): CrossEditorThemeTranslation => ({ error, report });
  if (new TextEncoder().encode(text).byteLength > NOVA_THEME_MAX_BYTES)
    return fail("The theme file is larger than 256 KiB.");
  const { rules, atRules } = parseNovaRules(stripCssComments(text));
  if (atRules.length > 0) {
    report.unsupported.push({
      kind: "atRules",
      status: "unsupported",
      detail: "CSS at-rules were ignored. No imports were read or fetched.",
      count: atRules.length,
      items: [...new Set(atRules)].sort().slice(0, MAX_LISTED_UNSUPPORTED_ITEMS),
    });
  }
  if (rules.length === 0) return fail("The file contains no Nova theme rules to translate.");
  const colors = new Map<string, string>();
  const syntaxColors = new Map<string, string>();
  const syntaxSelectors = new Set<string>();
  const sourceKeys = new Map<string, string>();
  let interfaceStyle: string | undefined;
  let hasVibrancy = false;
  let hasSystemAccent = false;
  for (const rule of rules) {
    for (const rawSelector of rule.selectors) {
      const original = rawSelector.toLowerCase();
      const selector = canonicalSelector(original);
      if (selector === "meta") {
        interfaceStyle = rule.declarations.get("-theme-interface-style") ?? interfaceStyle;
        const displayName = rule.declarations.get("-theme-display-name")?.replace(/^(["'])(.*)\1$/su, "$2").trim();
        if (displayName) report.provenance.sourceName = displayName;
        if (rule.declarations.has("-theme-vibrancy")) hasVibrancy = true;
        if (rule.declarations.has("-theme-accent-color")) hasSystemAccent = true;
        continue;
      }
      const isSyntax = !selector.split(".").some((part) => part === "meta" || part === "terminal");
      if (isSyntax) syntaxSelectors.add(selector);
      const group = isSyntax ? syntaxColors : colors;
      for (const [property, value] of rule.declarations) {
        const key = `${selector}:${property}`;
        setDeclaration(group, key, value);
        sourceKeys.set(key, `${original}:${property}`);
      }
    }
  }
  const style = interfaceStyle?.trim().toLowerCase();
  let appearance: ThemeAppearance;
  if (style === undefined || style === "") {
    appearance = "light";
    report.notes.push(
      "The theme does not declare -theme-interface-style; Nova's documented default (light) was used.",
    );
  } else if (style === "dark" || style === "light") {
    appearance = style;
  } else {
    return fail(`The theme declares an unknown -theme-interface-style ("${style.slice(0, 40)}").`);
  }
  report.appearance = appearance;
  const { tokens, usedKeys } = mapTokens(report, colors, canonicalFallbacks(NOVA_FALLBACKS), normalizeNovaColor);
  // Syntax selectors fill Orvlet's optional editor syntax tokens (one color per palette slot).
  const syntax = mapTokens(report, syntaxColors, canonicalFallbacks(NOVA_SYNTAX_FALLBACKS), normalizeNovaColor);
  Object.assign(tokens, syntax.tokens);
  const usedSyntaxSelectors = new Set([...syntax.usedKeys].map((key) => key.slice(0, key.lastIndexOf(":"))));
  const unmappedSyntax = [...syntaxSelectors].filter((selector) => !usedSyntaxSelectors.has(selector))
    .map((selector) => sourceKeys.get(`${selector}:color`)?.split(":")[0] ?? selector).sort();
  if (unmappedSyntax.length > 0) {
    report.unsupported.push({
      kind: "syntaxSelectors",
      status: "unsupported",
      detail:
        "These syntax selectors have no Orvlet palette slot of their own (or set no plain color); text they cover keeps the slot of its broader kind.",
      count: unmappedSyntax.length,
      items: unmappedSyntax.slice(0, MAX_LISTED_UNSUPPORTED_ITEMS),
    });
  }
  const syntaxStyles = [...syntaxColors.keys()].filter((key) => !key.endsWith(":color")).length;
  if (syntaxStyles > 0) {
    report.unsupported.push({
      kind: "syntaxStyles",
      status: "unsupported",
      detail:
        "Syntax font styles and backgrounds (bold, italic, underline, background color) are not translated; Orvlet's editor keeps its own type styles.",
      count: syntaxStyles,
    });
  }
  if (hasVibrancy) {
    report.unsupported.push({
      kind: "-theme-vibrancy",
      status: "unsupported",
      detail: "Orvlet has no per-theme vibrancy switch; the theme's colors were still translated.",
    });
  }
  if (hasSystemAccent) {
    report.unsupported.push({
      kind: "-theme-accent-color",
      status: "unsupported",
      detail:
        "Orvlet's accent preference is separate from the theme; the theme's colors were still translated.",
    });
  }
  for (const entry of report.mapped) entry.from = sourceKeys.get(entry.from) ?? entry.from;
  for (const entry of report.invalidColors) entry.key = sourceKeys.get(entry.key) ?? entry.key;
  const ignored = [...colors.keys()].filter((key) => !usedKeys.has(key)).map((key) => sourceKeys.get(key) ?? key).sort();
  report.ignoredColorKeyCount = ignored.length;
  report.ignoredColorKeys = ignored.slice(0, MAX_LISTED_IGNORED_KEYS);
  return finishTranslation(report, report.provenance.sourceName ?? fileStem(input.fileLabel), appearance, tokens);
}
