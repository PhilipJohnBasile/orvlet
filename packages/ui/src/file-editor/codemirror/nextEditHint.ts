// Next-edit locations in the editor (specs/next-edit-suggestions.md, "Interface in the file editor"):
// an original CodeMirror extension that shows "⇥ Next edit: file:line (i of n)" at the end of the
// anchor line (where the save happened, or where the last Tab went) while the cursor is on it. Tab
// opens the location, Escape clears the list; everywhere else Tab keeps its normal meaning. The
// locations and the anchor are owned by the renderer's next-edit store; this extension only shows
// them and moves the anchor with edits above it.
import { Prec, StateEffect, StateField, type EditorState, type Extension } from "@codemirror/state";
import { Decoration, EditorView, keymap, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from "@codemirror/view";

export interface NextEditHintSource {
  /** The hint text when this editor's cursor is on `line`, or null (not the anchor, or nothing pending). */
  label(line: number): string | null;
  /** The anchor line in this editor's file, or null when the anchor is elsewhere. */
  anchorLine(): number | null;
  /** Moves the anchor line after edits above it in this editor. */
  moveAnchor(line: number): void;
  /** Opens the pending location and advances to the next one. */
  go(): void;
  /** Clears the workspace's locations. */
  dismiss(): void;
  /** Called with a listener that runs when the locations change; returns an unsubscribe function. */
  subscribe(listener: () => void): () => void;
  /** A completion, edit suggestion or Tab hint is showing: they take Tab first. */
  blocked(state: EditorState): boolean;
}

/** How long the hint stays hidden after the user typed. */
export const NEXT_EDIT_HINT_IDLE_MS = 1_000;

const bumpNextEdit = StateEffect.define<null>();
const setNextEditHidden = StateEffect.define<boolean>();

interface HintState {
  revision: number;
  hidden: boolean;
}

export const nextEditHintField = StateField.define<HintState>({
  create: () => ({ revision: 0, hidden: false }),
  update(value, transaction) {
    let next = transaction.docChanged ? { ...value, hidden: true } : value;
    for (const effect of transaction.effects) {
      if (effect.is(bumpNextEdit)) next = { ...next, revision: next.revision + 1 };
      if (effect.is(setNextEditHidden)) next = { ...next, hidden: effect.value };
    }
    return next;
  },
});

class NextEditWidget extends WidgetType {
  constructor(readonly label: string) {
    super();
  }
  override eq(other: NextEditWidget): boolean {
    return other.label === this.label;
  }
  override toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = "cm-next-edit-hint";
    span.textContent = ` ⇥ ${this.label}`;
    span.setAttribute("aria-hidden", "true");
    return span;
  }
  override ignoreEvent(): boolean {
    return true;
  }
}

/** The label to show now, or null (not on the anchor line, hidden while typing, a selection, or blocked). */
export function visibleNextEditLabel(state: EditorState, source: Pick<NextEditHintSource, "blocked" | "label">): string | null {
  const value = state.field(nextEditHintField, false);
  if (!value || value.hidden) return null;
  if (!state.selection.main.empty || state.selection.ranges.length > 1) return null;
  if (source.blocked(state)) return null;
  return source.label(state.doc.lineAt(state.selection.main.head).number);
}

function decorations(source: NextEditHintSource) {
  return StateField.define<DecorationSet>({
    create: () => Decoration.none,
    update(_value, transaction) {
      const label = visibleNextEditLabel(transaction.state, source);
      if (!label) return Decoration.none;
      const line = transaction.state.doc.lineAt(transaction.state.selection.main.head);
      return Decoration.set([Decoration.widget({ widget: new NextEditWidget(label), side: 2 }).range(line.to)]);
    },
    provide: (field) => EditorView.decorations.from(field),
  });
}

function watcher(source: NextEditHintSource) {
  return ViewPlugin.fromClass(
    class {
      private timer: ReturnType<typeof setTimeout> | null = null;
      private readonly unsubscribe: () => void;
      private readonly live: HTMLElement;
      private announced: string | null = null;

      constructor(readonly view: EditorView) {
        this.live = document.createElement("div");
        this.live.className = "cm-ghost-live";
        this.live.setAttribute("aria-live", "polite");
        view.dom.appendChild(this.live);
        this.unsubscribe = source.subscribe(() => this.view.dispatch({ effects: bumpNextEdit.of(null) }));
        queueMicrotask(() => this.view.dispatch({ effects: bumpNextEdit.of(null) }));
      }

      update(update: ViewUpdate) {
        const label = visibleNextEditLabel(update.state, source);
        if (label && label !== this.announced) this.live.textContent = `${label}. Tab to go there.`;
        this.announced = label;
        if (!update.docChanged) return;
        // The anchor moves with lines inserted or deleted above it.
        const anchor = source.anchorLine();
        if (anchor !== null && anchor <= update.startState.doc.lines) {
          const moved = update.state.doc.lineAt(update.changes.mapPos(update.startState.doc.line(anchor).from, 1)).number;
          if (moved !== anchor) queueMicrotask(() => source.moveAnchor(moved));
        }
        if (this.timer !== null) clearTimeout(this.timer);
        this.timer = setTimeout(() => {
          this.timer = null;
          this.view.dispatch({ effects: setNextEditHidden.of(false) });
        }, NEXT_EDIT_HINT_IDLE_MS);
      }

      destroy() {
        if (this.timer !== null) clearTimeout(this.timer);
        this.unsubscribe();
        this.live.remove();
      }
    },
  );
}

const nextEditTheme = EditorView.baseTheme({
  ".cm-next-edit-hint": { color: "var(--color-foreground-subtlest, #999)", fontStyle: "italic", pointerEvents: "none" },
});

export function nextEditHint(source: NextEditHintSource): Extension {
  return [
    nextEditHintField,
    decorations(source),
    nextEditTheme,
    watcher(source),
    Prec.highest(
      keymap.of([
        {
          key: "Tab",
          run: (view) => {
            if (!visibleNextEditLabel(view.state, source)) return false;
            source.go();
            return true;
          },
        },
        {
          key: "Escape",
          run: (view) => {
            if (!visibleNextEditLabel(view.state, source)) return false;
            source.dismiss();
            return true;
          },
        },
      ]),
    ),
  ];
}
