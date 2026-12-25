// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/reviewModes.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyReviewFile,
  readReviewMode,
  reviewModeShortcut,
  shouldOfferOneFileHint,
  stepReviewFile,
  writeReviewMode,
} from "../src/GitPane/reviewModes.js";

test("large and generated files open collapsed and huge diffs wait for Show anyway", () => {
  assert.equal(classifyReviewFile({ path: "a.ts", added: 200, removed: 200 }), "none");
  assert.equal(classifyReviewFile({ path: "a.ts", added: 401, removed: 0 }), "collapsed");
  assert.equal(classifyReviewFile({ path: "pnpm-lock.yaml", added: 3, removed: 1 }), "collapsed");
  assert.equal(classifyReviewFile({ path: "x/y.generated.ts", added: 1, removed: 1 }), "collapsed");
  assert.equal(classifyReviewFile({ path: "a.ts", added: 2000, removed: 1 }), "tooExpensive");
  assert.equal(classifyReviewFile({ path: "a.ts", added: 1000, removed: 1000 }), "collapsed");
});

test("the many-files hint needs more than 50 files, stacked mode and no dismissal", () => {
  assert.equal(shouldOfferOneFileHint(51, "stacked", false), true);
  assert.equal(shouldOfferOneFileHint(50, "stacked", false), false);
  assert.equal(shouldOfferOneFileHint(80, "one", false), false);
  assert.equal(shouldOfferOneFileHint(80, "stacked", true), false);
});

test("stepping clamps at both ends and starts at the first file", () => {
  const paths = ["a", "b", "c"];
  assert.equal(stepReviewFile(paths, "a", 1), "b");
  assert.equal(stepReviewFile(paths, "c", 1), "c");
  assert.equal(stepReviewFile(paths, "a", -1), "a");
  assert.equal(stepReviewFile(paths, null, 1), "a");
  assert.equal(stepReviewFile([], "a", 1), null);
});

test("n, N, Alt+Down and Alt+Up step; typing in a field does not", () => {
  const base = { altKey: false, ctrlKey: false, metaKey: false, target: { tagName: "DIV" } };
  assert.equal(reviewModeShortcut({ ...base, key: "n" }), "next");
  assert.equal(reviewModeShortcut({ ...base, key: "N" }), "previous");
  assert.equal(reviewModeShortcut({ ...base, key: "ArrowDown", altKey: true }), "next");
  assert.equal(reviewModeShortcut({ ...base, key: "ArrowUp", altKey: true }), "previous");
  assert.equal(reviewModeShortcut({ ...base, key: "n", target: { tagName: "TEXTAREA" } }), null);
  assert.equal(reviewModeShortcut({ ...base, key: "n", metaKey: true }), null);
});

test("the chosen mode is remembered and a broken store reads as stacked", () => {
  const map = new Map<string, string>();
  const store = { getItem: (key: string) => map.get(key) ?? null, setItem: (key: string, value: string) => void map.set(key, value) };
  assert.equal(readReviewMode(store), "stacked");
  writeReviewMode(store, "one");
  assert.equal(readReviewMode(store), "one");
  assert.equal(readReviewMode({ getItem: () => { throw new Error("blocked"); } }), "stacked");
});
