import assert from "node:assert/strict";
import test from "node:test";
import { normalizeAppearancePreferences } from "@orvlet/shared/appearance-preferences";
import type { GitWorktreeEntry } from "@orvlet/shared";
import { buildWorktreeSegment } from "../src/location-strip/worktreeSegmentModel.js";

const entry = (over: Partial<GitWorktreeEntry>): GitWorktreeEntry =>
  ({ path: "/r", head: null, branch: "main", isMain: true, isBare: false, isDetached: false, locked: false, prunable: false, isManaged: false, isCurrent: false, isDirty: null, metadata: null, ...over }) as GitWorktreeEntry;

test("the worktree preference defaults to automatic and keeps only valid values", () => {
  assert.equal(normalizeAppearancePreferences(undefined).worktreeList, "automatic");
  assert.equal(normalizeAppearancePreferences({ worktreeList: "always" }).worktreeList, "always");
  assert.equal(normalizeAppearancePreferences({ worktreeList: "sometimes" }).worktreeList, "automatic");
});

test("the segment names the current worktree and counts the rest", () => {
  const view = buildWorktreeSegment([
    entry({ path: "/r", branch: "main" }),
    entry({ path: "/r-wt/login", branch: "feature/login", isCurrent: true }),
    entry({ path: "/r-wt/old", branch: "old", prunable: true }),
    entry({ path: "/r.git", branch: null, isBare: true }),
  ]);
  assert.equal(view?.current, "feature/login");
  assert.equal(view?.currentPath, "/r-wt/login");
  assert.equal(view?.count, "3 worktrees");
  assert.deepEqual(view?.rows.map((row) => [row.label, row.canOpen]), [["main", true], ["feature/login", false], ["old", false]]);
});

test("a repository with one worktree shows no count, and an empty list shows no segment", () => {
  assert.equal(buildWorktreeSegment([entry({ isCurrent: true })])?.count, null);
  assert.equal(buildWorktreeSegment([]), null);
});

test("a detached worktree is named by its folder", () => {
  const view = buildWorktreeSegment([entry({ path: "/r-wt/scratch", branch: null, isDetached: true, isCurrent: true })]);
  assert.equal(view?.current, "scratch");
});
