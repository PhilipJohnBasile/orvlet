// Breakpoint gutter and execution line (specs/debug-workbench.md, "Interface"). A view of the Local
// Host's breakpoints and the current stop: the marks are lines of the file on disk (the base
// document) mapped through unsaved edits, and a click reports the base line to toggle.
import { RangeSet, StateEffect, StateField, type EditorState, type Extension, type Range } from "@codemirror/state";
import { Decoration, EditorView, gutter, GutterMarker, type DecorationSet } from "@codemirror/view";
import { baseDocumentField, mapBaseLineStart } from "./baseDocument.js";

export interface DebugBreakpointMark {
  /** 1-based line of the file on disk. */
  line: number;
  /** true: bound by the live session; false: the adapter could not bind it; undefined: no session. */
  verified?: boolean;
  condition?: string;
  message?: string;
}

export interface DebugMarks {
  breakpoints: readonly DebugBreakpointMark[];
  /** 1-based line of the file on disk where the program is paused, or null. */
  executionLine: number | null;
}

export const setDebugMarks = StateEffect.define<DebugMarks>();

type MarkerKind = "bound" | "unbound" | "pending";

class DebugMarker extends GutterMarker {
  constructor(
    readonly kind: MarkerKind | null,
    readonly execution: boolean,
    readonly title: string,
  ) {
    super();
  }
  override eq(other: GutterMarker): boolean {
    return other instanceof DebugMarker && other.kind === this.kind && other.execution === this.execution && other.title === this.title;
  }
  override toDOM(): Node {
    const element = document.createElement("span");
    element.className = "cm-debug-marker";
    if (this.kind) element.dataset.breakpoint = this.kind;
    if (this.execution) element.dataset.execution = "true";
    element.title = this.title;
    return element;
  }
}

const SPACER = new DebugMarker(null, false, "");

function breakpointTitle(mark: DebugBreakpointMark): string {
  const parts = [mark.condition ? `Breakpoint when ${mark.condition}` : "Breakpoint"];
  if (mark.verified === false) parts.push(mark.message ?? "Not bound by the debugger");
  else if (mark.verified === undefined) parts.push("Binds when a debug session starts");
  else if (mark.message) parts.push(mark.message);
  parts.push("Click to remove");
  return parts.join(" · ");
}

interface DebugState {
  markers: RangeSet<GutterMarker>;
  lines: DecorationSet;
}

const executionLine = Decoration.line({ class: "cm-debug-execution-line" });

function build(state: EditorState, marks: DebugMarks): DebugState {
  const byPosition = new Map<number, { breakpoint?: DebugBreakpointMark; execution: boolean }>();
  const lastLine = state.field(baseDocumentField).base.lines;
  for (const breakpoint of marks.breakpoints) {
    if (breakpoint.line > lastLine) continue;
    const position = mapBaseLineStart(state, breakpoint.line);
    if (position === null) continue;
    byPosition.set(position, { ...byPosition.get(position), breakpoint, execution: byPosition.get(position)?.execution ?? false });
  }
  const lineDecorations: Array<Range<Decoration>> = [];
  if (marks.executionLine !== null && marks.executionLine <= lastLine) {
    const position = mapBaseLineStart(state, marks.executionLine);
    if (position !== null) {
      byPosition.set(position, { ...byPosition.get(position), execution: true });
      lineDecorations.push(executionLine.range(position));
    }
  }
  const ranges: Array<Range<GutterMarker>> = [...byPosition]
    .sort(([left], [right]) => left - right)
    .map(([position, entry]) => {
      const kind: MarkerKind | null = entry.breakpoint
        ? entry.breakpoint.verified === true
          ? "bound"
          : entry.breakpoint.verified === false
            ? "unbound"
            : "pending"
        : null;
      const titles = [entry.execution ? "Paused here" : "", entry.breakpoint ? breakpointTitle(entry.breakpoint) : "Click to add a breakpoint"].filter(Boolean);
      return new DebugMarker(kind, entry.execution, titles.join(" · ")).range(position);
    });
  return { markers: RangeSet.of(ranges), lines: Decoration.set(lineDecorations) };
}

export const debugMarksField = StateField.define<DebugState>({
  create: () => ({ markers: RangeSet.empty, lines: Decoration.none }),
  update(value, transaction) {
    for (const effect of transaction.effects) {
      if (effect.is(setDebugMarks)) return build(transaction.state, effect.value);
    }
    if (!transaction.docChanged) return value;
    return { markers: value.markers.map(transaction.changes), lines: value.lines.map(transaction.changes) };
  },
  provide: (field) => EditorView.decorations.from(field, (value) => value.lines),
});

/** The line of the file on disk for a position of the current document, or null for a new line. */
export function baseLineAt(state: EditorState, position: number): number | null {
  const { base, changes } = state.field(baseDocumentField);
  const lineStart = state.doc.lineAt(position).from;
  const inverted = changes.invertedDesc;
  const mapped = inverted.mapPos(lineStart, -1);
  const baseLine = base.lineAt(Math.min(mapped, base.length));
  // A line typed since the last save has no line on disk.
  const forward = mapBaseLineStart(state, baseLine.number);
  return forward === lineStart ? baseLine.number : null;
}

/** Lines (1-based, on disk) that carry a breakpoint marker, in document order. */
export function debugBreakpointLines(state: EditorState): number[] {
  const lines: number[] = [];
  const iterator = state.field(debugMarksField, false)?.markers.iter();
  if (!iterator) return lines;
  for (; iterator.value; iterator.next()) {
    if ((iterator.value as DebugMarker).kind) {
      const line = baseLineAt(state, iterator.from);
      if (line !== null) lines.push(line);
    }
  }
  return lines;
}

export interface DebugGutterOptions {
  /** A click on the gutter at a line of the file on disk. */
  onToggle(line: number): void;
  /** A click on a line typed since the last save. */
  onUnsavedLine?(): void;
}

export function debugGutter(options: DebugGutterOptions): Extension {
  return [
    debugMarksField,
    gutter({
      class: "cm-breakpoint-gutter",
      markers: (view) => view.state.field(debugMarksField).markers,
      initialSpacer: () => SPACER,
      domEventHandlers: {
        mousedown(view, line, event) {
          if ((event as MouseEvent).button !== 0) return false;
          const baseLine = baseLineAt(view.state, line.from);
          if (baseLine === null) options.onUnsavedLine?.();
          else options.onToggle(baseLine);
          return true;
        },
      },
    }),
  ];
}
