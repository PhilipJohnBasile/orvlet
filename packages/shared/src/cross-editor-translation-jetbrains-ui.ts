/** JetBrains `.theme.json` UI theme translation; see cross-editor-translation.ts. Pure, data only. */
import type { ThemeAppearance, ThemeTokenName } from "./color-themes.js";
import {
  JETBRAINS_UI_THEME_MAX_BYTES,
  MAX_LISTED_IGNORED_KEYS,
  MAX_LISTED_UNSUPPORTED_ITEMS,
  emptyReport,
  fileStem,
  finishTranslation,
  mapTokens,
  parseCrossEditorJson,
  type CrossEditorThemeProvenanceInput,
  type CrossEditorThemeTranslation,
} from "./cross-editor-translation-core.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

const MAX_UI_KEYS = 2000;

/**
 * Flattens the `ui` object to dotted keys. String leaves are colors (or palette names); any other
 * leaf (font name, arc, width) is collected separately so it can be reported, never interpreted.
 */
function flattenUi(
  node: Record<string, unknown>,
  prefix: string,
  colors: Map<string, string>,
  nonColors: string[],
): void {
  for (const [key, value] of Object.entries(node)) {
    if (colors.size + nonColors.length >= MAX_UI_KEYS) return;
    const path = prefix === "" ? key : `${prefix}.${key}`;
    if (typeof value === "string") {
      if (value.trim() !== "") colors.set(path, value.trim());
    } else if (isRecord(value)) {
      flattenUi(value, path, colors, nonColors);
    } else {
      nonColors.push(path);
    }
  }
}

const JETBRAINS_UI_FALLBACKS: Partial<Record<ThemeTokenName, readonly string[]>> = {
  background: ["Panel.background", "*.background"],
  "background-alt": ["ToolWindow.background", "Panel.background"],
  "background-win-alt": ["MainToolbar.background", "ToolBar.background", "MenuBar.background"],
  header: ["MainToolbar.background", "ToolBar.background", "MenuBar.background"],
  panel: ["Panel.background"],
  sidebar: ["ToolWindow.background", "ToolWindow.Header.background", "Panel.background"],
  surface: ["Popup.background", "Panel.background"],
  card: ["Popup.background", "Panel.background"],
  popover: ["Popup.background"],
  menu: ["PopupMenu.background", "Menu.background", "Popup.background"],
  "menu-hover": ["MenuItem.selectionBackground", "PopupMenu.selectionBackground"],
  "card-selected": ["List.selectionBackground", "Tree.selectionBackground"],
  selected: ["List.selectionBackground", "Tree.selectionBackground", "Table.selectionBackground"],
  hover: ["ActionButton.hoverBackground", "List.hoverBackground"],
  "surface-hover": ["ActionButton.hoverBackground", "List.hoverBackground"],
  foreground: ["Label.foreground", "*.foreground", "Panel.foreground"],
  "foreground-subtle": ["Label.infoForeground", "Component.infoForeground", "Label.disabledForeground"],
  "foreground-subtlest": ["Label.disabledForeground", "TextField.disabledForeground"],
  border: ["Borders.color", "Component.borderColor", "Separator.separatorColor"],
  "card-border": ["Component.borderColor", "Borders.color"],
  "popover-border": ["Popup.borderColor", "Component.borderColor", "Borders.color"],
  input: ["TextField.background", "SearchField.background", "TextArea.background"],
  "input-border": ["TextField.borderColor", "Component.borderColor", "Borders.color"],
  "input-border-focused": ["Component.focusedBorderColor", "Component.focusColor"],
  ring: ["Component.focusColor", "Component.focusedBorderColor"],
  primary: [
    "Button.default.startBackground",
    "Button.default.background",
    "Button.default.startBorderColor",
  ],
  "primary-foreground": ["Button.default.foreground"],
  secondary: ["Button.startBackground", "Button.background"],
  brand: ["Link.activeForeground", "Link.hoverForeground", "Hyperlink.linkColor"],
  "icon-blue": ["Link.activeForeground"],
  tag: ["Badge.background"],
};

/**
 * Translates a JetBrains `.theme.json` UI theme into an Orvlet user theme for the single
 * appearance its `dark` flag declares. Parses data only: `editorScheme` is never followed, icon
 * overrides and background images are reported, and editor/terminal colors are never fabricated
 * from UI colors (they belong to the companion `.icls` scheme).
 */
export function translateJetBrainsUiThemeFile(
  text: string,
  input: CrossEditorThemeProvenanceInput = {},
): CrossEditorThemeTranslation {
  const report = emptyReport("jetbrains-theme-json", input);
  const fail = (error: string): CrossEditorThemeTranslation => ({ error, report });
  if (new TextEncoder().encode(text).byteLength > JETBRAINS_UI_THEME_MAX_BYTES)
    return fail("The theme file is larger than 256 KiB.");
  const parsed = parseCrossEditorJson(text);
  if (!parsed.ok)
    return fail("The theme file is not valid JSON (comments and trailing commas are allowed).");
  if (!isRecord(parsed.value)) return fail("The theme file is not a JetBrains UI theme object.");
  const record = parsed.value;
  const sourceName = stringField(record, "name");
  if (sourceName) report.provenance.sourceName = sourceName;
  const author = stringField(record, "author");
  if (author && !report.provenance.publisher) report.provenance.publisher = author;
  if (typeof record.dark !== "boolean") {
    return fail(
      'The theme does not declare its appearance ("dark": true or false), so Orvlet will not guess it.',
    );
  }
  const appearance: ThemeAppearance = record.dark ? "dark" : "light";
  report.appearance = appearance;
  if (!isRecord(record.ui) || Object.keys(record.ui).length === 0)
    return fail("The theme declares no UI colors to translate.");
  const palette = new Map<string, string>();
  if (isRecord(record.colors)) {
    for (const [key, value] of Object.entries(record.colors)) {
      if (typeof value === "string" && value.trim() !== "") palette.set(key, value.trim());
    }
  }
  const rawColors = new Map<string, string>();
  const nonColors: string[] = [];
  flattenUi(record.ui, "", rawColors, nonColors);
  if (rawColors.size === 0) return fail("The theme declares no UI colors to translate.");
  // A ui value naming a palette entry resolves one level, in-file data only.
  const colors = new Map<string, string>();
  for (const [key, value] of rawColors) colors.set(key, palette.get(value) ?? value);
  const { tokens, usedKeys } = mapTokens(report, colors, JETBRAINS_UI_FALLBACKS);
  if (isRecord(record.icons) && Object.keys(record.icons).length > 0) {
    report.unsupported.push({
      kind: "icons",
      status: "unsupported",
      detail: "Orvlet has no icon theme surface; icon overrides were not imported.",
      count: Object.keys(record.icons).length,
      items: Object.keys(record.icons).sort().slice(0, MAX_LISTED_UNSUPPORTED_ITEMS),
    });
  }
  const editorScheme = stringField(record, "editorScheme");
  if (editorScheme) {
    report.unsupported.push({
      kind: "editorScheme",
      status: "unsupported",
      detail: `The companion editor scheme "${editorScheme}" is not followed; import that .icls file separately for editor and terminal colors.`,
    });
  }
  if (stringField(record, "background") || isRecord(record.background)) {
    report.unsupported.push({
      kind: "backgroundImage",
      status: "unsupported",
      detail: "Background images have no Orvlet theme equivalent and were not imported.",
    });
  }
  if (nonColors.length > 0) {
    report.unsupported.push({
      kind: "nonColorUi",
      status: "unsupported",
      detail:
        "Non-color UI settings (fonts, arcs, widths) have no Orvlet theme token; only colors were translated.",
      count: nonColors.length,
      items: [...nonColors].sort().slice(0, MAX_LISTED_UNSUPPORTED_ITEMS),
    });
  }
  const ignored = [...colors.keys()].filter((key) => !usedKeys.has(key)).sort();
  report.ignoredColorKeyCount = ignored.length;
  report.ignoredColorKeys = ignored.slice(0, MAX_LISTED_IGNORED_KEYS);
  return finishTranslation(report, sourceName ?? fileStem(input.fileLabel), appearance, tokens);
}
