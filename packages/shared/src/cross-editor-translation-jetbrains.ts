/** JetBrains `.icls` theme translation; see cross-editor-translation.ts. Pure, data only. */
import type { ThemeAppearance, ThemeTokenName } from "./color-themes.js";
import {
  JETBRAINS_THEME_MAX_BYTES,
  MAX_LISTED_IGNORED_KEYS,
  MAX_LISTED_UNSUPPORTED_ITEMS,
  emptyReport,
  fileStem,
  finishTranslation,
  mapTokens,
  type CrossEditorThemeProvenanceInput,
  type CrossEditorThemeTranslation,
} from "./cross-editor-translation-core.js";

const XML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

/** Decodes only the predefined XML entities and numeric references; anything else stays literal. */
function decodeXmlEntities(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/giu, (whole, entity: string) => {
    if (entity.startsWith("#x") || entity.startsWith("#X")) {
      const code = Number.parseInt(entity.slice(2), 16);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    if (entity.startsWith("#")) {
      const code = Number.parseInt(entity.slice(1), 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return XML_ENTITIES[entity.toLowerCase()] ?? whole;
  });
}

function xmlAttributes(tagInner: string): Map<string, string> {
  const attributes = new Map<string, string>();
  for (const match of tagInner.matchAll(/([\w.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/gu)) {
    attributes.set(match[1]!.toLowerCase(), decodeXmlEntities(match[2] ?? match[3] ?? ""));
  }
  return attributes;
}

function xmlBlock(text: string, tag: string): string | undefined {
  const open = new RegExp(`<${tag}\\b[^>]*>`, "iu").exec(text);
  if (!open) return undefined;
  const start = open.index + open[0].length;
  const end = text.toLowerCase().indexOf(`</${tag.toLowerCase()}>`, start);
  return end === -1 ? undefined : text.slice(start, end);
}

/** JetBrains writes bare hex (`a9b7c6`); restore `#` so the shared color validator decides. */
function jetBrainsColor(raw: string): string {
  const trimmed = raw.trim();
  return /^[0-9a-f]{3,8}$/iu.test(trimmed) ? `#${trimmed}` : trimmed;
}

interface JetBrainsAttribute {
  name: string;
  colors: Map<string, string>; // FOREGROUND / BACKGROUND / EFFECT_COLOR
  hasFontOrEffectType: boolean;
  hasBaseAttributes: boolean;
}

function parseJetBrainsAttributes(block: string): JetBrainsAttribute[] {
  const parsed: JetBrainsAttribute[] = [];
  let current: JetBrainsAttribute | undefined;
  let inValue = false;
  for (const match of block.matchAll(/<(\/?)(option|value)\b([^>]*)>/giu)) {
    const closing = match[1] === "/";
    const tag = match[2]!.toLowerCase();
    const inner = match[3] ?? "";
    const selfClosing = /\/\s*$/u.test(inner);
    if (tag === "value") {
      inValue = !closing && !selfClosing;
      continue;
    }
    if (closing) {
      if (!inValue && current) {
        parsed.push(current);
        current = undefined;
      }
      continue;
    }
    const attributes = xmlAttributes(inner);
    const name = attributes.get("name") ?? "";
    if (!current) {
      current = {
        name,
        colors: new Map(),
        hasFontOrEffectType: false,
        hasBaseAttributes: attributes.has("baseattributes"),
      };
      if (selfClosing) {
        parsed.push(current);
        current = undefined;
      }
      continue;
    }
    const value = attributes.get("value");
    if (value === undefined) continue;
    const key = name.toUpperCase();
    if (key === "FOREGROUND" || key === "BACKGROUND" || key === "EFFECT_COLOR") {
      current.colors.set(key, value);
    } else if (key === "FONT_TYPE" || key === "EFFECT_TYPE") {
      if (value.trim() !== "" && value.trim() !== "0") current.hasFontOrEffectType = true;
    }
  }
  if (current) parsed.push(current);
  return parsed;
}

/** Attribute names whose colors the fallback table below consumes; the rest are syntax scopes. */
const JETBRAINS_CONSUMED_ATTRIBUTES: ReadonlySet<string> = new Set([
  "TEXT",
  "DEFAULT_COMMENT",
  "HYPERLINK_ATTRIBUTES",
  "ERRORS_ATTRIBUTES",
  "WARNING_ATTRIBUTES",
  "DIFF_INSERTED",
  "DIFF_DELETED",
  "SEARCH_RESULT_ATTRIBUTES",
  "TEXT_SEARCH_RESULT_ATTRIBUTES",
  "CONSOLE_NORMAL_OUTPUT",
  "CONSOLE_ERROR_OUTPUT",
  "CONSOLE_BLACK_OUTPUT",
  "CONSOLE_RED_OUTPUT",
  "CONSOLE_GREEN_OUTPUT",
  "CONSOLE_YELLOW_OUTPUT",
  "CONSOLE_BLUE_OUTPUT",
  "CONSOLE_MAGENTA_OUTPUT",
  "CONSOLE_CYAN_OUTPUT",
  "CONSOLE_GRAY_OUTPUT",
  "CONSOLE_WHITE_OUTPUT",
  "CONSOLE_DARKGRAY_OUTPUT",
  "CONSOLE_BLACK_BRIGHT_OUTPUT",
  "CONSOLE_RED_BRIGHT_OUTPUT",
  "CONSOLE_GREEN_BRIGHT_OUTPUT",
  "CONSOLE_YELLOW_BRIGHT_OUTPUT",
  "CONSOLE_BLUE_BRIGHT_OUTPUT",
  "CONSOLE_MAGENTA_BRIGHT_OUTPUT",
  "CONSOLE_CYAN_BRIGHT_OUTPUT",
  "CONSOLE_GRAY_BRIGHT_OUTPUT",
  "CONSOLE_WHITE_BRIGHT_OUTPUT",
]);

function jetBrainsConsole(name: string): string {
  return `attributes:${name}.FOREGROUND`;
}

const JETBRAINS_FALLBACKS: Partial<Record<ThemeTokenName, readonly string[]>> = {
  background: ["attributes:TEXT.BACKGROUND", "colors:CONSOLE_BACKGROUND_KEY"],
  "background-alt": ["colors:GUTTER_BACKGROUND"],
  sidebar: ["colors:GUTTER_BACKGROUND"],
  panel: ["colors:GUTTER_BACKGROUND"],
  foreground: ["attributes:TEXT.FOREGROUND"],
  "foreground-subtle": ["attributes:DEFAULT_COMMENT.FOREGROUND"],
  "foreground-subtlest": ["colors:LINE_NUMBERS_COLOR"],
  border: ["colors:INDENT_GUIDE", "colors:RIGHT_MARGIN_COLOR", "colors:FOLDED_TEXT_BORDER_COLOR"],
  selected: ["colors:SELECTION_BACKGROUND"],
  brand: ["attributes:HYPERLINK_ATTRIBUTES.FOREGROUND", jetBrainsConsole("CONSOLE_BLUE_OUTPUT")],
  "icon-blue": [
    jetBrainsConsole("CONSOLE_BLUE_OUTPUT"),
    "attributes:HYPERLINK_ATTRIBUTES.FOREGROUND",
  ],
  success: [jetBrainsConsole("CONSOLE_GREEN_OUTPUT")],
  warning: [
    "attributes:WARNING_ATTRIBUTES.EFFECT_COLOR",
    "attributes:WARNING_ATTRIBUTES.FOREGROUND",
    jetBrainsConsole("CONSOLE_YELLOW_OUTPUT"),
  ],
  destructive: [
    "attributes:ERRORS_ATTRIBUTES.EFFECT_COLOR",
    jetBrainsConsole("CONSOLE_ERROR_OUTPUT"),
    jetBrainsConsole("CONSOLE_RED_OUTPUT"),
  ],
  "diff-added": ["attributes:DIFF_INSERTED.BACKGROUND"],
  "diff-removed": ["attributes:DIFF_DELETED.BACKGROUND"],
  "find-highlight": [
    "attributes:TEXT_SEARCH_RESULT_ATTRIBUTES.BACKGROUND",
    "attributes:SEARCH_RESULT_ATTRIBUTES.BACKGROUND",
  ],
  "find-highlight-active": [
    "attributes:SEARCH_RESULT_ATTRIBUTES.BACKGROUND",
    "attributes:TEXT_SEARCH_RESULT_ATTRIBUTES.BACKGROUND",
  ],
  "terminal-bg": ["colors:CONSOLE_BACKGROUND_KEY", "attributes:TEXT.BACKGROUND"],
  "terminal-fg": [jetBrainsConsole("CONSOLE_NORMAL_OUTPUT"), "attributes:TEXT.FOREGROUND"],
  "terminal-cursor": ["colors:CARET_COLOR"],
  "terminal-selection": ["colors:SELECTION_BACKGROUND"],
  "terminal-black": [jetBrainsConsole("CONSOLE_BLACK_OUTPUT")],
  "terminal-red": [jetBrainsConsole("CONSOLE_RED_OUTPUT")],
  "terminal-green": [jetBrainsConsole("CONSOLE_GREEN_OUTPUT")],
  "terminal-yellow": [jetBrainsConsole("CONSOLE_YELLOW_OUTPUT")],
  "terminal-blue": [jetBrainsConsole("CONSOLE_BLUE_OUTPUT")],
  "terminal-magenta": [jetBrainsConsole("CONSOLE_MAGENTA_OUTPUT")],
  "terminal-cyan": [jetBrainsConsole("CONSOLE_CYAN_OUTPUT")],
  "terminal-white": [
    jetBrainsConsole("CONSOLE_GRAY_OUTPUT"),
    jetBrainsConsole("CONSOLE_WHITE_OUTPUT"),
  ],
  "terminal-bright-black": [
    jetBrainsConsole("CONSOLE_DARKGRAY_OUTPUT"),
    jetBrainsConsole("CONSOLE_BLACK_BRIGHT_OUTPUT"),
  ],
  "terminal-bright-red": [jetBrainsConsole("CONSOLE_RED_BRIGHT_OUTPUT")],
  "terminal-bright-green": [jetBrainsConsole("CONSOLE_GREEN_BRIGHT_OUTPUT")],
  "terminal-bright-yellow": [jetBrainsConsole("CONSOLE_YELLOW_BRIGHT_OUTPUT")],
  "terminal-bright-blue": [jetBrainsConsole("CONSOLE_BLUE_BRIGHT_OUTPUT")],
  "terminal-bright-magenta": [jetBrainsConsole("CONSOLE_MAGENTA_BRIGHT_OUTPUT")],
  "terminal-bright-cyan": [jetBrainsConsole("CONSOLE_CYAN_BRIGHT_OUTPUT")],
  "terminal-bright-white": [
    jetBrainsConsole("CONSOLE_WHITE_BRIGHT_OUTPUT"),
    jetBrainsConsole("CONSOLE_GRAY_BRIGHT_OUTPUT"),
  ],
};

function jetBrainsAppearance(parentScheme: string | undefined): ThemeAppearance | undefined {
  if (!parentScheme) return undefined;
  const parent = parentScheme.trim().toLowerCase();
  if (parent.includes("darcula") || parent.includes("dark")) return "dark";
  if (parent === "default" || parent.includes("light")) return "light";
  return undefined;
}

/**
 * Translates a JetBrains `.icls` editor color scheme (XML) into an Orvlet user theme. Parses the
 * file as data only: no DOM, no DTD, no entity resolution beyond the predefined XML entities, and
 * no `parent_scheme`/`baseAttributes` inheritance is followed.
 */
export function translateJetBrainsThemeFile(
  text: string,
  input: CrossEditorThemeProvenanceInput = {},
): CrossEditorThemeTranslation {
  const report = emptyReport("jetbrains-icls", input);
  const fail = (error: string): CrossEditorThemeTranslation => ({ error, report });
  if (new TextEncoder().encode(text).byteLength > JETBRAINS_THEME_MAX_BYTES)
    return fail("The color scheme file is larger than 1 MiB.");
  if (/<!DOCTYPE|<!ENTITY/iu.test(text))
    return fail("The color scheme contains a DTD, which Orvlet does not parse.");
  const schemeTag = /<scheme\b([^>]*)>/iu.exec(text);
  if (!schemeTag) return fail("The file is not a JetBrains color scheme (no <scheme> element).");
  const scheme = xmlAttributes(schemeTag[1] ?? "");
  const sourceName = scheme.get("name")?.trim() || undefined;
  if (sourceName) report.provenance.sourceName = sourceName;
  const parentScheme = scheme.get("parent_scheme");
  const appearance = jetBrainsAppearance(parentScheme);
  if (!appearance) {
    return fail(
      'The scheme\'s parent_scheme does not declare a known light or dark base ("Default", "Darcula", "… Light" or "… Dark"), so Orvlet will not guess its appearance.',
    );
  }
  report.appearance = appearance;
  const colorsBlock = xmlBlock(text, "colors");
  const attributesBlock = xmlBlock(text, "attributes");
  if (colorsBlock === undefined && attributesBlock === undefined)
    return fail("The scheme declares no <colors> or <attributes> to translate.");
  const colors = new Map<string, string>();
  if (colorsBlock !== undefined) {
    for (const match of colorsBlock.matchAll(/<option\b([^>]*?)(?:\/>|>(?:\s*<\/option>)?)/giu)) {
      const attributes = xmlAttributes(match[1] ?? "");
      const name = attributes.get("name")?.trim().toUpperCase();
      const value = attributes.get("value");
      if (name && value !== undefined && value.trim() !== "")
        colors.set(`colors:${name}`, jetBrainsColor(value));
    }
  }
  const attributes = attributesBlock !== undefined ? parseJetBrainsAttributes(attributesBlock) : [];
  for (const attribute of attributes) {
    for (const [key, value] of attribute.colors) {
      if (value.trim() !== "")
        colors.set(`attributes:${attribute.name.toUpperCase()}.${key}`, jetBrainsColor(value));
    }
  }
  if (colors.size === 0) return fail("The scheme declares no colors to translate.");
  const { tokens, usedKeys } = mapTokens(report, colors, JETBRAINS_FALLBACKS);
  const scopeDetail =
    "Per-scope syntax colors have no Orvlet token equivalent; the editor palette derives from the translated semantic tokens instead.";
  const syntaxAttributes = attributes
    .map((attribute) => attribute.name)
    .filter((name) => name !== "" && !JETBRAINS_CONSUMED_ATTRIBUTES.has(name.toUpperCase()));
  if (syntaxAttributes.length > 0) {
    report.unsupported.push({
      kind: "attributes",
      status: "unsupported",
      detail: scopeDetail,
      count: syntaxAttributes.length,
      items: [...syntaxAttributes].sort().slice(0, MAX_LISTED_UNSUPPORTED_ITEMS),
    });
  }
  const fontOrEffectCount = attributes.filter((attribute) => attribute.hasFontOrEffectType).length;
  if (fontOrEffectCount > 0) {
    report.unsupported.push({
      kind: "fontAndEffectTypes",
      status: "unsupported",
      detail:
        "Bold, italic and underline-effect styles have no Orvlet theme token; only colors were translated.",
      count: fontOrEffectCount,
    });
  }
  report.unsupported.push({
    kind: "inheritance",
    status: "unsupported",
    detail: `Colors inherited from the parent scheme${parentScheme ? ` "${parentScheme.trim()}"` : ""} or via baseAttributes are not resolved; only this file's own colors were translated.`,
  });
  const syntaxNames = new Set(syntaxAttributes.map((name) => name.toUpperCase()));
  const ignored = [...colors.keys()]
    .filter((key) => !usedKeys.has(key))
    .filter((key) => {
      if (!key.startsWith("attributes:")) return true;
      const attributeName = key.slice("attributes:".length).split(".")[0] ?? "";
      return !syntaxNames.has(attributeName);
    })
    .sort();
  report.ignoredColorKeyCount = ignored.length;
  report.ignoredColorKeys = ignored.slice(0, MAX_LISTED_IGNORED_KEYS);
  return finishTranslation(report, sourceName ?? fileStem(input.fileLabel), appearance, tokens);
}
