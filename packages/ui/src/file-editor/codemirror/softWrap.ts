// Soft wrap with wrap-to-indentation and a hanging indent (specs/file-editor.md, "Editing"): each
// visible line gets a line decoration whose negative text-indent keeps its first row in place while
// continuation rows start under the first non-blank character (plus the hanging indent).
import { RangeSetBuilder, type Extension } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, type DecorationSet, type ViewUpdate } from "@codemirror/view";

export const HANGING_INDENT_OPTIONS = [0, 2, 4, 8] as const;
export type HangingIndent = (typeof HANGING_INDENT_OPTIONS)[number];

/** Horizontal padding of `.cm-line` in the theme, kept for the first row. */
const LINE_PADDING_LEFT_PX = 6;

/** Width in columns of a line's leading whitespace, with tabs expanded to `tabSize`. */
export function leadingIndentColumns(line: string, tabSize: number): number {
  let columns = 0;
  for (const character of line) {
    if (character === " ") columns += 1;
    else if (character === "\t") columns += tabSize - (columns % tabSize);
    else break;
  }
  return columns;
}

/** The continuation indent (in columns) of a line: its own indentation when wrapping to it, plus the hanging indent. */
export function continuationColumns(line: string, tabSize: number, wrapToIndent: boolean, hangingIndent: number): number {
  return (wrapToIndent ? leadingIndentColumns(line, tabSize) : 0) + hangingIndent;
}

const decorationCache = new Map<number, Decoration>();
function indentDecoration(columns: number): Decoration {
  let decoration = decorationCache.get(columns);
  if (!decoration) {
    decoration = Decoration.line({
      attributes: {
        style: `text-indent: -${columns}ch; padding-left: calc(${columns}ch + ${LINE_PADDING_LEFT_PX}px)`,
      },
    });
    decorationCache.set(columns, decoration);
  }
  return decoration;
}

function build(view: EditorView, wrapToIndent: boolean, hangingIndent: number): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  const tabSize = view.state.tabSize;
  for (const { from, to } of view.visibleRanges) {
    for (let position = from; position <= to; ) {
      const line = view.state.doc.lineAt(position);
      const columns = continuationColumns(line.text, tabSize, wrapToIndent, hangingIndent);
      if (columns > 0 && columns < 200) builder.add(line.from, line.from, indentDecoration(columns));
      position = line.to + 1;
    }
  }
  return builder.finish();
}

/** Soft wrap; with `wrapToIndent` or a hanging indent, continuation rows are indented. */
export function softWrap(options: { wrapToIndent: boolean; hangingIndent: number }): Extension {
  const { wrapToIndent, hangingIndent } = options;
  if (!wrapToIndent && hangingIndent === 0) return EditorView.lineWrapping;
  return [
    EditorView.lineWrapping,
    ViewPlugin.fromClass(
      class {
        decorations: DecorationSet;
        constructor(view: EditorView) {
          this.decorations = build(view, wrapToIndent, hangingIndent);
        }
        update(update: ViewUpdate) {
          if (update.docChanged || update.viewportChanged) this.decorations = build(update.view, wrapToIndent, hangingIndent);
        }
      },
      { decorations: (plugin) => plugin.decorations },
    ),
  ];
}
