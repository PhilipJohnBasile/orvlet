// The editor minimap (specs/file-editor.md, "Minimap"): an original overview of the whole file on a
// <canvas> at the editor's right edge. Each line is a 2 px row (fewer when the file does not fit,
// then rows are sampled); runs of non-blank characters are blocks colored by the syntax highlight
// classes. The visible part is a translucent box; clicking or dragging scrolls the editor there.
import type { EditorState, Extension } from "@codemirror/state";
import { EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { highlightingFor, syntaxTree } from "@codemirror/language";
import { highlightTree } from "@lezer/highlight";
import { forEachDiagnostic } from "@codemirror/lint";
import { gitChangePositions } from "./gitGutters.js";
import { treeSitterHighlightField } from "./treeSitterHighlighting.js";

export const MINIMAP_WIDTH = 80;
const ROW_HEIGHT = 2;
const MAX_COLUMNS = 120;
const CHAR_WIDTH = (MINIMAP_WIDTH - 6) / MAX_COLUMNS;
const MARK_WIDTH = 3;

export interface MinimapGeometry {
  /** CSS pixels per line (at most 2). */
  rowHeight: number;
  boxTop: number;
  boxHeight: number;
}

/** Where the lines and the visible box go in a minimap of `height` CSS pixels. Pure. */
export function minimapGeometry(totalLines: number, height: number, firstVisibleLine: number, lastVisibleLine: number): MinimapGeometry {
  const lines = Math.max(1, totalLines);
  const rowHeight = Math.min(ROW_HEIGHT, height / lines);
  const boxTop = (Math.max(1, firstVisibleLine) - 1) * rowHeight;
  const boxHeight = Math.max(4, (Math.max(firstVisibleLine, lastVisibleLine) - firstVisibleLine + 1) * rowHeight);
  return { rowHeight, boxTop, boxHeight };
}

/** The line under a point of the minimap. Pure. */
export function lineAtMinimapY(y: number, totalLines: number, rowHeight: number): number {
  return Math.min(Math.max(1, totalLines), Math.max(1, Math.floor(y / Math.max(rowHeight, 1e-6)) + 1));
}

/** Runs of non-blank characters of a line as [startColumn, endColumn) pairs, tabs counted as 4. */
export function nonBlankRuns(text: string, maxColumns = MAX_COLUMNS): Array<[number, number, number, number]> {
  const runs: Array<[number, number, number, number]> = [];
  let column = 0;
  let runStart = -1;
  let runOffset = 0;
  for (let index = 0; index < text.length && column < maxColumns; index += 1) {
    const character = text[index]!;
    const blank = character === " " || character === "\t";
    if (!blank && runStart < 0) {
      runStart = column;
      runOffset = index;
    }
    if (blank && runStart >= 0) {
      runs.push([runStart, column, runOffset, index]);
      runStart = -1;
    }
    column += character === "\t" ? 4 : 1;
  }
  if (runStart >= 0) runs.push([runStart, Math.min(column, maxColumns), runOffset, text.length]);
  return runs;
}

/** Highlight classes over [from, to) of the document: Tree-sitter marks or the Lezer tree. */
function highlightClasses(state: EditorState, from: number, to: number): Array<[number, number, string]> {
  const spans: Array<[number, number, string]> = [];
  const marks = state.field(treeSitterHighlightField, false);
  if (marks && marks.size > 0) {
    marks.between(from, to, (start, end, decoration) => {
      const className = (decoration.spec as { class?: string }).class;
      if (className) spans.push([Math.max(start, from), Math.min(end, to), className]);
    });
    return spans;
  }
  const tree = syntaxTree(state);
  if (tree.length === 0) return spans;
  highlightTree(tree, { style: (tags) => highlightingFor(state, tags) }, (start, end, className) => spans.push([start, end, className]), from, to);
  return spans;
}

class MinimapView {
  readonly canvas: HTMLCanvasElement;
  private frame: number | null = null;
  private readonly colors = new Map<string, string>();
  private dragging = false;
  private readonly probe: HTMLSpanElement;

  constructor(readonly view: EditorView) {
    this.canvas = document.createElement("canvas");
    this.canvas.className = "cm-orvlet-minimap";
    this.canvas.setAttribute("aria-hidden", "true");
    this.canvas.dataset.testid = "file-editor-minimap";
    view.dom.appendChild(this.canvas);
    this.probe = document.createElement("span");
    this.probe.style.position = "absolute";
    this.probe.style.visibility = "hidden";
    view.contentDOM.parentElement?.appendChild(this.probe);
    this.canvas.addEventListener("pointerdown", this.onPointerDown);
    this.canvas.addEventListener("pointermove", this.onPointerMove);
    this.canvas.addEventListener("pointerup", this.onPointerUp);
    this.canvas.addEventListener("pointercancel", this.onPointerUp);
    this.schedule();
  }

  update(update: ViewUpdate) {
    const hasEffects = update.transactions.some((transaction) => transaction.effects.length > 0);
    if (hasEffects) this.colors.clear();
    if (update.docChanged || update.viewportChanged || update.geometryChanged || hasEffects) {
      this.schedule();
    }
  }

  private schedule() {
    if (this.frame !== null) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = null;
      this.draw();
    });
  }

  private colorFor(className: string): string {
    const cached = this.colors.get(className);
    if (cached !== undefined) return cached;
    this.probe.className = className;
    const color = getComputedStyle(this.probe).color || "";
    this.colors.set(className, color);
    return color;
  }

  private visibleLines(): { first: number; last: number } {
    const { view } = this;
    const top = view.scrollDOM.scrollTop;
    const bottom = top + view.scrollDOM.clientHeight;
    const first = view.lineBlockAtHeight(Math.max(0, top - view.documentPadding.top));
    const last = view.lineBlockAtHeight(Math.max(0, bottom - view.documentPadding.top));
    return { first: view.state.doc.lineAt(first.from).number, last: view.state.doc.lineAt(last.from).number };
  }

  draw(): void {
    const { view, canvas } = this;
    if (!view.dom.isConnected) return;
    const height = canvas.clientHeight || view.dom.clientHeight;
    if (height <= 0) return;
    const ratio = window.devicePixelRatio || 1;
    canvas.width = Math.round(MINIMAP_WIDTH * ratio);
    canvas.height = Math.round(height * ratio);
    const context = canvas.getContext("2d");
    if (!context) return;
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    context.clearRect(0, 0, MINIMAP_WIDTH, height);
    const doc = view.state.doc;
    const total = doc.lines;
    const { first, last } = this.visibleLines();
    const geometry = minimapGeometry(total, height, first, last);
    const textColor = getComputedStyle(view.contentDOM).color || "#888";
    const rowPixel = geometry.rowHeight * ratio;
    // When rows are thinner than a device pixel, draw one line per device row (sampling).
    const step = rowPixel >= 1 ? 1 : Math.ceil(1 / rowPixel);
    const blockHeight = Math.max(geometry.rowHeight * 0.8, 1 / ratio);
    for (let number = 1; number <= total; number += step) {
      const line = doc.line(number);
      const y = (number - 1) * geometry.rowHeight;
      const runs = nonBlankRuns(line.text);
      if (runs.length === 0) continue;
      const classes = highlightClasses(view.state, line.from, Math.min(line.to, line.from + MAX_COLUMNS * 2));
      for (const [startColumn, endColumn, startOffset, endOffset] of runs) {
        const runFrom = line.from + startOffset;
        const runTo = line.from + endOffset;
        const span = classes.find(([from, to]) => from <= runFrom && to > runFrom) ?? classes.find(([from, to]) => from < runTo && to > runFrom);
        context.globalAlpha = span ? 0.9 : 0.45;
        context.fillStyle = (span ? this.colorFor(span[2]) : "") || textColor;
        context.fillRect(MARK_WIDTH + 2 + startColumn * CHAR_WIDTH, y, Math.max(CHAR_WIDTH, (endColumn - startColumn) * CHAR_WIDTH), blockHeight);
      }
    }
    context.globalAlpha = 1;
    // Uncommitted changes and diagnostics on the left edge.
    const markAt = (position: number, color: string) => {
      const number = doc.lineAt(Math.min(position, doc.length)).number;
      context.fillStyle = color;
      context.fillRect(0, (number - 1) * geometry.rowHeight, MARK_WIDTH, Math.max(geometry.rowHeight, 1));
    };
    const rootStyles = getComputedStyle(view.dom);
    const gitColor = rootStyles.getPropertyValue("--ed-git-modified").trim() || "rgba(56, 139, 253, 0.8)";
    const errorColor = rootStyles.getPropertyValue("--color-destructive").trim() || "rgba(229, 72, 77, 0.9)";
    const warningColor = rootStyles.getPropertyValue("--color-warning").trim() || "rgba(214, 158, 46, 0.9)";
    for (const position of gitChangePositions(view.state)) markAt(position, gitColor);
    forEachDiagnostic(view.state, (diagnostic, from) => markAt(from, diagnostic.severity === "error" ? errorColor : warningColor));
    // The visible part of the editor.
    context.fillStyle = textColor;
    context.globalAlpha = 0.12;
    context.fillRect(0, geometry.boxTop, MINIMAP_WIDTH, geometry.boxHeight);
    context.globalAlpha = 1;
    canvas.dataset.rowHeight = String(geometry.rowHeight);
  }

  private scrollToPointer(event: PointerEvent) {
    const rect = this.canvas.getBoundingClientRect();
    const height = this.canvas.clientHeight || this.view.dom.clientHeight;
    const { rowHeight } = minimapGeometry(this.view.state.doc.lines, height, 1, 1);
    const number = lineAtMinimapY(event.clientY - rect.top, this.view.state.doc.lines, rowHeight);
    const position = this.view.state.doc.line(number).from;
    this.view.dispatch({ effects: EditorView.scrollIntoView(position, { y: "center" }) });
  }

  private readonly onPointerDown = (event: PointerEvent) => {
    event.preventDefault();
    this.dragging = true;
    this.canvas.setPointerCapture?.(event.pointerId);
    this.scrollToPointer(event);
  };

  private readonly onPointerMove = (event: PointerEvent) => {
    if (this.dragging) this.scrollToPointer(event);
  };

  private readonly onPointerUp = (event: PointerEvent) => {
    this.dragging = false;
    this.canvas.releasePointerCapture?.(event.pointerId);
  };

  destroy() {
    if (this.frame !== null) cancelAnimationFrame(this.frame);
    this.canvas.remove();
    this.probe.remove();
  }
}

const minimapTheme = EditorView.baseTheme({
  "&.cm-has-minimap": { paddingRight: `${MINIMAP_WIDTH}px` },
  ".cm-orvlet-minimap": {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    width: `${MINIMAP_WIDTH}px`,
    height: "100%",
    cursor: "pointer",
    borderLeft: "1px solid color-mix(in srgb, currentColor 10%, transparent)",
    zIndex: 3,
  },
});

export function minimap(): Extension {
  return [ViewPlugin.fromClass(MinimapView), EditorView.editorAttributes.of({ class: "cm-has-minimap" }), minimapTheme];
}
