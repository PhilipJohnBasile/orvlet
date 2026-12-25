// AI completions as ghost text (specs/inline-tab-completion.md, "Display and keys"): an original
// CodeMirror extension. One request per editor at a time, sent after a pause in typing; a result
// is shown only for the document and cursor it was requested for (or when the user has typed a
// prefix of it meanwhile). Tab accepts, ⌘→ accepts the next word, Escape or another edit dismisses.
import { EditorSelection, Prec, StateEffect, StateField, type EditorState, type Extension, type Text } from "@codemirror/state";
import { Decoration, EditorView, keymap, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { getIndentUnit, indentString } from "@codemirror/language";
import { detectTabToJump, EDITOR_COMPLETION_MAX_PREFIX_CHARS, EDITOR_COMPLETION_MAX_SUFFIX_CHARS } from "@orvlet/shared";
import { acceptEditSuggestion, dismissEditSuggestion, editSuggestions, type EditSuggestionSource } from "./editSuggestions.js";

export interface GhostSuggestion {
  pending?: boolean;
  pos: number;
  text: string;
}

/** A Tab action offered after an accepted suggestion (import or jump). */
export interface GhostHint {
  pos: number;
  label: string;
  apply(view: EditorView): void;
}

export interface GhostRequest {
  requestId: string;
  prefix: string;
  suffix: string;
  indentUnit: string;
}

export type GhostResponse = { status: "ok"; text: string; latencyMs: number } | { status: "none" } | { status: "error"; message: string };

export interface GhostTextSource {
  delayMs: number;
  streaming?: boolean;
  request(request: GhostRequest, preview: (text: string) => void): Promise<GhostResponse>;
  cancel(requestId: string): void;
  /** After a suggestion was accepted: [from, to) is the inserted text. */
  onAccepted?(view: EditorView, from: number, to: number): void;
  onLatency?(latencyMs: number): void;
  onError?(message: string): void;
}

export const setGhostSuggestion = StateEffect.define<GhostSuggestion | null>();
export const setGhostHint = StateEffect.define<GhostHint | null>();

interface GhostState {
  suggestion: GhostSuggestion | null;
  hint: GhostHint | null;
}

class InlineGhostWidget extends WidgetType {
  constructor(readonly text: string, readonly hint = false) {
    super();
  }
  override eq(other: InlineGhostWidget): boolean {
    return other.text === this.text && other.hint === this.hint;
  }
  override toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = this.hint ? "cm-ghost-hint" : "cm-ghost-text";
    span.textContent = this.text;
    span.setAttribute("aria-hidden", "true");
    return span;
  }
  override ignoreEvent(): boolean {
    return true;
  }
}

class BlockGhostWidget extends WidgetType {
  constructor(readonly lines: readonly string[]) {
    super();
  }
  override eq(other: BlockGhostWidget): boolean {
    return other.lines.join("\n") === this.lines.join("\n");
  }
  override toDOM(): HTMLElement {
    const block = document.createElement("div");
    block.className = "cm-ghost-block";
    block.setAttribute("aria-hidden", "true");
    for (const line of this.lines) {
      const row = document.createElement("div");
      row.className = "cm-ghost-text cm-ghost-line";
      row.textContent = line.length > 0 ? line : "​";
      block.appendChild(row);
    }
    return block;
  }
  override ignoreEvent(): boolean {
    return true;
  }
}

function decorationsFor(state: EditorState, value: GhostState): DecorationSet {
  const ranges = [];
  if (value.suggestion) {
    const [first, ...rest] = value.suggestion.text.split("\n");
    const pos = value.suggestion.pos;
    if (first) ranges.push(Decoration.widget({ widget: new InlineGhostWidget(first), side: 1 }).range(pos));
    if (rest.length > 0) {
      const lineEnd = state.doc.lineAt(pos).to;
      ranges.push(Decoration.widget({ widget: new BlockGhostWidget(rest), side: 1, block: true }).range(lineEnd));
    }
  } else if (value.hint) {
    ranges.push(Decoration.widget({ widget: new InlineGhostWidget(` ⇥ ${value.hint.label}`, true), side: 1 }).range(value.hint.pos));
  }
  return Decoration.set(ranges, true);
}

/** Keeps a suggestion while the user types what it continues with; anything else drops it. */
function advance(suggestion: GhostSuggestion, state: EditorState, update: { changes: import("@codemirror/state").ChangeSet }): GhostSuggestion | null {
  let typed: string | null = null;
  let valid = true;
  update.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    if (typed !== null || fromA !== suggestion.pos || toA !== fromA) valid = false;
    else typed = inserted.toString();
  });
  if (!valid || typed === null) return null;
  const text: string = typed;
  if (!suggestion.text.startsWith(text) || text.length === 0) return null;
  const rest = suggestion.text.slice(text.length);
  if (rest.length === 0 || state.selection.main.head !== suggestion.pos + text.length) return null;
  return suggestion.pending
    ? { pos: suggestion.pos + text.length, text: rest, pending: true }
    : { pos: suggestion.pos + text.length, text: rest };
}

/** Projects a response or streaming preview onto the current cursor when unchanged or typed through. */
function projectSuggestion(
  request: { doc: Text; head: number },
  state: EditorState,
  text: string,
): GhostSuggestion | null {
  if (!text || !state.selection.main.empty || state.selection.ranges.length > 1) return null;
  const head = state.selection.main.head;
  if (state.doc === request.doc && head === request.head) return { pos: head, text };
  if (head > request.head && state.doc.length - request.doc.length === head - request.head) {
    // The user typed meanwhile: keep the rest when the typing is a prefix of the suggestion.
    const typed = state.doc.sliceString(request.head, head);
    const same =
      state.doc.sliceString(0, request.head) === request.doc.sliceString(0, request.head) &&
      state.doc.sliceString(head) === request.doc.sliceString(request.head);
    if (same && text.startsWith(typed) && text.length > typed.length) {
      return { pos: head, text: text.slice(typed.length) };
    }
  }
  return null;
}

export const ghostTextField = StateField.define<GhostState>({
  create: () => ({ suggestion: null, hint: null }),
  update(value, transaction) {
    let next = value;
    if (transaction.docChanged) {
      next = {
        suggestion: value.suggestion ? advance(value.suggestion, transaction.state, transaction) : null,
        hint: null,
      };
    } else if (transaction.selection) {
      const head = transaction.state.selection.main.head;
      next = {
        suggestion: value.suggestion && head === value.suggestion.pos ? value.suggestion : null,
        hint: value.hint && head === value.hint.pos ? value.hint : null,
      };
    }
    for (const effect of transaction.effects) {
      if (effect.is(setGhostSuggestion)) next = { suggestion: effect.value, hint: null };
      if (effect.is(setGhostHint)) next = { suggestion: next.suggestion, hint: effect.value };
    }
    return next;
  },
});

// Decorations need the state for the block position, so they are computed in a separate field.
const ghostDecorations = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(_value, transaction) {
    return decorationsFor(transaction.state, transaction.state.field(ghostTextField));
  },
  provide: (field) => EditorView.decorations.from(field),
});

export function currentGhost(state: EditorState): GhostState {
  return state.field(ghostTextField, false) ?? { suggestion: null, hint: null };
}

/** Accepts the whole suggestion (Tab) or up to the end of its next word (⌘→). */
export function acceptGhost(view: EditorView, partial = false, onAccepted?: GhostTextSource["onAccepted"]): boolean {
  const { suggestion } = currentGhost(view.state);
  if (!suggestion) return false;
  let text = suggestion.text;
  if (partial) {
    const word = /^\s*[\w$]+|^\s*[^\w\s]+|^\s+/u.exec(text);
    text = word ? word[0] : text;
  }
  const from = suggestion.pos;
  const to = from + text.length;
  view.dispatch({
    changes: { from, insert: text },
    selection: EditorSelection.cursor(to),
    effects: partial && text.length < suggestion.text.length ? setGhostSuggestion.of({ pos: to, text: suggestion.text.slice(text.length) }) : setGhostSuggestion.of(null),
    userEvent: "input.complete",
    scrollIntoView: true,
  });
  if (!partial || text.length === suggestion.text.length) onAccepted?.(view, from, to);
  return true;
}

export function dismissGhost(view: EditorView): boolean {
  const { suggestion, hint } = currentGhost(view.state);
  if (!suggestion && !hint) return false;
  view.dispatch({ effects: [setGhostSuggestion.of(null), setGhostHint.of(null)] });
  return true;
}

/** Tab directly before a closing delimiter that follows other text on the line moves past it. */
export function jumpOverDelimiter(view: EditorView): boolean {
  const { main } = view.state.selection;
  if (!main.empty || view.state.selection.ranges.length > 1) return false;
  const line = view.state.doc.lineAt(main.head);
  const before = line.text.slice(0, main.head - line.from);
  if (before.trim().length === 0) return false;
  const jump = detectTabToJump(line.text.slice(main.head - line.from));
  if (!jump.canJump) return false;
  view.dispatch({ selection: EditorSelection.cursor(main.head + jump.jumpDistance), userEvent: "select" });
  return true;
}

/** Text before and after the cursor, cut at line boundaries to the protocol limits. */
export function completionContext(doc: Text, pos: number): { prefix: string; suffix: string } {
  const startLimit = Math.max(0, pos - EDITOR_COMPLETION_MAX_PREFIX_CHARS);
  const anchor = Math.ceil(startLimit / 2048) * 2048;
  const line = doc.lineAt(anchor);
  const start = line.from === anchor || line.to >= pos ? anchor : line.to + 1;
  const endLimit = Math.min(doc.length, pos + EDITOR_COMPLETION_MAX_SUFFIX_CHARS);
  const end = endLimit === doc.length ? endLimit : Math.max(pos, doc.lineAt(endLimit).from - 1);
  return { prefix: doc.sliceString(start, pos), suffix: doc.sliceString(pos, Math.max(pos, end)) };
}

function isTyping(update: ViewUpdate): boolean {
  return (
    update.docChanged &&
    update.transactions.some((transaction) => transaction.isUserEvent("input.type")) &&
    update.state.selection.ranges.length === 1 &&
    update.state.selection.main.empty &&
    !update.view.composing
  );
}

/** Shared with the edit suggestions of the same editor: is a completion request in flight? */
interface RequesterStatus {
  completionInFlight: boolean;
  /** An edit suggestion request of the same editor is in flight: completions wait. */
  editInFlight?: boolean;
}

function requester(source: GhostTextSource, status: RequesterStatus = { completionInFlight: false }) {
  return ViewPlugin.fromClass(
    class {
      private timer: ReturnType<typeof setTimeout> | null = null;
      private inFlight: { id: string; doc: Text; head: number } | null = null;
      private readonly live: HTMLElement;

      constructor(readonly view: EditorView) {
        // Screen readers hear once that a suggestion is there; the ghost text itself is aria-hidden.
        this.live = document.createElement("div");
        this.live.className = "cm-ghost-live";
        this.live.setAttribute("aria-live", "polite");
        view.dom.appendChild(this.live);
      }

      update(update: ViewUpdate) {
        if (source.streaming) {
          const keptPending =
            this.inFlight !== null &&
            isTyping(update) &&
            currentGhost(update.state).suggestion?.pending === true;
          if (keptPending) return;
          if (update.docChanged || update.selectionSet || (update.focusChanged && !update.view.hasFocus)) this.cancel();
        }
        if (isTyping(update)) {
          this.schedule();
          return;
        }
        if (update.docChanged || update.selectionSet || (update.focusChanged && !update.view.hasFocus)) this.stop();
      }

      cancel(): boolean {
        const pending = this.inFlight;
        const scheduled = this.timer !== null;
        this.stop();
        this.inFlight = null;
        status.completionInFlight = false;
        if (pending) source.cancel(pending.id);
        return Boolean(pending || scheduled);
      }

      private stop() {
        if (this.timer !== null) clearTimeout(this.timer);
        this.timer = null;
        // A result that still fits (typed-through) is handled when it arrives; others are dropped.
      }

      private waits = 0;

      private schedule() {
        if (this.timer !== null) clearTimeout(this.timer);
        this.waits = 0;
        this.timer = setTimeout(() => this.fire(), source.delayMs);
      }

      private fire() {
        this.timer = null;
        const { state } = this.view;
        const head = state.selection.main.head;
        if (currentGhost(state).suggestion) return;
        // Never alongside an edit suggestion request of this editor: wait, at most 3 times.
        if (status.editInFlight) {
          if (this.waits < 3) {
            this.waits += 1;
            this.timer = setTimeout(() => this.fire(), Math.max(10, source.delayMs / 2));
          }
          return;
        }
        if (this.inFlight) source.cancel(this.inFlight.id);
        const id = crypto.randomUUID();
        const context = completionContext(state.doc, head);
        this.inFlight = { id, doc: state.doc, head };
        status.completionInFlight = true;
        void source
          .request({ requestId: id, ...context, indentUnit: indentString(state, getIndentUnit(state)) }, (text) => {
            const req = this.inFlight;
            if (!req || req.id !== id) return;
            const projected = projectSuggestion(req, this.view.state, text);
            if (!projected && text) return;
            const first = !currentGhost(this.view.state).suggestion;
            this.view.dispatch({ effects: setGhostSuggestion.of(projected ? { ...projected, pending: true } : null) });
            if (first && projected) this.live.textContent = "Suggestion available, Tab to accept";
          })
          .then((response) => this.receive(id, response))
          .catch((error: unknown) => {
            this.receive(id, { status: "error", message: error instanceof Error ? error.message : String(error) });
          });
      }

      private receive(id: string, response: GhostResponse) {
        const request = this.inFlight;
        if (!request || request.id !== id) return;
        this.inFlight = null;
        status.completionInFlight = false;
        if (response.status !== "ok" && currentGhost(this.view.state).suggestion?.pending) {
          this.view.dispatch({ effects: setGhostSuggestion.of(null) });
        }
        if (response.status === "error") {
          source.onError?.(response.message);
          return;
        }
        if (response.status !== "ok") return;
        source.onLatency?.(response.latencyMs);
        const suggestion = projectSuggestion(request, this.view.state, response.text);
        if (suggestion) {
          this.view.dispatch({ effects: setGhostSuggestion.of(suggestion) });
          this.live.textContent = "Suggestion available, Tab to accept";
        }
      }

      destroy() {
        this.cancel();
        this.live.remove();
      }
    },
  );
}

const ghostTheme = EditorView.baseTheme({
  ".cm-ghost-text": { color: "var(--color-foreground-subtlest, #999)", fontStyle: "normal", pointerEvents: "none" },
  ".cm-ghost-hint": { color: "var(--color-foreground-subtlest, #999)", fontStyle: "italic", pointerEvents: "none" },
  ".cm-ghost-block": { pointerEvents: "none" },
  ".cm-ghost-line": { whiteSpace: "pre", paddingLeft: "6px" },
  ".cm-ghost-live": { position: "absolute", width: "1px", height: "1px", overflow: "hidden", clip: "rect(0 0 0 0)", whiteSpace: "nowrap" },
});

/**
 * The ghost-text extension; `source` supplies completions for this editor and `edits`, when given,
 * edit suggestions around the cursor (specs/edit-suggestions.md).
 */
export function ghostText(source: GhostTextSource, edits?: Omit<EditSuggestionSource, "completionShown" | "completionBusy" | "onBusyChange">): Extension {
  const status: RequesterStatus = { completionInFlight: false };
  const requests = requester(source, status);
  return [
    ghostTextField,
    ghostDecorations,
    ghostTheme,
    requests,
    EditorView.domEventHandlers({
      blur(_event, view) {
        if (currentGhost(view.state).suggestion?.pending) dismissGhost(view);
      },
    }),
    edits
      ? editSuggestions({
          ...edits,
          completionShown: (state) => currentGhost(state).suggestion !== null,
          completionBusy: () => status.completionInFlight,
          onBusyChange: (busy) => {
            status.editInFlight = busy;
          },
        })
      : [],
    Prec.highest(
      keymap.of([
        {
          key: "Tab",
          run: (view) => {
            if (acceptGhost(view, false, source.onAccepted)) return true;
            if (edits && acceptEditSuggestion(view)) return true;
            const { hint } = currentGhost(view.state);
            if (hint) {
              view.dispatch({ effects: setGhostHint.of(null) });
              hint.apply(view);
              return true;
            }
            return jumpOverDelimiter(view);
          },
        },
        { key: "Mod-ArrowRight", run: (view) => acceptGhost(view, true, source.onAccepted) },
        { key: "Escape", run: (view) => {
          const cancelled = view.plugin(requests)?.cancel();
          return dismissGhost(view) || Boolean(edits && dismissEditSuggestion(view)) || Boolean(cancelled);
        } },
      ]),
    ),
  ];
}
