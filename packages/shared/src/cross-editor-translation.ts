/**
 * Cross-editor translation (specs/cross-editor-compatibility.md). Pure: no I/O, no network.
 * VS Code and Cursor share one declarative theme format; this module also translates JetBrains
 * `.icls` editor color schemes (XML), JetBrains `.theme.json` UI themes and Nova theme CSS files
 * (Nova has no theme JSON) into an Orvlet user color theme. Every source file is parsed as data
 * only (manifest classification
 * lives in cross-editor-manifest.ts). Foreign executable code is reported as unsupported, never
 * executed or approximated.
 */
import type { ThemeAppearance, ThemeTokenName } from "./color-themes.js";
import { checkThemeInputBorder } from "./color-themes-legibility.js";
import {
  MAX_LISTED_IGNORED_KEYS,
  VS_CODE_THEME_MAX_BYTES,
  emptyReport,
  fileStem,
  finishTranslation,
  isRecord,
  mapTokens,
  stringField,
  parseCrossEditorJson,
  type CrossEditorThemeTranslation,
  type VsCodeThemeProvenanceInput,
} from "./cross-editor-translation-core.js";
import { vsCodeThemeLayers } from "./cross-editor-vscode-includes.js";
import { applyVsCodeSyntax } from "./cross-editor-vscode-syntax.js";

export {
  JETBRAINS_THEME_MAX_BYTES,
  JETBRAINS_UI_THEME_MAX_BYTES,
  NOVA_THEME_MAX_BYTES,
  VS_CODE_THEME_MAX_BYTES,
  parseCrossEditorJson,
  type CrossEditorPiece,
  type CrossEditorProvenance,
  type CrossEditorStatus,
  type CrossEditorThemeFormat,
  type CrossEditorThemeProvenanceInput,
  type CrossEditorThemeReport,
  type CrossEditorThemeTranslation,
  type VsCodeThemeProvenanceInput,
} from "./cross-editor-translation-core.js";
export { translateJetBrainsThemeFile } from "./cross-editor-translation-jetbrains.js";
export { translateJetBrainsUiThemeFile } from "./cross-editor-translation-jetbrains-ui.js";
export { translateNovaThemeFile } from "./cross-editor-translation-nova.js";

// ------------------------------------------------------------ workbench colors -> Orvlet tokens

/** Each Orvlet token takes the first present, valid VS Code `colors` key in its fallback order. */
const COLOR_KEY_FALLBACKS: Partial<Record<ThemeTokenName, readonly string[]>> = {
  background: ["editor.background"],
  "background-alt": ["activityBar.background", "sideBar.background"],
  "background-win-alt": ["titleBar.activeBackground", "activityBar.background"],
  header: ["titleBar.activeBackground"],
  panel: ["panel.background", "sideBar.background"],
  sidebar: ["sideBar.background"],
  surface: ["editorWidget.background"],
  "surface-hover": ["list.hoverBackground"],
  card: ["editorWidget.background", "editorHoverWidget.background"],
  "card-selected": ["list.activeSelectionBackground"],
  popover: ["editorHoverWidget.background", "editorWidget.background"],
  menu: ["dropdown.background", "menu.background", "editorWidget.background"],
  "menu-hover": ["menu.selectionBackground", "list.hoverBackground"],
  input: ["input.background"],
  foreground: ["editor.foreground", "foreground"],
  "foreground-subtle": ["descriptionForeground", "tab.inactiveForeground"],
  "foreground-subtlest": ["editorLineNumber.foreground", "tab.inactiveForeground"],
  border: [
    "sideBar.border",
    "panel.border",
    "contrastBorder",
    "widget.border",
    "editorWidget.border",
  ],
  "card-border": ["editorWidget.border", "widget.border"],
  "popover-border": ["editorHoverWidget.border", "editorWidget.border"],
  "input-border": ["input.border"],
  "input-border-focused": ["focusBorder"],
  success: ["testing.iconPassed", "gitDecoration.addedResourceForeground", "terminal.ansiGreen"],
  warning: ["editorWarning.foreground", "list.warningForeground", "terminal.ansiYellow"],
  destructive: ["editorError.foreground", "errorForeground", "list.errorForeground"],
  "diff-added": ["diffEditor.insertedTextBackground", "diffEditorGutter.insertedLineBackground"],
  "diff-removed": ["diffEditor.removedTextBackground", "diffEditorGutter.removedLineBackground"],
  toast: ["notifications.background"],
  tooltip: ["editorHoverWidget.background"],
  "tooltip-foreground": ["notifications.foreground", "editorHoverWidget.foreground"],
  tag: ["badge.background"],
  "find-highlight": ["editor.findMatchHighlightBackground"],
  "find-highlight-active": ["editor.findMatchBackground"],
  hover: ["list.hoverBackground"],
  selected: ["list.activeSelectionBackground", "list.inactiveSelectionBackground"],
  primary: ["button.background", "activityBarBadge.background"],
  "primary-foreground": ["button.foreground", "activityBarBadge.foreground"],
  secondary: ["button.secondaryBackground"],
  ring: ["focusBorder"],
  brand: ["textLink.foreground", "textLink.activeForeground"],
  "icon-blue": ["terminal.ansiBlue", "textLink.foreground"],
  "terminal-bg": ["terminal.background", "panel.background"],
  "terminal-fg": ["terminal.foreground", "editor.foreground"],
  "terminal-cursor": ["terminalCursor.foreground", "editorCursor.foreground"],
  "terminal-cursor-accent": ["terminalCursor.background", "terminal.background"],
  "terminal-selection": ["terminal.selectionBackground", "editor.selectionBackground"],
  "terminal-selection-inactive": ["terminal.inactiveSelectionBackground", "editor.inactiveSelectionBackground"],
  "terminal-black": ["terminal.ansiBlack"],
  "terminal-red": ["terminal.ansiRed"],
  "terminal-green": ["terminal.ansiGreen"],
  "terminal-yellow": ["terminal.ansiYellow"],
  "terminal-blue": ["terminal.ansiBlue"],
  "terminal-magenta": ["terminal.ansiMagenta"],
  "terminal-cyan": ["terminal.ansiCyan"],
  "terminal-white": ["terminal.ansiWhite"],
  "terminal-bright-black": ["terminal.ansiBrightBlack"],
  "terminal-bright-red": ["terminal.ansiBrightRed"],
  "terminal-bright-green": ["terminal.ansiBrightGreen"],
  "terminal-bright-yellow": ["terminal.ansiBrightYellow"],
  "terminal-bright-blue": ["terminal.ansiBrightBlue"],
  "terminal-bright-magenta": ["terminal.ansiBrightMagenta"],
  "terminal-bright-cyan": ["terminal.ansiBrightCyan"],
  "terminal-bright-white": ["terminal.ansiBrightWhite"],
};

function appearanceOf(
  record: Record<string, unknown>,
  uiTheme: string | undefined,
): ThemeAppearance | undefined {
  const type = stringField(record, "type")?.toLowerCase();
  if (type === "dark" || type === "light") return type;
  if (type === "hc" || type === "hcblack" || type === "hc-black") return "dark";
  if (type === "hclight" || type === "hc-light") return "light";
  const ui = uiTheme?.trim().toLowerCase();
  if (ui === "vs-dark" || ui === "hc-black") return "dark";
  if (ui === "vs" || ui === "hc-light") return "light";
  return undefined;
}

export function translateVsCodeThemeFile(
  text: string,
  input: VsCodeThemeProvenanceInput = {},
): CrossEditorThemeTranslation {
  const report = emptyReport("vscode", input);
  const fail = (error: string): CrossEditorThemeTranslation => ({ error, report });
  if (new TextEncoder().encode(text).byteLength > VS_CODE_THEME_MAX_BYTES)
    return fail("The theme file is larger than 256 KiB.");
  const parsed = parseCrossEditorJson(text);
  if (!parsed.ok)
    return fail("The theme file is not valid JSON (comments and trailing commas are allowed).");
  if (!isRecord(parsed.value)) return fail("The theme file is not a VS Code theme object.");
  const record = parsed.value;
  const sourceName = stringField(record, "name");
  if (sourceName) report.provenance.sourceName = sourceName;
  const layers = vsCodeThemeLayers(record, input, report);
  const inherited = layers.findLast((layer) => stringField(layer, "type") !== undefined);
  const appearance = appearanceOf(record, input.uiTheme ?? stringField(record, "uiTheme"))
    ?? (inherited && appearanceOf(inherited, undefined));
  if (!appearance) {
    return fail(`The theme does not declare its appearance in "type" or the manifest's "uiTheme".`);
  }
  report.appearance = appearance;
  const colors = new Map<string, unknown>();
  for (const layer of layers) {
    if (!isRecord(layer.colors)) continue;
    for (const [key, value] of Object.entries(layer.colors)) colors.set(key, value);
  }
  const { tokens, usedKeys } = mapTokens(report, colors, COLOR_KEY_FALLBACKS);
  const ignored = [...colors.keys()].filter((key) => !usedKeys.has(key)).sort();
  report.ignoredColorKeyCount = ignored.length;
  report.ignoredColorKeys = ignored.slice(0, MAX_LISTED_IGNORED_KEYS);
  applyVsCodeSyntax(layers, tokens, report);
  if (Object.keys(tokens).length === 0 && colors.size === 0
    && !layers.some((layer) => layer.tokenColors !== undefined || layer.semanticTokenColors !== undefined)) {
    return fail("The theme declares no workbench colors or token colors to translate.");
  }
  if (Object.keys(tokens).length > 0) {
    const warning = checkThemeInputBorder(tokens, appearance);
    if (warning) report.notes.push(warning.message);
  }
  return finishTranslation(report, sourceName ?? fileStem(input.fileLabel), appearance, tokens);
}
