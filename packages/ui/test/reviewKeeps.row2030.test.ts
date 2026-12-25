// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 2030 (specs/review-and-diff.md, "Keep triage"): the content key of a hunk, pruning, last hunk => viewed,
// un-keep => un-viewed, the "n of N reviewed" math, next-unreviewed order and the J / V key filter.
import assert from "node:assert/strict";
import test from "node:test";
import type { GitDiffHunk } from "@orvlet/shared";
import {
  computeHunkKeepKey,
  computeReviewProgress,
  decideKeepToggle,
  findNextUnreviewed,
  getReviewPaneShortcut,
  pruneKeptKeys,
  readReviewKeptMap,
  writeReviewKeptMap,
  type ReviewKeptMap,
} from "../src/GitPane/reviewKeeps.js";

function hunk(start: number, lines: [GitDiffHunk["lines"][number]["kind"], string][]): Pick<GitDiffHunk, "lines"> & { newStart: number } {
  return { newStart: start, lines: lines.map(([kind, text]) => ({ kind, text, noNewlineAtEnd: false })) };
}

test("row 2030: the key is stable across line shifts and context, changes on content edit, and is path scoped", async () => {
  const a = hunk(10, [["context", "ctx"], ["remove", "old"], ["add", "new"]]);
  const shifted = hunk(250, [["context", "other context"], ["context", "more"], ["remove", "old"], ["add", "new"]]);
  assert.equal(await computeHunkKeepKey("src/a.ts", a), await computeHunkKeepKey("src/a.ts", shifted));
  const edited = hunk(10, [["remove", "old"], ["add", "new!"]]);
  assert.notEqual(await computeHunkKeepKey("src/a.ts", a), await computeHunkKeepKey("src/a.ts", edited));
  assert.notEqual(await computeHunkKeepKey("src/a.ts", a), await computeHunkKeepKey("src/b.ts", a));
  const moved = hunk(10, [["remove", "new"], ["add", "old"]]);
  assert.notEqual(await computeHunkKeepKey("src/a.ts", a), await computeHunkKeepKey("src/a.ts", moved), "removed vs added are distinct");
  assert.match(await computeHunkKeepKey("src/a.ts", a), /^[0-9a-f]{64}$/);
});

test("row 2030: pruning drops keys of hunks that no longer exist and returns the same map when nothing changes", () => {
  const map: ReviewKeptMap = { "unstaged\u0000a.ts": { keys: ["k1", "k2"], markedAt: 1 }, "unstaged\u0000b.ts": { keys: ["x"], markedAt: 2 } };
  assert.equal(pruneKeptKeys(map, "unstaged\u0000a.ts", ["k1", "k2", "k3"]), map);
  const pruned = pruneKeptKeys(map, "unstaged\u0000a.ts", ["k2"]);
  assert.deepEqual(pruned["unstaged\u0000a.ts"]?.keys, ["k2"]);
  assert.deepEqual(pruned["unstaged\u0000b.ts"], map["unstaged\u0000b.ts"]);
  assert.equal("unstaged\u0000a.ts" in pruneKeptKeys(map, "unstaged\u0000a.ts", []), false);
  assert.equal(pruneKeptKeys(map, "missing", ["k"]), map);
});

test("row 2030: keeping the last un-kept hunk marks the file viewed; un-keeping a hunk of a viewed file un-views it", () => {
  const fileKey = "unstaged\u0000a.ts";
  const keys = ["h1", "h2"];
  const first = decideKeepToggle({ map: {}, fileKey, hunkKey: "h1", fileHunkKeys: keys, fileViewed: false, now: 1 });
  assert.deepEqual(first.kept[fileKey]?.keys, ["h1"]);
  assert.equal(first.viewed, null);
  const last = decideKeepToggle({ map: first.kept, fileKey, hunkKey: "h2", fileHunkKeys: keys, fileViewed: false, now: 2 });
  assert.deepEqual(last.kept[fileKey]?.keys, ["h1", "h2"]);
  assert.equal(last.viewed, true);
  const undo = decideKeepToggle({ map: last.kept, fileKey, hunkKey: "h2", fileHunkKeys: keys, fileViewed: true, now: 3 });
  assert.deepEqual(undo.kept[fileKey]?.keys, ["h1"]);
  assert.equal(undo.viewed, false);
  const undoOnly = decideKeepToggle({ map: first.kept, fileKey, hunkKey: "h1", fileHunkKeys: keys, fileViewed: false, now: 4 });
  assert.equal(fileKey in undoOnly.kept, false);
  assert.equal(undoOnly.viewed, null);
  // A stale kept key does not count towards "all kept".
  const stale = decideKeepToggle({ map: { [fileKey]: { keys: ["gone"], markedAt: 1 } }, fileKey, hunkKey: "h1", fileHunkKeys: keys, fileViewed: false, now: 5 });
  assert.equal(stale.viewed, null);
  assert.deepEqual(stale.kept[fileKey]?.keys, ["h1"]);
});

test("row 2030: counter math counts kept hunks plus every hunk of viewed files, and unloaded files as one", () => {
  const map: ReviewKeptMap = { f1: { keys: ["a", "stale"], markedAt: 1 } };
  const progress = computeReviewProgress(
    [
      { fileKey: "f1", hunkKeys: ["a", "b", "c"], viewed: false },
      { fileKey: "f2", hunkKeys: ["d", "e"], viewed: true },
      { fileKey: "f3", hunkKeys: null, viewed: false },
      { fileKey: "f4", hunkKeys: null, viewed: true },
    ],
    map,
  );
  assert.deepEqual(progress, { reviewed: 1 + 2 + 0 + 1, total: 3 + 2 + 1 + 1 });
  assert.deepEqual(computeReviewProgress([], {}), { reviewed: 0, total: 0 });
});

test("row 2030: next unreviewed walks scope order, skips kept and viewed, wraps, and is null when done", () => {
  const files = [
    { fileKey: "f1", path: "a", hunkKeys: ["a1", "a2"], viewed: false },
    { fileKey: "f2", path: "b", hunkKeys: ["b1"], viewed: true },
    { fileKey: "f3", path: "c", hunkKeys: ["c1", "c2"], viewed: false },
  ];
  const map: ReviewKeptMap = { f1: { keys: ["a1"], markedAt: 1 } };
  assert.deepEqual(findNextUnreviewed(files, map, null), { fileKey: "f1", path: "a", hunkKey: "a2" });
  assert.deepEqual(findNextUnreviewed(files, map, { fileKey: "f1", hunkKey: "a2" }), { fileKey: "f3", path: "c", hunkKey: "c1" });
  assert.deepEqual(findNextUnreviewed(files, map, { fileKey: "f3", hunkKey: "c2" }), { fileKey: "f1", path: "a", hunkKey: "a2" }, "wraps");
  assert.deepEqual(findNextUnreviewed(files, map, { fileKey: "f2", hunkKey: "b1" }), { fileKey: "f3", path: "c", hunkKey: "c1" });
  const done: ReviewKeptMap = { f1: { keys: ["a1", "a2"], markedAt: 1 }, f3: { keys: ["c1", "c2"], markedAt: 1 } };
  assert.equal(findNextUnreviewed(files, done, null), null);
});

test("row 2030: kept marks round-trip through guarded storage scoped by task key", () => {
  const store = new Map<string, string>();
  const storage = { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => void store.set(key, value) };
  writeReviewKeptMap(storage, "task:1", { f: { keys: ["k"], markedAt: 5 }, empty: { keys: [], markedAt: 6 } });
  assert.deepEqual(readReviewKeptMap(storage, "task:1"), { f: { keys: ["k"], markedAt: 5 } });
  assert.deepEqual(readReviewKeptMap(storage, "task:2"), {});
  store.set("orvlet-review-kept:task:3", "not json");
  assert.deepEqual(readReviewKeptMap(storage, "task:3"), {});
  assert.deepEqual(readReviewKeptMap(null, "task:1"), {});
});

test("row 2030: J and V are recognised only without modifiers and outside text inputs", () => {
  const base = { metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, target: { tagName: "DIV" } };
  assert.equal(getReviewPaneShortcut({ ...base, key: "j" }), "nextUnreviewed");
  assert.equal(getReviewPaneShortcut({ ...base, key: "V" }), "toggleViewed");
  assert.equal(getReviewPaneShortcut({ ...base, key: "x" }), null);
  assert.equal(getReviewPaneShortcut({ ...base, key: "j", metaKey: true }), null);
  assert.equal(getReviewPaneShortcut({ ...base, key: "j", ctrlKey: true }), null);
  assert.equal(getReviewPaneShortcut({ ...base, key: "j", defaultPrevented: true }), null);
  for (const tagName of ["INPUT", "TEXTAREA", "SELECT"]) {
    assert.equal(getReviewPaneShortcut({ ...base, key: "j", target: { tagName } }), null);
  }
  assert.equal(getReviewPaneShortcut({ ...base, key: "v", target: { tagName: "DIV", isContentEditable: true } }), null);
});
