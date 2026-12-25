// Edit suggestions (specs/edit-suggestions.md, "Preview and keys"): an original CodeMirror extension.
// After a pause in the user's editing it asks for an edit of the lines around the cursor, shows the
// removed lines struck through and the added lines as ghost text, and Tab applies the whole edit as
// one undoable change. One request per editor at a time; a result is shown only for the document and
// cursor it was requested for.
import { EditorSelection, StateEffect, StateField, type EditorState, type Extension, type Text } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import {
  diffEditRegion,
  editRegionAround,
  EDIT_SUGGESTION_MAX_RECENT_EDIT_CHARS,
  EDIT_SUGGESTION_MAX_RECENT_EDITS,
  type EditRegionHunk,
  type EditSuggestionRecentEdit,
  type EditorSpeculationObservation,
} from "@orvlet/shared";

export interface EditSuggestion {
  /** The region [from, to) of the document the suggestion replaces. */
  from: number;
  to: number;
  original: string;
  replacement: string;
  hunks: EditRegionHunk[];
}

export interface EditSuggestionRequest {
  requestId: string;
  before: string;
  region: string;
  after: string;
  cursor: number;
  recentEdits: EditSuggestionRecentEdit[];
}

export type EditSuggestionResponse = { status: "ok"; region: string; latencyMs: number; speculation?: EditorSpeculationObservation } | { status: "none" } | { status: "error"; message: string };

export interface EditSuggestionSource {
  delayMs: number;
  request(request: EditSuggestionRequest): Promise<EditSuggestionResponse>;
  cancel(requestId: string): void;
  /** True while an insert-at-cursor completion is shown; an edit suggestion then waits or is dropped. */
  completionShown(state: EditorState): boolean;
  /** True while a completion request of the same editor is in flight; the edit request waits. */
  completionBusy?(): boolean;
  /** An edit request of this editor started (true) or ended (false); completions wait meanwhile. */
  onBusyChange?(busy: boolean): void;
  onError?(message: string): void;
  onResult?(result: Extract<EditSuggestionResponse, { status: "ok" }>): void;
}

export const setEditSuggestion = StateEffect.define<EditSuggestion | null>();

export const editSuggestionField = StateField.define<EditSuggestion | null>({
  create: () => null,
  update(value, transaction) {
    let next = value;
    if (transaction.docChanged) next = null;
    else if (value && transaction.selection) {
      const head = transaction.state.selection.main.head;
      if (head < value.from || head > value.to || !transaction.state.selection.main.empty) next = null;
    }
    for (const effect of transaction.effects) if (effect.is(setEditSuggestion)) next = effect.value;
    return next;
  },
});

class AddedLinesWidget extends WidgetType {
  constructor(readonly lines: readonly string[]) {
    super();
  }
  override eq(other: AddedLinesWidget): boolean {
    return other.lines.join("\n") === this.lines.join("\n");
  }
  override toDOM(): HTMLElement {
    const block = document.createElement("div");
    block.className = "cm-edit-suggestion-added";
    block.setAttribute("aria-hidden", "true");
    for (const line of this.lines) {
      const row = document.createElement("div");
      row.className = "cm-edit-suggestion-added-line";
      row.textContent = `+ ${line}`;
      block.appendChild(row);
    }
    return block;
  }
  override ignoreEvent(): boolean {
    return true;
  }
}

class ApplyLabelWidget extends WidgetType {
  override eq(): boolean {
    return true;
  }
  override toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = "cm-edit-suggestion-label";
    span.textContent = " ⇥ Apply edit";
    span.setAttribute("aria-hidden", "true");
    return span;
  }
  override ignoreEvent(): boolean {
    return true;
  }
}

const removedLine = Decoration.line({ class: "cm-edit-suggestion-removed" });

function decorationsFor(state: EditorState, suggestion: EditSuggestion | null): DecorationSet {
  if (!suggestion) return Decoration.none;
  const doc = state.doc;
  const firstLine = doc.lineAt(suggestion.from).number;
  const ranges = [];
  let labelAt: number | null = null;
  for (const hunk of suggestion.hunks) {
    const start = firstLine + hunk.oldLine;
    for (let offset = 0; offset < hunk.removed.length; offset += 1) {
      const number = start + offset;
      if (number > doc.lines) break;
      ranges.push(removedLine.range(doc.line(number).from));
    }
    if (labelAt === null) labelAt = doc.line(Math.min(Math.max(1, hunk.removed.length > 0 ? start : start - 1), doc.lines)).to;
    if (hunk.added.length === 0) continue;
    const widget = new AddedLinesWidget(hunk.added);
    if (hunk.removed.length > 0) {
      const last = doc.line(Math.min(start + hunk.removed.length - 1, doc.lines));
      ranges.push(Decoration.widget({ widget, side: 1, block: true }).range(last.to));
    } else if (start <= doc.lines && start > firstLine) {
      ranges.push(Decoration.widget({ widget, side: -1, block: true }).range(doc.line(start).from));
    } else {
      const anchor = doc.line(Math.min(Math.max(1, start - 1), doc.lines));
      ranges.push(Decoration.widget({ widget, side: 1, block: true }).range(anchor.to));
    }
  }
  if (labelAt !== null) ranges.push(Decoration.widget({ widget: new ApplyLabelWidget(), side: 2 }).range(labelAt));
  return Decoration.set(ranges, true);
}

const editSuggestionDecorations = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(_value, transaction) {
    return decorationsFor(transaction.state, transaction.state.field(editSuggestionField));
  },
  provide: (field) => EditorView.decorations.from(field),
});

export function currentEditSuggestion(state: EditorState): EditSuggestion | null {
  return state.field(editSuggestionField, false) ?? null;
}

/** Tab: replaces the region with the rewrite as one undoable change. */
export function acceptEditSuggestion(view: EditorView): boolean {
  const suggestion = currentEditSuggestion(view.state);
  if (!suggestion) return false;
  if (view.state.doc.sliceString(suggestion.from, suggestion.to) !== suggestion.original) {
    view.dispatch({ effects: setEditSuggestion.of(null) });
    return false;
  }
  // The cursor goes to the end of the last changed line of the rewrite.
  const lines = suggestion.replacement.split("\n");
  let shift = 0;
  let endLine = 0;
  for (const hunk of suggestion.hunks) {
    const newStart = hunk.oldLine + shift;
    endLine = hunk.added.length > 0 ? newStart + hunk.added.length - 1 : Math.max(0, newStart - 1);
    shift += hunk.added.length - hunk.removed.length;
  }
  endLine = Math.min(endLine, lines.length - 1);
  const offset = lines.slice(0, endLine + 1).join("\n").length;
  view.dispatch({
    changes: { from: suggestion.from, to: suggestion.to, insert: suggestion.replacement },
    selection: EditorSelection.cursor(suggestion.from + offset),
    effects: setEditSuggestion.of(null),
    userEvent: "input.complete",
    scrollIntoView: true,
  });
  return true;
}

export function dismissEditSuggestion(view: EditorView): boolean {
  if (!currentEditSuggestion(view.state)) return false;
  view.dispatch({ effects: setEditSuggestion.of(null) });
  return true;
}

/** Characters of text around the cursor handed to `editRegionAround` (it cuts further). */
const WINDOW_BEFORE = 12_000;
const WINDOW_AFTER = 8_000;

function isUserEdit(update: ViewUpdate): boolean {
  return (
    update.docChanged &&
    update.transactions.some(
      (transaction) =>
        transaction.isUserEvent("input.type") || transaction.isUserEvent("input.complete") || transaction.isUserEvent("delete"),
    ) &&
    update.state.selection.ranges.length === 1 &&
    update.state.selection.main.empty &&
    !update.view.composing
  );
}

function clip(text: string): string {
  return text.length > EDIT_SUGGESTION_MAX_RECENT_EDIT_CHARS ? text.slice(0, EDIT_SUGGESTION_MAX_RECENT_EDIT_CHARS) : text;
}

let editRequestCounter = 0;
/** How often an edit request waits for a completion request in flight before this pause gives up. */
const EDIT_WAIT_ATTEMPTS = 3;
/** The shortest time between two edit requests of one editor. */
export const EDIT_MIN_INTERVAL_MS = 1_500;

function requester(source: EditSuggestionSource) {
  return ViewPlugin.fromClass(
    class {
      private timer: ReturnType<typeof setTimeout> | null = null;
      private waits = 0;
      private lastSentAt = 0;
      private inFlight: { id: string; doc: Text; head: number; from: number; to: number; region: string } | null = null;
      /** Recent edits in this editor, newest last; `line` is the first changed line after the edit. */
      private readonly history: { line: number; before: string; after: string }[] = [];
      private readonly live: HTMLElement;

      constructor(readonly view: EditorView) {
        this.live = document.createElement("div");
        this.live.className = "cm-ghost-live";
        this.live.setAttribute("aria-live", "polite");
        view.dom.appendChild(this.live);
      }

      update(update: ViewUpdate) {
        if (isUserEdit(update)) {
          // Typing makes a running edit request stale: cancel it at once.
          this.abortInFlight();
          this.record(update);
          this.schedule();
          return;
        }
        if (update.docChanged || (update.selectionSet && !update.docChanged) || (update.focusChanged && !update.view.hasFocus)) {
          this.stop();
          this.abortInFlight();
        }
      }

      private abortInFlight() {
        if (!this.inFlight) return;
        source.cancel(this.inFlight.id);
        this.inFlight = null;
        source.onBusyChange?.(false);
      }

      /** Keeps the changed lines before and after each edit; typing on the same line updates one entry. */
      private record(update: ViewUpdate) {
        update.changes.iterChanges((fromA, toA, fromB, toB) => {
          const oldDoc = update.startState.doc;
          const newDoc = update.state.doc;
          const oldFrom = oldDoc.lineAt(fromA);
          const oldTo = oldDoc.lineAt(toA);
          const newFrom = newDoc.lineAt(fromB);
          const newTo = newDoc.lineAt(toB);
          const before = oldDoc.sliceString(oldFrom.from, oldTo.to);
          const after = newDoc.sliceString(newFrom.from, newTo.to);
          const last = this.history.at(-1);
          if (last && last.line === oldFrom.number && oldFrom.number === oldTo.number) {
            last.after = clip(after);
            last.line = newFrom.number;
          } else {
            this.history.push({ line: newFrom.number, before: clip(before), after: clip(after) });
            if (this.history.length > EDIT_SUGGESTION_MAX_RECENT_EDITS) this.history.shift();
          }
        });
      }

      private stop() {
        if (this.timer !== null) clearTimeout(this.timer);
        this.timer = null;
      }

      private schedule() {
        if (this.timer !== null) clearTimeout(this.timer);
        this.waits = 0;
        this.timer = setTimeout(() => this.fire(), source.delayMs);
      }

      private rearm(ms: number) {
        if (this.timer !== null) clearTimeout(this.timer);
        this.timer = setTimeout(() => this.fire(), Math.max(10, ms));
      }

      private fire() {
        this.timer = null;
        const { state } = this.view;
        if (source.completionShown(state) || currentEditSuggestion(state)) return;
        // Never alongside a completion request of this editor: wait, at most 3 times.
        if (source.completionBusy?.()) {
          if (this.waits < EDIT_WAIT_ATTEMPTS) {
            this.waits += 1;
            this.rearm(source.delayMs / 2);
          }
          return;
        }
        // At most one edit request per EDIT_MIN_INTERVAL_MS per editor.
        const sinceLast = Date.now() - this.lastSentAt;
        if (sinceLast < EDIT_MIN_INTERVAL_MS) {
          this.rearm(EDIT_MIN_INTERVAL_MS - sinceLast);
          return;
        }
        const head = state.selection.main.head;
        this.abortInFlight();
        this.lastSentAt = Date.now();
        const windowFrom = Math.max(0, head - WINDOW_BEFORE);
        const windowTo = Math.min(state.doc.length, head + WINDOW_AFTER);
        const window = state.doc.sliceString(windowFrom, windowTo);
        const around = editRegionAround(window, head - windowFrom);
        if (around.region.length === 0) return;
        const id = `edit-${Date.now().toString(36)}-${(editRequestCounter += 1)}`;
        const from = windowFrom + around.regionFrom;
        const to = windowFrom + around.regionTo;
        this.inFlight = { id, doc: state.doc, head, from, to, region: around.region };
        source.onBusyChange?.(true);
        const recentEdits = this.history.filter((edit) => edit.before !== edit.after).map(({ before, after }) => ({ before, after }));
        void source
          .request({ requestId: id, before: around.before, region: around.region, after: around.after, cursor: around.cursor, recentEdits })
          .then((response) => this.receive(id, response))
          .catch((error: unknown) => {
            if (this.inFlight?.id !== id) return;
            this.inFlight = null;
            source.onBusyChange?.(false);
            source.onError?.(error instanceof Error ? error.message : String(error));
          });
      }

      private receive(id: string, response: EditSuggestionResponse) {
        const request = this.inFlight;
        if (!request || request.id !== id) return;
        this.inFlight = null;
        source.onBusyChange?.(false);
        if (response.status === "error") {
          source.onError?.(response.message);
          return;
        }
        if (response.status !== "ok") return;
        const { state } = this.view;
        // Stale-result rule: exactly the document and cursor it was requested for.
        if (state.doc !== request.doc || state.selection.main.head !== request.head || !state.selection.main.empty) return;
        if (source.completionShown(state)) return;
        const hunks = diffEditRegion(request.region, response.region);
        if (hunks.length === 0) return;
        source.onResult?.(response);
        this.view.dispatch({
          effects: setEditSuggestion.of({ from: request.from, to: request.to, original: request.region, replacement: response.region, hunks }),
        });
        this.live.textContent = "Edit suggestion available, Tab to apply";
      }

      destroy() {
        if (this.timer !== null) clearTimeout(this.timer);
        this.abortInFlight();
        this.live.remove();
      }
    },
  );
}

const editSuggestionTheme = EditorView.baseTheme({
  ".cm-edit-suggestion-removed": {
    textDecoration: "line-through",
    backgroundColor: "color-mix(in srgb, var(--color-destructive, #d33) 12%, transparent)",
  },
  ".cm-edit-suggestion-added": {
    pointerEvents: "none",
    backgroundColor: "color-mix(in srgb, var(--color-success, #2a2) 10%, transparent)",
  },
  ".cm-edit-suggestion-added-line": { whiteSpace: "pre", paddingLeft: "6px", color: "var(--color-foreground-subtle, #777)" },
  // inline-block keeps the struck-through line's decoration off the label.
  ".cm-edit-suggestion-label": { display: "inline-block", color: "var(--color-foreground-subtlest, #999)", fontStyle: "italic", pointerEvents: "none" },
});

/** The edit suggestion pieces; the Tab and Escape keys are bound by the ghost-text extension. */
export function editSuggestions(source: EditSuggestionSource): Extension {
  return [editSuggestionField, editSuggestionDecorations, editSuggestionTheme, requester(source)];
}
