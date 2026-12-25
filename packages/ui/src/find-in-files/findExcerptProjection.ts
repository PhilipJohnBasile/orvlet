// Derived excerpt offsets only. The existing file-editor store owns accepted full-file drafts.
import { ChangeSet, Text, type ChangeSpec } from "@codemirror/state";
import type { WorkspaceFindMatch } from "@orvlet/shared";

export interface ExcerptSource {
  key: string;
  path: string;
  text: string;
  matches: readonly WorkspaceFindMatch[];
  useSearchPositions: boolean;
}
export interface FindExcerpt {
  key: string;
  path: string;
  sourceFrom: number;
  sourceTo: number;
  sourceLine: number;
  from: number;
  to: number;
  fullDraft: boolean;
}
export interface ExcerptProjection {
  text: string;
  excerpts: FindExcerpt[];
  sourceTexts: Record<string, string>;
  marks: Array<{ from: number; to: number }>;
}

export function createExcerptProjection(sources: readonly ExcerptSource[]): ExcerptProjection {
  const projection: ExcerptProjection = { text: "", excerpts: [], sourceTexts: {}, marks: [] };
  for (const source of sources) {
    projection.sourceTexts[source.key] = source.text;
    const starts = [0];
    for (let i = 0; i < source.text.length; i += 1) if (source.text.charCodeAt(i) === 10) starts.push(i + 1);
    const lines = source.useSearchPositions ? [...new Set(source.matches.map((match) => match.line))].sort((a, b) => a - b) : [1];
    for (const line of lines) {
      const sourceFrom = source.useSearchPositions ? starts[line - 1] : 0;
      if (sourceFrom === undefined) continue;
      const sourceTo = source.useSearchPositions ? (starts[line] === undefined ? source.text.length : starts[line]! - 1) : source.text.length;
      if (projection.excerpts.length) projection.text += "\n";
      const from = projection.text.length;
      projection.text += source.text.slice(sourceFrom, sourceTo);
      projection.excerpts.push({ key: source.key, path: source.path, sourceFrom, sourceTo, sourceLine: line, from, to: projection.text.length, fullDraft: !source.useSearchPositions });
      if (!source.useSearchPositions) continue;
      for (const match of source.matches) {
        if (match.line !== line || match.column < 0 || match.length <= 0 || sourceFrom + match.column + match.length > sourceTo) continue;
        projection.marks.push({ from: from + match.column, to: from + match.column + match.length });
      }
    }
  }
  return projection;
}

/** Admit every change or none; separators and hidden source text are never editable. */
export function changeExcerptProjection(projection: ExcerptProjection, changes: ChangeSet): ExcerptProjection | null {
  const sourceEdits = new Map<string, ChangeSpec[]>();
  let valid = true;
  changes.iterChanges((from, to, _fromB, _toB, insert) => {
    const excerpt = projection.excerpts.find((candidate) => from >= candidate.from && to <= candidate.to);
    if (!excerpt) { valid = false; return; }
    const edits = sourceEdits.get(excerpt.key) ?? [];
    edits.push({ from: excerpt.sourceFrom + from - excerpt.from, to: excerpt.sourceFrom + to - excerpt.from, insert });
    sourceEdits.set(excerpt.key, edits);
  });
  if (!valid) return null;
  const sourceTexts = { ...projection.sourceTexts };
  const sourceChanges = new Map<string, ChangeSet>();
  const sourceDocuments = new Map<string, Text>();
  for (const [key, edits] of sourceEdits) {
    const original = sourceTexts[key]!;
    const change = ChangeSet.of(edits, original.length);
    sourceChanges.set(key, change);
    const document = change.apply(Text.of(original.split("\n")));
    sourceDocuments.set(key, document);
    sourceTexts[key] = document.toString();
  }
  return {
    text: changes.apply(Text.of(projection.text.split("\n"))).toString(),
    sourceTexts,
    excerpts: projection.excerpts.map((excerpt) => {
      const sourceChange = sourceChanges.get(excerpt.key);
      const sourceFrom = sourceChange?.mapPos(excerpt.sourceFrom, -1) ?? excerpt.sourceFrom;
      return {
        ...excerpt,
        from: changes.mapPos(excerpt.from, -1),
        to: changes.mapPos(excerpt.to, 1),
        sourceFrom,
        sourceLine: sourceDocuments.get(excerpt.key)?.lineAt(sourceFrom).number ?? excerpt.sourceLine,
        sourceTo: sourceChange?.mapPos(excerpt.sourceTo, 1) ?? excerpt.sourceTo,
      };
    }),
    marks: projection.marks.map((mark) => ({ from: changes.mapPos(mark.from, -1), to: changes.mapPos(mark.to, 1) })).filter((mark) => mark.to > mark.from),
  };
}
