import assert from "node:assert/strict";
import test from "node:test";
import { ChangeSet, Text } from "@codemirror/state";
import type { WorkspaceFindMatch } from "@orvlet/shared";
import { createExcerptProjection, changeExcerptProjection } from "../src/find-in-files/findExcerptProjection.js";
const match = (line: number, column: number): WorkspaceFindMatch => ({ line, column, length: 2, lineText: "", previewColumn: column, matchText: "XX", captures: [] });

test("UTF-16 Host locations, multiple hits per line, hidden text, offset shifts and separator admission", () => {
  const a = "unseen\n😀XX XX\nunseen middle\nXX\nunseen tail\n";
  const b = "hidden\nXX\n";
  const original = createExcerptProjection([
    { key: "a", path: "a.ts", text: a, useSearchPositions: true, matches: [match(2, 2), match(2, 5), match(4, 0)] },
    { key: "b", path: "b.ts", text: b, useSearchPositions: true, matches: [match(2, 0)] },
  ]);
  assert.equal(original.text, "😀XX XX\nXX\nXX");
  assert.equal(original.excerpts.length, 3);
  assert.deepEqual(original.marks, [{ from: 2, to: 4 }, { from: 5, to: 7 }, { from: 8, to: 10 }, { from: 11, to: 13 }]);
  const change = ChangeSet.of([{ from: 2, to: 4, insert: "long\ntext" }, { from: 11, to: 13, insert: "B" }], original.text.length);
  const edited = changeExcerptProjection(original, change)!;
  assert.equal(edited.sourceTexts.a, a.replace("XX", "long\ntext"));
  assert.equal(edited.sourceTexts.b, b.replace("XX", "B"));
  for (const excerpt of edited.excerpts) assert.equal(edited.text.slice(excerpt.from, excerpt.to), edited.sourceTexts[excerpt.key]!.slice(excerpt.sourceFrom, excerpt.sourceTo));
  assert.equal(edited.excerpts[0]!.sourceLine, 2);
  assert.equal(edited.excerpts[1]!.sourceLine, 5, "a later header follows inserted source lines");
  assert.equal(edited.excerpts[2]!.sourceLine, 2);
  const later = edited.excerpts[1]!;
  const shifted = changeExcerptProjection(edited, ChangeSet.of({ from: later.from, to: later.to, insert: "shifted" }, edited.text.length))!;
  assert.equal(shifted.sourceTexts.a, a.replace("XX", "long\ntext").replace("\nXX\n", "\nshifted\n"));
  const restored = changeExcerptProjection(edited, change.invert(Text.of(original.text.split("\n"))))!;
  assert.deepEqual(restored.sourceTexts, original.sourceTexts, "the inverse transaction restores both complete sources");
  assert.equal(restored.text, original.text);
  const separator = edited.excerpts[0]!.to;
  assert.equal(changeExcerptProjection(edited, ChangeSet.of([{ from: 0, insert: "valid alone" }, { from: separator, to: separator + 1 }], edited.text.length)), null);
});
