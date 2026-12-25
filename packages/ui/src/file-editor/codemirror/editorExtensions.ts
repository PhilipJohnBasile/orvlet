// The file editor's CodeMirror configuration (specs/file-editor.md, "Code editor"). Everything that
// can change while a file is open lives in a compartment, so settings apply without reopening it.
import { Compartment, EditorState, Prec, type Extension } from "@codemirror/state";
import {
  crosshairCursor,
  drawSelection,
  dropCursor,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  highlightTrailingWhitespace,
  highlightWhitespace,
  keymap,
  lineNumbers,
  rectangularSelection,
} from "@codemirror/view";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { bracketMatching, foldGutter, foldKeymap, indentOnInput, indentUnit } from "@codemirror/language";
import { closeBrackets, closeBracketsKeymap } from "@codemirror/autocomplete";
import { highlightSelectionMatches, searchKeymap } from "@codemirror/search";
import { baseDocumentField } from "./baseDocument.js";
import { orvletEditorKeymap } from "./editorCommands.js";
import { orvletGoToLine } from "./gotoLinePanel.js";
import { orvletSearch } from "./searchPanel.js";
import { treeSitterFoldsChanged } from "./treeSitterHighlighting.js";
import type { TreeSitterLanguageId } from "./treeSitterLanguages.js";

export interface EditorCompartments {
  theme: Compartment;
  language: Compartment;
  wrap: Compartment;
  whitespace: Compartment;
  vim: Compartment;
  gitChanges: Compartment;
  blame: Compartment;
  colors: Compartment;
  indent: Compartment;
  lsp: Compartment;
  minimap: Compartment;
  ghost: Compartment;
  /** Next-edit locations across dependent files (specs/next-edit-suggestions.md). */
  nextEdit: Compartment;
  /** Where agents are working in the file (specs/ghost-caret-indicators.md). */
  agentCarets: Compartment;
  /** Co-editing with a sharing-session guest (specs/collab-coediting.md). */
  coedit: Compartment;
  debug: Compartment;
  /** Per-change review of agent edits (specs/editor-agent-hunk-review.md). */
  agentHunks: Compartment;
}

export function createEditorCompartments(): EditorCompartments {
  return {
    theme: new Compartment(),
    language: new Compartment(),
    wrap: new Compartment(),
    whitespace: new Compartment(),
    vim: new Compartment(),
    gitChanges: new Compartment(),
    blame: new Compartment(),
    colors: new Compartment(),
    indent: new Compartment(),
    lsp: new Compartment(),
    minimap: new Compartment(),
    ghost: new Compartment(),
    nextEdit: new Compartment(),
    agentCarets: new Compartment(),
    coedit: new Compartment(),
    debug: new Compartment(),
    agentHunks: new Compartment(),
  };
}

function foldMarker(open: boolean): HTMLElement {
  const marker = document.createElement("span");
  marker.className = "cm-fold-marker";
  marker.dataset.open = open ? "true" : "false";
  marker.textContent = open ? "⌄" : "›";
  marker.title = open ? "Fold" : "Unfold";
  return marker;
}

/**
 * Escape then Tab leaves the editor (specs/file-editor.md, "Interface"). CodeMirror's own
 * tab-focus timer is set by its built-in Escape handler, which does not run when a key binding
 * (the find panel, a completion list, Vim) consumes Escape first; this DOM handler runs before any
 * key binding and never consumes the key.
 */
export const escapeReleasesTab: Extension = Prec.highest(
  EditorView.domEventHandlers({
    keydown(event, view) {
      if (event.key === "Escape" && !event.metaKey && !event.ctrlKey && !event.altKey) view.setTabFocusMode(2_000);
      return false;
    },
  }),
);

/** The parts of the editor that do not change while a file is open. */
export function coreEditorExtensions(): Extension {
  return [
    escapeReleasesTab,
    baseDocumentField,
    history(),
    drawSelection(),
    dropCursor(),
    EditorState.allowMultipleSelections.of(true),
    rectangularSelection(),
    crosshairCursor(),
    highlightSpecialChars(),
    lineNumbers(),
    foldGutter({ markerDOM: foldMarker, foldingChanged: treeSitterFoldsChanged }),
    highlightActiveLine(),
    highlightActiveLineGutter(),
    bracketMatching(),
    closeBrackets(),
    indentOnInput(),
    highlightSelectionMatches(),
    orvletSearch(),
    orvletGoToLine(),
    EditorState.tabSize.of(4),
    EditorView.contentAttributes.of({ spellcheck: "false", autocorrect: "off", autocapitalize: "off", "data-testid": "file-editor-content" }),
    keymap.of([...orvletEditorKeymap, ...closeBracketsKeymap, ...defaultKeymap, ...searchKeymap, ...historyKeymap, ...foldKeymap]),
  ];
}

export function indentExtension(unit: string): Extension {
  return indentUnit.of(unit);
}

/** Whitespace dots and trailing-space highlight when Show whitespace is enabled. */
export function whitespaceExtension(show: boolean): Extension {
  return show ? [highlightWhitespace(), highlightTrailingWhitespace()] : [];
}

/** Auto-closing pairs and comment tokens for the languages highlighted by Tree-sitter. */
export function treeSitterLanguageData(languageId: TreeSitterLanguageId): Extension {
  const ecmascript = { brackets: ["(", "[", "{", "'", '"', "`"] };
  const plain = { brackets: ["(", "[", "{", "'", '"'] };
  const data: Record<TreeSitterLanguageId, Record<string, unknown>> = {
    javascript: { closeBrackets: ecmascript, commentTokens: { line: "//", block: { open: "/*", close: "*/" } } },
    typescript: { closeBrackets: ecmascript, commentTokens: { line: "//", block: { open: "/*", close: "*/" } } },
    tsx: { closeBrackets: ecmascript, commentTokens: { line: "//", block: { open: "/*", close: "*/" } } },
    html: { closeBrackets: plain, commentTokens: { block: { open: "<!--", close: "-->" } } },
    css: { closeBrackets: plain, commentTokens: { block: { open: "/*", close: "*/" } } },
    json: { closeBrackets: { brackets: ["[", "{", '"'] } },
    python: { closeBrackets: plain, commentTokens: { line: "#" } },
  };
  return EditorState.languageData.of(() => [data[languageId]]);
}
