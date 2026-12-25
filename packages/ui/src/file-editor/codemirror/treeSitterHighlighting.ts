// The editor side of Tree-sitter highlighting (specs/file-editor.md, "Syntax highlighting"): sends
// the document and its changes to the worker, requests highlights for the visible range and applies
// results only for the current version. Marks and folds are mapped through changes until the next
// result arrives.
import { StateEffect, StateField, type ChangeSet, type EditorState, type Extension } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { foldService, getIndentUnit, highlightingFor, indentService } from "@codemirror/language";
import { logger } from "@/logger.js";
import { parseTreeSitterResponse, type TreeSitterChange, type TreeSitterRequest } from "./treeSitterProtocol.js";
import { tagForCaptureStyle } from "./treeSitterTags.js";
import type { TreeSitterLanguageId } from "./treeSitterLanguages.js";

export interface TreeSitterWorkerLike {
  postMessage(message: TreeSitterRequest): void;
  addEventListener(type: "message", listener: (event: MessageEvent) => void): void;
  addEventListener(type: "error", listener: (event: Event) => void): void;
  terminate(): void;
}

export interface TreeSitterHighlightingOptions {
  languageId: TreeSitterLanguageId;
  createWorker(): TreeSitterWorkerLike;
  /** Called once when the worker or the grammar cannot be used; the view falls back to Lezer. */
  onUnavailable(message: string): void;
  /** Debounce for sending edits, in milliseconds. */
  debounceMs?: number;
}

const setTreeSitterHighlights = StateEffect.define<DecorationSet>();
const setTreeSitterFolds = StateEffect.define<ReadonlyArray<readonly [number, number]>>();

export const treeSitterHighlightField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, transaction) {
    for (const effect of transaction.effects) if (effect.is(setTreeSitterHighlights)) return effect.value;
    return transaction.docChanged ? value.map(transaction.changes) : value;
  },
  provide: (field) => EditorView.decorations.from(field),
});

/** Whether an update delivered new fold ranges (the fold gutter redraws its markers then). */
export function treeSitterFoldsChanged(update: ViewUpdate): boolean {
  return update.transactions.some((transaction) => transaction.effects.some((effect) => effect.is(setTreeSitterFolds)));
}

export const treeSitterFoldField = StateField.define<ReadonlyArray<readonly [number, number]>>({
  create: () => [],
  update(value, transaction) {
    for (const effect of transaction.effects) if (effect.is(setTreeSitterFolds)) return effect.value;
    if (!transaction.docChanged) return value;
    const mapped: Array<readonly [number, number]> = [];
    for (const [from, to] of value) {
      const nextFrom = transaction.changes.mapPos(from, -1);
      const nextTo = transaction.changes.mapPos(to, 1);
      if (nextTo > nextFrom) mapped.push([nextFrom, nextTo]);
    }
    return mapped;
  },
});

/** The fold range starting on the line [lineStart, lineEnd], from the worker's fold query. */
function treeSitterFold(state: EditorState, lineStart: number, lineEnd: number): { from: number; to: number } | null {
  const folds = state.field(treeSitterFoldField, false);
  if (!folds || folds.length === 0) return null;
  let low = 0;
  let high = folds.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const [from, to] = folds[middle]!;
    if (from < lineStart) low = middle + 1;
    else if (from > lineEnd) high = middle - 1;
    else return to > lineEnd ? { from, to } : null;
  }
  return null;
}

/** Converts worker spans into mark decorations using the active highlight style's classes. */
export function spansToDecorations(state: EditorState, spans: Uint32Array, cache = new Map<number, Decoration | null>()): DecorationSet {
  const ranges = [];
  const length = state.doc.length;
  for (let index = 0; index + 2 < spans.length; index += 3) {
    const from = spans[index]!;
    const to = Math.min(spans[index + 1]!, length);
    const style = spans[index + 2]!;
    if (to <= from) continue;
    let mark = cache.get(style);
    if (mark === undefined) {
      const tag = tagForCaptureStyle(style);
      const className = tag ? highlightingFor(state, [tag]) : null;
      mark = className ? Decoration.mark({ class: className }) : null;
      cache.set(style, mark);
    }
    if (mark) ranges.push(mark.range(from, to));
  }
  return Decoration.set(ranges, true);
}

let documentCounter = 0;

export function treeSitterHighlighting(options: TreeSitterHighlightingOptions): Extension {
  const debounceMs = options.debounceMs ?? 40;
  const plugin = ViewPlugin.fromClass(
    class {
      private readonly docId = `doc-${Date.now().toString(36)}-${(documentCounter += 1)}`;
      private readonly worker: TreeSitterWorkerLike | null;
      /** Version of the view's document; incremented for every change. */
      private version = 0;
      /** Version the worker was last sent. */
      private sentVersion = 0;
      private pending: ChangeSet | null = null;
      private editTimer: ReturnType<typeof setTimeout> | null = null;
      private highlightTimer: ReturnType<typeof setTimeout> | null = null;
      private readonly markCache = new Map<number, Decoration | null>();
      private failed = false;

      constructor(readonly view: EditorView) {
        let worker: TreeSitterWorkerLike | null = null;
        try {
          worker = options.createWorker();
          worker.addEventListener("message", (event: MessageEvent) => this.receive(event.data));
          worker.addEventListener("error", () => this.fail("The syntax highlighting worker stopped."));
        } catch (error) {
          queueMicrotask(() => this.fail(error instanceof Error ? error.message : String(error)));
        }
        this.worker = worker;
        this.open();
      }

      private post(message: TreeSitterRequest) {
        if (!this.worker || this.failed) return;
        this.worker.postMessage(message);
      }

      private open() {
        this.pending = null;
        this.sentVersion = this.version;
        this.post({
          type: "open",
          docId: this.docId,
          languageId: options.languageId,
          text: this.view.state.doc.toString(),
          version: this.version,
        });
        this.requestHighlights();
      }

      update(update: ViewUpdate) {
        if (update.docChanged) {
          this.version += 1;
          this.pending = this.pending ? this.pending.compose(update.changes) : update.changes;
          if (this.editTimer === null) this.editTimer = setTimeout(() => this.flush(), debounceMs);
        } else if (update.viewportChanged) {
          this.scheduleHighlights();
        }
      }

      private flush() {
        this.editTimer = null;
        const pending = this.pending;
        if (!pending) return;
        const changes: TreeSitterChange[] = [];
        pending.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
          changes.push([fromA, toA, inserted.toString()]);
        });
        this.pending = null;
        this.post({
          type: "edit",
          docId: this.docId,
          version: this.version,
          baseVersion: this.sentVersion,
          changes,
          length: this.view.state.doc.length,
        });
        this.sentVersion = this.version;
        this.requestHighlights();
      }

      private scheduleHighlights() {
        if (this.highlightTimer !== null) return;
        this.highlightTimer = setTimeout(() => {
          this.highlightTimer = null;
          this.requestHighlights();
        }, 16);
      }

      private requestHighlights() {
        if (this.pending) return;
        const { from, to } = this.view.viewport;
        const margin = Math.max(2_000, to - from);
        this.post({
          type: "highlight",
          docId: this.docId,
          version: this.version,
          from: Math.max(0, from - margin),
          to: Math.min(this.view.state.doc.length, to + margin),
        });
      }

      private receive(data: unknown) {
        const message = parseTreeSitterResponse(data);
        if (!message) {
          logger.warn("[FileEditor] ignored an invalid syntax highlighting message");
          return;
        }
        if (message.type === "failed") {
          if (!message.docId || message.docId === this.docId) this.fail(message.message);
          return;
        }
        // Conflict analyses, context pins and symbol outlines share the worker; ignore their replies here.
        if (
          message.type === "ready" ||
          message.type === "analysis" ||
          message.type === "declaration" ||
          message.type === "symbols" ||
          message.docId !== this.docId
        )
          return;
        if (message.type === "resync") {
          this.open();
          return;
        }
        // Stale results: only the current version is applied.
        if (message.version !== this.version || this.pending) return;
        if (message.type === "highlights") {
          this.view.dispatch({ effects: setTreeSitterHighlights.of(spansToDecorations(this.view.state, message.spans, this.markCache)) });
        } else if (message.type === "folds") {
          const ranges: Array<readonly [number, number]> = [];
          for (let index = 0; index + 1 < message.ranges.length; index += 2) {
            ranges.push([message.ranges[index]!, message.ranges[index + 1]!]);
          }
          this.view.dispatch({ effects: setTreeSitterFolds.of(ranges) });
        }
      }

      private fail(message: string) {
        if (this.failed) return;
        this.failed = true;
        logger.warn("[FileEditor] Tree-sitter highlighting is unavailable", { message });
        options.onUnavailable(message);
      }

      destroy() {
        if (this.editTimer !== null) clearTimeout(this.editTimer);
        if (this.highlightTimer !== null) clearTimeout(this.highlightTimer);
        if (this.worker) {
          try {
            this.worker.postMessage({ type: "close", docId: this.docId });
          } catch {
            // The worker is terminated next either way.
          }
          this.worker.terminate();
        }
      }
    },
  );
  return [treeSitterHighlightField, treeSitterFoldField, plugin, foldService.of(treeSitterFold)];
}

/** Keeps or adds one indentation level after an opening bracket (and `:` in Python). */
export function bracketIndentService(languageId: TreeSitterLanguageId): Extension {
  const opener = languageId === "python" ? /[[({:]\s*$/u : /[[({]\s*$/u;
  return indentService.of((context, position) => {
    const line = context.lineAt(position, -1);
    const before = line.text.slice(0, position - line.from);
    const after = line.text.slice(position - line.from);
    const base = context.lineIndent(line.from, -1);
    const unit = getIndentUnit(context.state);
    if (opener.test(before)) return base + unit;
    if (/^\s*[\])}]/u.test(after)) return Math.max(0, base - unit);
    return base;
  });
}

