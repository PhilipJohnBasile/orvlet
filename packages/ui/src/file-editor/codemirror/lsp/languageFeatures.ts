// The editor extensions of language intelligence (specs/file-editor.md, "Language intelligence"):
// client-level extensions shared by every editor of a server, and the per-editor extension with
// the key bindings and the app's callbacks.
import {
  formatKeymap,
  hoverTooltips,
  serverCompletion,
  signatureHelp,
  type LSPClient,
  type LSPClientExtension,
} from "@codemirror/lsp-client";
import { lintGutter, nextDiagnostic, openLintPanel, previousDiagnostic } from "@codemirror/lint";
import { Prec, type Extension } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { codeActionPicker, codeActionsAt, renameSymbol, showCodeActions } from "./codeActions.js";
import { serverDiagnosticsWithActions } from "./diagnostics.js";
import { inlayHints } from "./inlayHints.js";
import { languageFeatureDeps, type LanguageFeatureDeps } from "./languageFeatureDeps.js";
import { closeReferences, findReferences, goToDefinition, referencesExtension } from "./navigation.js";

/** Extensions given to each LSPClient when it is created. */
export function languageClientExtensions(): readonly (Extension | LSPClientExtension)[] {
  return [
    serverCompletion(),
    hoverTooltips(),
    signatureHelp(),
    // Tells the server inlay hints are wanted (row 2689).
    { clientCapabilities: { textDocument: { inlayHint: { dynamicRegistration: false } } } },
    serverDiagnosticsWithActions({ quickFix: (view, from, to) => codeActionsAt(view, from, to) }),
  ];
}

const languageFeatureTheme = EditorView.baseTheme({
  ".cm-orvlet-picker": {
    display: "flex",
    flexDirection: "column",
    gap: "2px",
    padding: "4px",
    minWidth: "14rem",
    maxHeight: "16rem",
    overflowY: "auto",
    background: "var(--color-menu)",
    border: "1px solid var(--color-popover-border)",
    borderRadius: "8px",
    boxShadow: "0 6px 20px rgba(0, 0, 0, 0.16)",
    fontFamily: "var(--font-sans)",
    fontSize: "var(--text-ui-sm, 12px)",
  },
  ".cm-orvlet-picker-item": {
    textAlign: "left",
    padding: "4px 8px",
    border: "none",
    background: "transparent",
    color: "var(--color-foreground)",
    font: "inherit",
    borderRadius: "6px",
    cursor: "pointer",
  },
  ".cm-orvlet-picker-item:hover": {
    background: "var(--color-menu-hover)",
  },
  ".cm-orvlet-picker-item:focus-visible": {
    background: "var(--color-menu-hover)",
    outline: "2px solid var(--color-ring)",
    outlineOffset: "1px",
  },
  ".cm-orvlet-references": {
    maxHeight: "12rem",
    display: "flex",
    flexDirection: "column",
    fontFamily: "var(--font-sans)",
    fontSize: "var(--text-ui-sm, 12px)",
  },
  ".cm-orvlet-references-header": {
    display: "flex",
    justifyContent: "space-between",
    alignItems: "center",
    padding: "4px 8px",
    borderBottom: "1px solid var(--color-border)",
    color: "var(--color-foreground-subtle)",
  },
  ".cm-orvlet-references-header button": {
    border: "none",
    borderRadius: "6px",
    padding: "2px 6px",
    background: "transparent",
    color: "var(--color-foreground-subtle)",
    cursor: "pointer",
    font: "inherit",
  },
  ".cm-orvlet-references-header button:hover": {
    background: "var(--color-hover)",
    color: "var(--color-foreground)",
  },
  ".cm-orvlet-references-header button:focus-visible": {
    outline: "2px solid var(--color-ring)",
    outlineOffset: "1px",
  },
  ".cm-orvlet-references-list": { margin: 0, padding: "2px 4px", listStyle: "none", overflowY: "auto" },
  ".cm-orvlet-reference": {
    display: "flex",
    gap: "12px",
    width: "100%",
    textAlign: "left",
    border: "none",
    borderRadius: "6px",
    background: "transparent",
    color: "var(--color-foreground)",
    font: "inherit",
    padding: "3px 6px",
    cursor: "pointer",
  },
  ".cm-orvlet-reference:hover": {
    background: "var(--color-hover)",
  },
  ".cm-orvlet-reference:focus-visible": {
    background: "var(--color-selected)",
    outline: "2px solid var(--color-ring)",
    outlineOffset: "1px",
  },
  ".cm-orvlet-reference-where": {
    color: "var(--color-foreground-subtle)",
    fontFamily: "var(--font-mono)",
    flexShrink: 0,
  },
  ".cm-orvlet-reference-text": {
    fontFamily: "var(--font-mono)",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "pre",
  },
  ".cm-diagnosticAction.cm-lsp-action-disabled": { opacity: 0.5 },
});

/** Everything one editor needs for its file's server. */
export function languageFeatures(client: LSPClient, uri: string, languageId: string, deps: LanguageFeatureDeps): Extension {
  return [
    client.plugin(uri, languageId),
    languageFeatureDeps.of(deps),
    lintGutter(),
    referencesExtension,
    inlayHints,
    codeActionPicker,
    languageFeatureTheme,
    Prec.high(
      keymap.of([
        { key: "F12", run: goToDefinition, preventDefault: true },
        { key: "Shift-F12", run: findReferences, preventDefault: true },
        { key: "F2", run: renameSymbol, preventDefault: true },
        { key: "Mod-.", run: showCodeActions, preventDefault: true },
        { key: "F8", run: nextDiagnostic, preventDefault: true },
        { key: "Shift-F8", run: previousDiagnostic, preventDefault: true },
        { key: "Mod-Shift-m", run: openLintPanel, preventDefault: true },
        { key: "Escape", run: closeReferences },
        ...formatKeymap,
      ]),
    ),
  ];
}
