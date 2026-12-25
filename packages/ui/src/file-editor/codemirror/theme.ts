// The file editor's look (specs/file-editor.md, "Syntax highlighting" → Palette): an original, calm
// palette built only from Orvlet's `--color-*` tokens, so color themes, contrast and light/dark
// apply without a separate editor theme. Quiet gutter, faint current line, no minimap.
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { EditorView } from "@codemirror/view";
import { tags as t } from "@lezer/highlight";
import type { Extension } from "@codemirror/state";

import { EDITOR_SYNTAX_PALETTE, mix } from "./syntaxPalette.js";

/** One highlight style for Lezer languages and for Tree-sitter captures (mapped onto the same tags). */
export const orvletHighlightStyle = HighlightStyle.define([
  { tag: [t.keyword, t.modifier, t.controlKeyword, t.operatorKeyword, t.definitionKeyword, t.moduleKeyword, t.self], color: "var(--ed-keyword)" },
  { tag: [t.string, t.special(t.string), t.character, t.attributeValue, t.docString], color: "var(--ed-string)" },
  { tag: [t.regexp, t.escape], color: "var(--ed-string-special)" },
  { tag: [t.number, t.float, t.integer, t.bool, t.null, t.atom, t.unit], color: "var(--ed-value)" },
  { tag: [t.constant(t.name), t.standard(t.name), t.labelName, t.special(t.variableName)], color: "var(--ed-constant)" },
  { tag: [t.typeName, t.className, t.namespace, t.standard(t.typeName), t.definition(t.typeName)], color: "var(--ed-type)" },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.macroName, t.standard(t.function(t.variableName))], color: "var(--ed-function)" },
  { tag: [t.propertyName, t.attributeName], color: "var(--ed-property)" },
  { tag: t.local(t.variableName), color: "var(--ed-parameter)" },
  { tag: t.tagName, color: "var(--ed-tag)" },
  { tag: [t.comment, t.lineComment, t.blockComment, t.docComment], color: "var(--ed-comment)", fontStyle: "italic" },
  { tag: [t.operator, t.punctuation, t.separator, t.bracket, t.angleBracket, t.special(t.punctuation)], color: "var(--ed-punctuation)" },
  { tag: [t.processingInstruction, t.meta, t.annotation], color: "var(--ed-meta)" },
  { tag: t.heading, fontWeight: "600" },
  { tag: t.strong, fontWeight: "600" },
  { tag: t.emphasis, fontStyle: "italic" },
  { tag: t.link, textDecoration: "underline" },
  { tag: t.inserted, color: "var(--code-diff-added, var(--color-success))" },
  { tag: t.deleted, color: "var(--code-diff-removed, var(--color-destructive))" },
  { tag: t.invalid, color: "var(--code-diff-removed, var(--color-destructive))", textDecoration: "underline wavy" },
]);

export function orvletEditorTheme(options: { dark: boolean; fontSizePx: number }): Extension {
  const { dark, fontSizePx } = options;
  return [
    EditorView.theme(
      {
        "&": {
          ...EDITOR_SYNTAX_PALETTE,
          height: "100%",
          backgroundColor: "var(--code-bg, var(--color-background))",
          color: "var(--code-fg, var(--color-foreground))",
          fontSize: `${fontSizePx}px`,
        },
        "&.cm-focused": { outline: "none" },
        ".cm-scroller": { fontFamily: "var(--font-mono)", lineHeight: "1.5" },
        ".cm-content": { padding: "8px 0", caretColor: "var(--code-fg, var(--color-foreground))" },
        ".cm-line": { padding: "0 10px 0 4px" },
        ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--code-fg, var(--color-foreground))", borderLeftWidth: "1.5px" },
        ".cm-activeLine": { backgroundColor: "var(--ed-current-line)" },
        ".cm-selectionBackground": { backgroundColor: "var(--ed-selection)" },
        "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground": {
          backgroundColor: "var(--ed-selection-focused)",
        },
        ".cm-selectionMatch": { backgroundColor: mix("var(--code-fg, var(--color-foreground))", 9, "transparent") },
        ".cm-searchMatch": { backgroundColor: "var(--code-find-highlight, var(--color-find-highlight))", borderRadius: "2px" },
        ".cm-searchMatch.cm-searchMatch-selected": { backgroundColor: "var(--code-find-highlight-active, var(--color-find-highlight-active))" },
        "&.cm-focused .cm-matchingBracket": {
          backgroundColor: "transparent",
          outline: `1px solid ${mix("var(--code-fg, var(--color-foreground))", 35, "transparent")}`,
          borderRadius: "2px",
        },
        "&.cm-focused .cm-nonmatchingBracket": { backgroundColor: "transparent", color: "var(--code-diff-removed, var(--color-destructive))" },
        ".cm-gutters": {
          backgroundColor: "var(--code-gutter-bg, var(--code-bg, var(--color-background)))",
          color: "var(--code-fg-subtlest, var(--color-foreground-subtlest))",
          border: "none",
        },
        ".cm-lineNumbers .cm-gutterElement": { padding: "0 4px 0 6px", minWidth: "2ch" },
        ".cm-activeLineGutter": { backgroundColor: "transparent", color: "var(--code-fg-subtle, var(--color-foreground-subtle))" },
        ".cm-foldGutter .cm-gutterElement": { padding: "0 2px", cursor: "pointer" },
        ".cm-fold-marker": { display: "inline-flex", width: "12px", justifyContent: "center", opacity: "0", transition: "opacity 120ms ease-out" },
        ".cm-fold-marker[data-open='false']": { opacity: "1" },
        ".cm-gutters:hover .cm-fold-marker": { opacity: "1" },
        ".cm-foldPlaceholder": {
          backgroundColor: mix("var(--code-fg, var(--color-foreground))", 8, "transparent"),
          border: "none",
          color: "var(--code-fg-subtle, var(--color-foreground-subtle))",
          borderRadius: "3px",
          padding: "0 4px",
          margin: "0 2px",
        },
        ".cm-tooltip": {
          backgroundColor: "var(--code-popover-bg, var(--color-popover))",
          color: "var(--code-fg, var(--color-foreground))",
          border: "1px solid var(--code-popover-border, var(--color-popover-border))",
          borderRadius: "6px",
        },
        ".cm-panels": { backgroundColor: "var(--code-bg, var(--color-background))", color: "var(--code-fg, var(--color-foreground))" },
        ".cm-panels.cm-panels-top": { borderBottom: "1px solid var(--code-border, var(--color-border))" },
        ".cm-panels.cm-panels-bottom": { borderTop: "1px solid var(--code-border, var(--color-border))" },
        ".cm-panel.cm-gotoLine": { padding: "4px 8px", fontFamily: "var(--font-sans)" },
        ".cm-panel.cm-gotoLine input": {
          backgroundColor: "var(--code-input-bg, var(--color-input))",
          color: "var(--code-fg, var(--color-foreground))",
          border: "1px solid var(--code-input-border, var(--color-input-border))",
          borderRadius: "6px",
          padding: "1px 6px",
        },
        ".cm-panel.cm-gotoLine button": {
          backgroundColor: "transparent",
          color: "var(--code-fg, var(--color-foreground))",
          border: "1px solid var(--code-border, var(--color-border))",
          borderRadius: "6px",
          padding: "1px 8px",
        },
        ".cm-panel.cm-gotoLine button:focus-visible, .cm-panel.cm-panel-lint button:focus-visible": {
          outline: "2px solid var(--color-ring)",
          outlineOffset: "1px",
        },
        ".cm-highlightSpace": {
          backgroundImage: `radial-gradient(circle at 50% 55%, ${mix("var(--color-foreground)", 26, "transparent")} 18%, transparent 22%)`,
        },
        ".cm-highlightTab": {
          backgroundImage: `linear-gradient(to right, ${mix("var(--color-foreground)", 24, "transparent")} 0, ${mix("var(--color-foreground)", 24, "transparent")} 70%, transparent 70%)`,
          backgroundSize: "100% 1px",
          backgroundPosition: "left center",
          backgroundRepeat: "no-repeat",
        },
        ".cm-trailingSpace": {
          backgroundColor: mix("var(--color-warning)", 20, "transparent"),
          borderRadius: "2px",
        },
        ".cm-breakpoint-gutter .cm-gutterElement": { width: "14px", padding: "0 0 0 2px", cursor: "pointer", display: "flex", alignItems: "center" },
        ".cm-debug-marker": { display: "block", position: "relative", width: "10px", height: "10px", borderRadius: "50%", boxSizing: "border-box" },
        ".cm-debug-marker[data-breakpoint='bound']": { backgroundColor: "var(--code-diff-removed, var(--color-destructive))" },
        ".cm-debug-marker[data-breakpoint='pending']": { backgroundColor: mix("var(--code-diff-removed, var(--color-destructive))", 70, "transparent") },
        ".cm-debug-marker[data-breakpoint='unbound']": { border: "1.5px solid var(--code-diff-removed, var(--color-destructive))", backgroundColor: "transparent" },
        ".cm-debug-marker[data-execution='true']::after": {
          content: "''",
          position: "absolute",
          left: "1px",
          top: "0",
          borderTop: "5px solid transparent",
          borderBottom: "5px solid transparent",
          borderLeft: "8px solid var(--code-warning, var(--color-warning))",
        },
        ".cm-debug-execution-line": { backgroundColor: mix("var(--code-warning, var(--color-warning))", 18, "transparent") },
        ".cm-git-gutter .cm-gutterElement": { width: "3px", padding: "0", marginRight: "3px" },
        ".cm-git-marker": { display: "block", height: "100%", width: "3px", borderRadius: "1px" },
        ".cm-git-marker[data-kind='added']": { backgroundColor: "var(--ed-git-added)" },
        ".cm-git-marker[data-kind='modified']": { backgroundColor: "var(--ed-git-modified)" },
        ".cm-git-marker[data-kind='deleted']": {
          height: "0",
          borderTop: "3px solid var(--ed-git-deleted)",
          borderRight: "3px solid transparent",
          backgroundColor: "transparent",
        },
        ".cm-blame-gutter .cm-gutterElement": {
          color: "var(--code-fg-subtlest, var(--color-foreground-subtlest))",
          padding: "0 10px 0 8px",
          width: "22ch",
          overflow: "hidden",
          whiteSpace: "nowrap",
          textOverflow: "ellipsis",
        },
        ".cm-color-swatch": {
          display: "inline-block",
          width: "0.8em",
          height: "0.8em",
          margin: "0 3px 0 1px",
          verticalAlign: "-0.05em",
          borderRadius: "2px",
          boxShadow: `inset 0 0 0 1px ${mix("var(--code-fg, var(--color-foreground))", 30, "transparent")}`,
          cursor: "pointer",
          padding: "0",
          border: "none",
        },
        ".cm-vim-panel, .cm-vim-panel input": { fontFamily: "var(--font-mono)", fontSize: `${fontSizePx}px` },
        ".cm-vim-panel": { padding: "2px 8px" },
      },
      { dark },
    ),
    syntaxHighlighting(orvletHighlightStyle),
  ];
}
