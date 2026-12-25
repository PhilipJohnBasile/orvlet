// Highlighting with an installed TextMate grammar (specs/file-editor.md, "Installed TextMate
// grammars"). The view owns a version counter and sends the whole text to its own worker after
// edits (debounced); tokens come back as `[from, to, family]` spans for that version and become
// mark decorations colored by Orvlet's `--ed-*` palette, so color themes apply as for every other
// language. A stale result (older version) is dropped; until the next result, the previous marks
// are mapped through the edits. A worker that does not answer within the watchdog time is
// terminated and the file falls back to plain text — a grammar can never freeze the window.
import { RangeSetBuilder, type Extension } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { SYNTAX_FAMILIES, type TextMateGrammarData } from "@orvlet/shared/editor-addons";
import { parseTextMateResponse, type TextMateRequest } from "./textMateProtocol.js";

export interface TextMateWorkerLike {
  postMessage(message: TextMateRequest): void;
  addEventListener(type: "message", listener: (event: MessageEvent) => void): void;
  addEventListener(type: "error", listener: (event: Event) => void): void;
  terminate(): void;
}

const DEBOUNCE_MS = 120;
export const TEXTMATE_WATCHDOG_MS = 8_000;

const MARKS = SYNTAX_FAMILIES.map((family) => Decoration.mark({ class: `cm-tm-${family}` }));

function decorationsFrom(spans: readonly number[], length: number): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  for (let index = 0; index + 2 < spans.length; index += 3) {
    const from = spans[index]!;
    const to = Math.min(spans[index + 1]!, length);
    if (to <= from) continue;
    builder.add(from, to, MARKS[spans[index + 2]!]!);
  }
  return builder.finish();
}

/** The `cm-tm-*` classes, colored by the same `--ed-*` slots as Lezer and Tree-sitter highlighting. */
export const textMateTheme = EditorView.baseTheme({
  ".cm-tm-keyword": { color: "var(--ed-keyword)" },
  ".cm-tm-string": { color: "var(--ed-string)" },
  ".cm-tm-string-special": { color: "var(--ed-string-special)" },
  ".cm-tm-value": { color: "var(--ed-value)" },
  ".cm-tm-constant": { color: "var(--ed-constant)" },
  ".cm-tm-type": { color: "var(--ed-type)" },
  ".cm-tm-function": { color: "var(--ed-function)" },
  ".cm-tm-property": { color: "var(--ed-property)" },
  ".cm-tm-parameter": { color: "var(--ed-parameter)" },
  ".cm-tm-tag": { color: "var(--ed-tag)" },
  ".cm-tm-comment": { color: "var(--ed-comment)", fontStyle: "italic" },
  ".cm-tm-punctuation": { color: "var(--ed-punctuation)" },
  ".cm-tm-meta": { color: "var(--ed-meta)" },
  ".cm-tm-invalid": { color: "var(--color-destructive)", textDecoration: "underline wavy" },
  ".cm-tm-inserted": { color: "var(--color-success)" },
  ".cm-tm-deleted": { color: "var(--color-destructive)" },
  ".cm-tm-heading": { fontWeight: "600" },
});

export function textMateHighlighting(options: {
  grammar: TextMateGrammarData;
  createWorker: () => TextMateWorkerLike;
  /** Called once when the grammar cannot be used (load error or watchdog); the view should fall back. */
  onUnavailable?: (reason: string) => void;
}): Extension {
  const plugin = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet = Decoration.none;
      private worker: TextMateWorkerLike | null;
      private version = 0;
      private timer: ReturnType<typeof setTimeout> | null = null;
      private watchdog: ReturnType<typeof setTimeout> | null = null;
      private stopped = false;

      constructor(private readonly view: EditorView) {
        this.worker = options.createWorker();
        this.worker.addEventListener("message", (event: MessageEvent) => this.onMessage(event.data));
        this.worker.addEventListener("error", () => this.stop("The grammar worker failed."));
        this.worker.postMessage({ type: "load", grammar: options.grammar });
        this.schedule(0);
      }

      update(update: ViewUpdate) {
        if (!update.docChanged) return;
        this.version += 1;
        this.decorations = this.decorations.map(update.changes);
        this.schedule(DEBOUNCE_MS);
      }

      destroy() {
        this.stopped = true;
        if (this.timer) clearTimeout(this.timer);
        if (this.watchdog) clearTimeout(this.watchdog);
        this.worker?.terminate();
        this.worker = null;
      }

      private schedule(delay: number) {
        if (this.stopped) return;
        if (this.timer) clearTimeout(this.timer);
        this.timer = setTimeout(() => {
          this.timer = null;
          if (!this.worker || this.stopped) return;
          this.worker.postMessage({ type: "tokenize", version: this.version, text: this.view.state.doc.toString() });
          if (!this.watchdog)
            this.watchdog = setTimeout(() => this.stop("The grammar took too long and was stopped."), TEXTMATE_WATCHDOG_MS);
        }, delay);
      }

      private onMessage(data: unknown) {
        const message = parseTextMateResponse(data);
        if (!message || this.stopped) return;
        if (message.type === "failed") {
          this.stop(message.message);
          return;
        }
        if (message.type !== "tokens") return;
        if (this.watchdog) clearTimeout(this.watchdog);
        this.watchdog = null;
        if (message.version !== this.version) return;
        this.decorations = decorationsFrom(message.spans, this.view.state.doc.length);
        // Repaint without a document change; the plugin's decorations are read on every update.
        this.view.dispatch({});
      }

      private stop(reason: string) {
        if (this.stopped) return;
        this.destroy();
        this.decorations = Decoration.none;
        options.onUnavailable?.(reason);
      }
    },
    { decorations: (value) => value.decorations },
  );
  return [plugin, textMateTheme];
}
