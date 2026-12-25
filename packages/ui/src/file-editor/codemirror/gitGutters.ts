// Uncommitted-line and blame gutters (specs/file-editor.md, "Git gutters"). The data comes from the
// Host's existing hunk and blame results for the file on disk; markers are placed on the base
// document and mapped through edits made since.
import { EditorSelection, RangeSet, StateEffect, StateField, type EditorState, type Extension, type Range } from "@codemirror/state";
import { EditorView, gutter, GutterMarker, ViewPlugin, type Command, type ViewUpdate } from "@codemirror/view";
import type { GitBlameLine, GitBlameResult, GitDiffHunk } from "@orvlet/shared";
import {
  blameAgeLevel,
  formatBlameAuthorVelocity,
  formatBlameDetail,
  formatBlameGutterLabel,
  nextBlameRange,
  summarizeBlameAuthors,
  type BlameLabels,
} from "@/lib/codeViewerBlame.js";
import { baseDocumentField, mapBaseLineStart } from "./baseDocument.js";

export type GitLineKind = "added" | "modified" | "deleted";
/** A 1-based line of the working-tree file; `deleted` marks the line after removed lines. */
export interface GitLineMark {
  line: number;
  kind: GitLineKind;
}

const KIND_RANK: Record<GitLineKind, number> = { deleted: 0, added: 1, modified: 2 };

function addMark(marks: Map<number, GitLineKind>, line: number, kind: GitLineKind): void {
  const existing = marks.get(line);
  if (!existing || KIND_RANK[kind] > KIND_RANK[existing]) marks.set(line, kind);
}

/** Line marks of one hunk, in the hunk's new-side line numbers. */
export function classifyHunkLines(hunk: GitDiffHunk, marks = new Map<number, GitLineKind>()): Map<number, GitLineKind> {
  // A hunk without new lines (pure deletion, no context) is reported at the line before it.
  let newLine = hunk.newLines === 0 ? hunk.newStart + 1 : hunk.newStart;
  let pendingRemovals = 0;
  const flush = () => {
    if (pendingRemovals > 0) addMark(marks, newLine, "deleted");
    pendingRemovals = 0;
  };
  for (const line of hunk.lines) {
    if (line.kind === "context") {
      flush();
      newLine += 1;
    } else if (line.kind === "remove") {
      pendingRemovals += 1;
    } else {
      if (pendingRemovals > 0) {
        pendingRemovals -= 1;
        addMark(marks, newLine, "modified");
      } else {
        addMark(marks, newLine, "added");
      }
      newLine += 1;
    }
  }
  flush();
  return marks;
}

/**
 * The working-tree line for a line of the index, through the unstaged hunks (index → working tree);
 * null when the working tree removed that line again.
 */
export function mapIndexLineToWorkingTree(line: number, unstaged: readonly GitDiffHunk[]): number | null {
  let delta = 0;
  for (const hunk of [...unstaged].sort((a, b) => a.oldStart - b.oldStart)) {
    const hunkOldStart = hunk.oldLines === 0 ? hunk.oldStart + 1 : hunk.oldStart;
    if (line < hunkOldStart) break;
    let oldLine = hunkOldStart;
    let newLine = hunk.newLines === 0 ? hunk.newStart + 1 : hunk.newStart;
    let inside = false;
    for (const entry of hunk.lines) {
      if (entry.kind === "add") {
        newLine += 1;
        continue;
      }
      if (oldLine === line) {
        inside = true;
        if (entry.kind === "remove") return null;
        return newLine;
      }
      oldLine += 1;
      if (entry.kind === "context") newLine += 1;
    }
    if (!inside) delta += hunk.newLines - hunk.oldLines;
  }
  return line + delta;
}

/** Marks for lines that differ from HEAD: unstaged hunks, plus staged hunks mapped to the working tree. */
export function uncommittedLineMarks(unstaged: readonly GitDiffHunk[], staged: readonly GitDiffHunk[]): GitLineMark[] {
  const marks = new Map<number, GitLineKind>();
  for (const hunk of unstaged) classifyHunkLines(hunk, marks);
  const stagedMarks = new Map<number, GitLineKind>();
  for (const hunk of staged) classifyHunkLines(hunk, stagedMarks);
  for (const [indexLine, kind] of stagedMarks) {
    const line = mapIndexLineToWorkingTree(indexLine, unstaged);
    if (line !== null) addMark(marks, line, kind);
  }
  return [...marks].map(([line, kind]) => ({ line, kind })).sort((a, b) => a.line - b.line);
}

class GitChangeMarker extends GutterMarker {
  constructor(readonly kind: GitLineKind) {
    super();
  }
  override eq(other: GutterMarker): boolean {
    return other instanceof GitChangeMarker && other.kind === this.kind;
  }
  override toDOM(): Node {
    const element = document.createElement("span");
    element.className = "cm-git-marker";
    element.dataset.kind = this.kind;
    element.title =
      this.kind === "added" ? "Added since the last commit" : this.kind === "modified" ? "Changed since the last commit" : "Lines removed here since the last commit";
    return element;
  }
}

const CHANGE_MARKERS: Record<GitLineKind, GitChangeMarker> = {
  added: new GitChangeMarker("added"),
  modified: new GitChangeMarker("modified"),
  deleted: new GitChangeMarker("deleted"),
};

/** Replaces the uncommitted-line marks (lines of the base document). */
export const setGitLineMarks = StateEffect.define<readonly GitLineMark[]>();

function buildChangeMarkers(state: EditorState, marks: readonly GitLineMark[]): RangeSet<GutterMarker> {
  const ranges: Array<Range<GutterMarker>> = [];
  const seen = new Set<number>();
  for (const mark of marks) {
    const lastLine = state.field(baseDocumentField).base.lines;
    const position = mapBaseLineStart(state, Math.min(mark.line, lastLine));
    if (position === null || seen.has(position)) continue;
    seen.add(position);
    ranges.push(CHANGE_MARKERS[mark.kind].range(position));
  }
  return RangeSet.of(ranges, true);
}

export const gitChangeField = StateField.define<RangeSet<GutterMarker>>({
  create: () => RangeSet.empty,
  update(value, transaction) {
    for (const effect of transaction.effects) {
      if (effect.is(setGitLineMarks)) return buildChangeMarkers(transaction.state, effect.value);
    }
    return transaction.docChanged ? value.map(transaction.changes) : value;
  },
});

/** Positions (line starts) that carry a change marker, in document order. */
export function gitChangePositions(state: EditorState): number[] {
  const positions: number[] = [];
  const iterator = state.field(gitChangeField, false)?.iter();
  if (!iterator) return positions;
  for (; iterator.value; iterator.next()) positions.push(iterator.from);
  return positions;
}

/** Start of each run of consecutive changed lines. */
function changeRunStarts(state: EditorState): number[] {
  const starts: number[] = [];
  let previousLine = -2;
  for (const position of gitChangePositions(state)) {
    const line = state.doc.lineAt(position).number;
    if (line !== previousLine + 1) starts.push(position);
    previousLine = line;
  }
  return starts;
}

function jumpToChange(view: EditorView, forward: boolean): boolean {
  const starts = changeRunStarts(view.state);
  if (starts.length === 0) return false;
  const head = view.state.selection.main.head;
  const currentLineStart = view.state.doc.lineAt(head).from;
  const target = forward
    ? (starts.find((start) => start > currentLineStart) ?? starts[0]!)
    : ([...starts].reverse().find((start) => start < currentLineStart) ?? starts[starts.length - 1]!);
  view.dispatch({ selection: EditorSelection.cursor(target), scrollIntoView: true, userEvent: "select" });
  return true;
}

export const jumpToNextChange: Command = (view) => jumpToChange(view, true);
export const jumpToPreviousChange: Command = (view) => jumpToChange(view, false);

export function uncommittedChangesGutter(): Extension {
  return [
    gitChangeField,
    gutter({
      class: "cm-git-gutter",
      markers: (view) => view.state.field(gitChangeField),
      initialSpacer: () => CHANGE_MARKERS.added,
    }),
  ];
}

// Blame ------------------------------------------------------------------------------------------

/** Heatmap tint per age level (newest strongest), from the brand token. */
const AGE_TINT_PERCENT = [0, 8, 16, 26, 38] as const;

class BlameMarker extends GutterMarker {
  constructor(
    readonly label: string,
    readonly detail: string,
    readonly age: number,
  ) {
    super();
  }
  override eq(other: GutterMarker): boolean {
    return other instanceof BlameMarker && other.label === this.label && other.detail === this.detail && other.age === this.age;
  }
  override toDOM(): Node {
    const element = document.createElement("span");
    element.textContent = this.label;
    element.title = this.detail;
    element.dataset.blameAge = String(this.age);
    const tint = AGE_TINT_PERCENT[this.age] ?? 0;
    if (tint > 0) element.style.backgroundColor = `color-mix(in srgb, var(--color-brand) ${tint}%, transparent)`;
    return element;
  }
}

/** Adds blame lines (lines of the base document). `nowSeconds` fixes the heatmap's clock in tests. */
export const addBlameLines = StateEffect.define<{ lines: readonly GitBlameLine[]; labels: BlameLabels; nowSeconds?: number }>();
export const clearBlameLines = StateEffect.define<null>();

interface BlameState {
  /** Loaded blame lines by base-document line. */
  lines: Map<number, GitBlameLine>;
  markers: RangeSet<GutterMarker>;
}

/**
 * Markers for every loaded line: the short commit and author, tinted by how recent the change is
 * (the heatmap), with the full detail and the author's share and commit velocity over the loaded
 * lines as the tooltip (specs/file-editor.md, "Git gutters").
 */
function buildBlameMarkers(state: EditorState, lines: Map<number, GitBlameLine>, labels: BlameLabels, nowSeconds: number): RangeSet<GutterMarker> {
  const authors = new Map(summarizeBlameAuthors(lines.values()).map((summary) => [summary.author, summary]));
  const ranges: Array<Range<GutterMarker>> = [];
  for (const line of [...lines.values()].sort((left, right) => left.line - right.line)) {
    const position = mapBaseLineStart(state, line.line);
    if (position === null) continue;
    const author = line.isUncommitted ? undefined : authors.get(line.author);
    const detail = [formatBlameDetail(line, labels), author ? formatBlameAuthorVelocity(author, lines.size) : ""].filter(Boolean).join("\n");
    ranges.push(new BlameMarker(formatBlameGutterLabel(line, labels), detail, blameAgeLevel(line, nowSeconds)).range(position));
  }
  return RangeSet.of(ranges, true);
}

export const blameStateField = StateField.define<BlameState>({
  create: () => ({ lines: new Map(), markers: RangeSet.empty }),
  update(value, transaction) {
    let next = transaction.docChanged ? { ...value, markers: value.markers.map(transaction.changes) } : value;
    for (const effect of transaction.effects) {
      if (effect.is(clearBlameLines)) next = { lines: new Map(), markers: RangeSet.empty };
      if (effect.is(addBlameLines)) {
        const lines = new Map(next.lines);
        for (const line of effect.value.lines) lines.set(line.line, line);
        const now = effect.value.nowSeconds ?? Math.floor(Date.now() / 1000);
        next = { lines, markers: buildBlameMarkers(transaction.state, lines, effect.value.labels, now) };
      }
    }
    return next;
  },
});

export function blameMarkers(state: EditorState): RangeSet<GutterMarker> {
  return state.field(blameStateField).markers;
}

/** Lines (1-based) of the base document shown in the viewport. */
export function visibleBaseLines(view: EditorView): { startLine: number; endLine: number } {
  const { base, changes } = view.state.field(baseDocumentField);
  const toBase = changes.invertedDesc;
  const from = Math.min(base.length, toBase.mapPos(view.viewport.from, -1));
  const to = Math.min(base.length, toBase.mapPos(view.viewport.to, 1));
  return { startLine: base.lineAt(from).number, endLine: base.lineAt(to).number };
}

export interface BlameGutterOptions {
  load(range: { startLine: number; endLine: number }): Promise<GitBlameResult>;
  labels: BlameLabels;
  onUnavailable(message: string): void;
}

export function blameGutter(options: BlameGutterOptions): Extension {
  const loader = ViewPlugin.fromClass(
    class {
      private readonly loaded = new Set<number>();
      private readonly requested = new Set<number>();
      private failed = false;
      private destroyed = false;
      private generation = 0;
      private base: unknown;

      constructor(readonly view: EditorView) {
        this.base = view.state.field(baseDocumentField).base;
        this.request();
      }

      update(update: ViewUpdate) {
        const base = update.state.field(baseDocumentField).base;
        const baseChanged = base !== this.base;
        if (baseChanged) {
          // A new version on disk: earlier blame no longer describes it.
          this.base = base;
          this.generation += 1;
          this.loaded.clear();
          this.requested.clear();
          this.failed = false;
          queueMicrotask(() => {
            if (!this.destroyed && this.view.dom.isConnected) {
              this.view.dispatch({ effects: clearBlameLines.of(null) });
            }
          });
        }
        if (update.viewportChanged || baseChanged || update.docChanged) this.request();
      }

      request() {
        if (this.failed || this.destroyed) return;
        const range = nextBlameRange(visibleBaseLines(this.view), this.loaded, this.requested);
        if (!range) return;
        for (let line = range.startLine; line <= range.endLine; line += 1) this.requested.add(line);
        const generation = this.generation;
        options
          .load(range)
          .then((result) => {
            if (this.destroyed || generation !== this.generation || !this.view.dom.isConnected) return;
            if (result.status !== "ok") {
              this.failed = true;
              options.onUnavailable(result.message);
              return;
            }
            for (const line of result.lines) this.loaded.add(line.line);
            this.view.dispatch({ effects: addBlameLines.of({ lines: result.lines, labels: options.labels }) });
            this.request();
          })
          .catch((error: unknown) => {
            if (this.destroyed || generation !== this.generation) return;
            this.failed = true;
            options.onUnavailable(error instanceof Error ? error.message : String(error));
          });
      }

      destroy() {
        this.destroyed = true;
        this.generation += 1;
      }
    },
  );
  return [
    blameStateField,
    loader,
    gutter({
      class: "cm-blame-gutter",
      markers: (view) => blameMarkers(view.state),
    }),
  ];
}
