// Inlay hints from the language server (row 2689, specs/file-editor.md "Inlay hints"): shown inline in the visible
// range; double-clicking a hint that carries textEdits inserts that text into the code.
import { LSPPlugin } from "@codemirror/lsp-client";
import { RangeSetBuilder, type Extension } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from "@codemirror/view";

export interface LspTextEdit {
  range: { start: { line: number; character: number }; end: { line: number; character: number } };
  newText: string;
}
export interface LspInlayHint {
  position: { line: number; character: number };
  label: string | { value: string }[];
  paddingLeft?: boolean;
  paddingRight?: boolean;
  textEdits?: LspTextEdit[];
}

export function inlayHintLabel(hint: LspInlayHint): string {
  return typeof hint.label === "string" ? hint.label : hint.label.map((part) => part.value).join("");
}

/** Parses the server's reply, dropping malformed entries. */
export function parseInlayHints(result: unknown): LspInlayHint[] {
  if (!Array.isArray(result)) return [];
  return result.filter((item): item is LspInlayHint => {
    if (typeof item !== "object" || item === null) return false;
    const hint = item as Partial<LspInlayHint>;
    const label = hint.label;
    return typeof hint.position?.line === "number" && typeof hint.position.character === "number" && (typeof label === "string" || Array.isArray(label));
  }).slice(0, 500);
}

/** Applies a hint's text edits to the editor; false when the hint has none. Offsets are mapped by `toOffset`. */
export function applyInlayHintEdits(view: EditorView, hint: LspInlayHint, toOffset: (position: LspTextEdit["range"]["start"]) => number): boolean {
  if (!hint.textEdits || hint.textEdits.length === 0) return false;
  const changes = hint.textEdits.map((edit) => ({ from: toOffset(edit.range.start), to: toOffset(edit.range.end), insert: edit.newText }));
  view.dispatch({ changes, userEvent: "input.inlayhint" });
  return true;
}

class InlayHintWidget extends WidgetType {
  constructor(readonly hint: LspInlayHint, readonly onApply: (hint: LspInlayHint) => void) {
    super();
  }
  override eq(other: InlayHintWidget): boolean {
    return inlayHintLabel(other.hint) === inlayHintLabel(this.hint) && other.hint.position.line === this.hint.position.line && other.hint.position.character === this.hint.position.character;
  }
  override toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = "cm-orvlet-inlay-hint";
    span.textContent = inlayHintLabel(this.hint);
    if (this.hint.paddingLeft) span.style.marginLeft = "0.25em";
    if (this.hint.paddingRight) span.style.marginRight = "0.25em";
    if (this.hint.textEdits?.length) {
      span.title = "Double-click to insert";
      span.style.cursor = "pointer";
      span.addEventListener("dblclick", (event) => {
        event.preventDefault();
        this.onApply(this.hint);
      });
    }
    return span;
  }
  override ignoreEvent(event: Event): boolean {
    return event.type !== "dblclick";
  }
}

const inlayHintTheme = EditorView.baseTheme({
  ".cm-orvlet-inlay-hint": { opacity: 0.6, fontSize: "0.9em", padding: "0 2px", borderRadius: "3px", background: "color-mix(in srgb, currentColor 8%, transparent)" },
});

const DEBOUNCE_MS = 250;

const inlayHintPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet = Decoration.none;
    private timer: ReturnType<typeof setTimeout> | undefined;
    private generation = 0;
    constructor(private readonly view: EditorView) {
      this.schedule();
    }
    update(update: ViewUpdate): void {
      if (update.docChanged || update.viewportChanged) {
        this.decorations = this.decorations.map(update.changes);
        this.schedule();
      }
    }
    destroy(): void {
      clearTimeout(this.timer);
      this.generation += 1;
    }
    private schedule(): void {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => void this.refresh(), DEBOUNCE_MS);
    }
    private async refresh(): Promise<void> {
      const view = this.view;
      const plugin = LSPPlugin.get(view);
      if (!plugin || !view.dom.isConnected || !plugin.client.serverCapabilities?.inlayHintProvider) return;
      const ticket = ++this.generation;
      const doc = view.state.doc;
      const { from, to } = view.viewport;
      plugin.client.sync();
      let hints: LspInlayHint[];
      try {
        hints = parseInlayHints(await plugin.client.request("textDocument/inlayHint", {
          textDocument: { uri: plugin.uri },
          range: { start: plugin.toPosition(from), end: plugin.toPosition(to) },
        }));
      } catch {
        return;
      }
      if (ticket !== this.generation || view.state.doc !== doc) return;
      const onApply = (hint: LspInlayHint) => applyInlayHintEdits(view, hint, (position) => plugin.fromPosition(position));
      const entries = hints
        .map((hint) => ({ hint, at: Math.min(plugin.fromPosition(hint.position), doc.length) }))
        .sort((a, b) => a.at - b.at);
      const builder = new RangeSetBuilder<Decoration>();
      for (const { hint, at } of entries) builder.add(at, at, Decoration.widget({ widget: new InlayHintWidget(hint, onApply), side: 1 }));
      this.decorations = builder.finish();
      view.dispatch({});
    }
  },
  { decorations: (value) => value.decorations },
);

export const inlayHints: Extension = [inlayHintPlugin, inlayHintTheme];
