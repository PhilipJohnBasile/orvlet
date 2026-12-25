// Inline projection of a revision-pinned edit-flow prediction (specs/editor-edit-flow.md).
import { StateEffect, StateField, type Extension } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import type { InlineNextAction, InlineNextActionSource } from "../inlineNextActionSource.js";

const refresh = StateEffect.define<null>();
const dismiss = StateEffect.define<string>();

export function inlineNextAction(source: InlineNextActionSource, blocked: (view: EditorView) => boolean = () => false): Extension {
  let disposed = false;
  const dismissed = StateField.define<string | null>({
    create: () => null,
    update(value, transaction) {
      for (const effect of transaction.effects) if (effect.is(dismiss)) return effect.value;
      return value;
    },
  });
  class Preview extends WidgetType {
    constructor(readonly action: InlineNextAction) { super(); }
    override eq(other: Preview) {
      return (
        this.action.id === other.action.id &&
        this.action.title === other.action.title &&
        this.action.detail === other.action.detail &&
        this.action.path === other.action.path &&
        this.action.kind === other.action.kind &&
        this.action.preview === other.action.preview &&
        this.action.edit?.original === other.action.edit?.original &&
        this.action.edit?.replacement === other.action.edit?.replacement
      );
    }
    override toDOM(view: EditorView) {
      const wrap = document.createElement("div");
      wrap.className = "cm-inline-next-action text-ui-sm";
      wrap.setAttribute("role", "group");
      wrap.setAttribute("aria-label", "Suggested next action");
      const label = document.createElement("span");
      label.textContent = ` Suggested next action: ${this.action.title}`;
      if (this.action.detail) label.title = this.action.detail;
      wrap.appendChild(label);
      if (this.action.kind) {
        const kind = document.createElement("span");
        kind.className = "cm-inline-next-action-kind text-ui-xs";
        kind.textContent = this.action.kind.charAt(0).toUpperCase() + this.action.kind.slice(1) + " preview";
        wrap.appendChild(kind);
      }
      if (this.action.preview) {
        const preview = document.createElement("pre");
        preview.className = "cm-inline-next-action-preview text-ui-xs";
        preview.setAttribute("aria-label", (this.action.kind ?? "Action") + " preview");
        preview.textContent = this.action.preview;
        wrap.appendChild(preview);
      }
      if (this.action.path) {
        const open = document.createElement("button");
        open.type = "button";
        open.textContent = `Open ${this.action.path}`;
        open.addEventListener("click", () => { void source.open(this.action, () => disposed ? null : view.state.doc.toString()); });
        wrap.appendChild(open);
      }
      if (this.action.edit && source.review) {
        const review = document.createElement("button");
        review.type = "button";
        review.textContent = "Review edit";
        review.addEventListener("click", () => source.review?.(this.action, () => disposed ? null : view.state.doc.toString()));
        wrap.appendChild(review);
      }
      const close = document.createElement("button");
      close.type = "button";
      close.textContent = "Dismiss";
      close.addEventListener("click", () => view.dispatch({ effects: dismiss.of(this.action.id) }));
      wrap.appendChild(close);
      return wrap;
    }
    override ignoreEvent() { return true; }
  }
  return [dismissed, ViewPlugin.fromClass(class {
    decorations: DecorationSet = Decoration.none;
    private unsubscribe: () => void;
    constructor(readonly view: EditorView) {
      this.unsubscribe = source.subscribe(() => { if (!disposed) this.view.dispatch({ effects: refresh.of(null) }); });
      this.rebuild();
    }
    update(_update: ViewUpdate) { this.rebuild(); }
    rebuild() {
      const state = this.view.state;
      const action = source.current(state.doc.toString());
      this.decorations = !action || action.id === state.field(dismissed) || blocked(this.view) || !state.selection.main.empty || state.selection.ranges.length !== 1
        ? Decoration.none
        : Decoration.set([Decoration.widget({ widget: new Preview(action), side: 3 }).range(state.doc.lineAt(state.selection.main.head).to)]);
    }
    destroy() { disposed = true; this.unsubscribe(); }
  }, { decorations: (plugin) => plugin.decorations }), EditorView.baseTheme({
    // A block inside the cursor line: an inline box after the text could only grow to the right and was
    // clipped in narrow panes (lines do not wrap), hiding Review edit and Dismiss.
    ".cm-inline-next-action": { display: "block", boxSizing: "border-box", margin: "2px 0 4px", maxWidth: "min(60ch, 100%)", color: "var(--color-foreground-subtle)", backgroundColor: "var(--color-surface)", whiteSpace: "normal", padding: "2px 6px", borderRadius: "4px" },
    ".cm-inline-next-action button": { color: "var(--color-foreground)", marginLeft: "8px", textDecoration: "underline", cursor: "pointer" },
    ".cm-inline-next-action-kind": { marginLeft: "8px", color: "var(--color-foreground-subtlest)" },
    ".cm-inline-next-action-preview": { margin: "4px 0 0", maxHeight: "9rem", overflow: "auto", whiteSpace: "pre-wrap", overflowWrap: "anywhere", color: "var(--color-foreground)", fontFamily: "var(--font-mono)", backgroundColor: "var(--color-background-alt)", padding: "4px", borderRadius: "4px" },
  })];
}
