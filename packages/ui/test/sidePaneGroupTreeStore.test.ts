// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/sidePaneGroupTreeStore.test.ts
// specs/side-pane-layout.md, "Cold restore of explicit group trees": stored trees are validated,
// keyed per window and per workspace-and-owner scope, removed when a scope merges back to one group
// and bounded to the 32 most recently used scopes.
import assert from "node:assert/strict";
import test from "node:test";
import {
  MAX_STORED_SIDE_PANE_GROUP_TREES,
  readStoredSidePaneGroupTree,
  sanitizeStoredSidePaneGroupTree,
  sidePaneGroupTreeScopeKey,
  sidePaneGroupTreeStorageKey,
  storedSidePaneGroupTreeWrite,
  writeStoredSidePaneGroupTree,
} from "../src/lib/sidePaneGroupTreeStore.js";
import type { SidePaneGroupNode } from "../src/lib/sidePaneGroupTree.js";

function fakeStorage() {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
    removeItem: (key: string) => void map.delete(key),
  };
}

const leaf = (region: "upper" | "lower" | "third" | "fourth"): SidePaneGroupNode => ({
  type: "leaf",
  region,
});
const grid: SidePaneGroupNode = {
  type: "split",
  id: "side-split-1",
  direction: "horizontal",
  ratio: 0.6,
  first: { type: "split", id: "side-split-2", direction: "vertical", ratio: 0.3, first: leaf("upper"), second: leaf("third") },
  second: leaf("lower"),
};
const scope = { workspaceKey: "/Users/me/project", ownerTaskId: "task-1" };
const tree = { target: "third" as const, root: grid, tabRegions: { a: "upper" as const }, activeTabIds: { upper: "a" } };

test("scope keys need a workspace and an owner; window keys separate windows", () => {
  assert.equal(sidePaneGroupTreeScopeKey(scope), "/Users/me/project\ntask-1");
  assert.equal(sidePaneGroupTreeScopeKey({ workspaceKey: "/w", ownerTaskId: null }), null);
  assert.equal(sidePaneGroupTreeScopeKey({ workspaceKey: null, ownerTaskId: "t" }), null);
  assert.equal(sidePaneGroupTreeStorageKey(null), "orvlet-side-pane-group-trees:v1:main");
  assert.equal(
    sidePaneGroupTreeStorageKey("main:abc"),
    "orvlet-side-pane-group-trees:v1:main%3Aabc",
  );
});

test("a written tree round-trips for its own window and scope only", () => {
  const storage = fakeStorage();
  writeStoredSidePaneGroupTree(null, scope, tree, storage, 100);
  assert.deepEqual(readStoredSidePaneGroupTree(null, scope, storage), tree);
  // Another owner on the same path and another window see nothing.
  assert.equal(readStoredSidePaneGroupTree(null, { ...scope, ownerTaskId: "task-2" }, storage), null);
  assert.equal(readStoredSidePaneGroupTree("main:other", scope, storage), null);
  // A second window's write lands under its own key and leaves the first window's record alone.
  const before = storage.map.get(sidePaneGroupTreeStorageKey(null));
  writeStoredSidePaneGroupTree("main:other", scope, { ...tree, target: "upper" }, storage, 200);
  assert.equal(storage.map.get(sidePaneGroupTreeStorageKey(null)), before);
  assert.equal(readStoredSidePaneGroupTree("main:other", scope, storage)?.target, "upper");
});

test("merging back to one group removes the scope's entry and an empty record", () => {
  const storage = fakeStorage();
  writeStoredSidePaneGroupTree(null, scope, tree, storage, 100);
  writeStoredSidePaneGroupTree(null, scope, null, storage, 101);
  assert.equal(readStoredSidePaneGroupTree(null, scope, storage), null);
  assert.equal(storage.map.has(sidePaneGroupTreeStorageKey(null)), false);
});

test("unusable stored trees are rejected and ratios are clamped", () => {
  assert.equal(sanitizeStoredSidePaneGroupTree(null), null);
  assert.equal(sanitizeStoredSidePaneGroupTree({ root: leaf("upper") }), null);
  // Duplicate regions, duplicate split ids and a bad direction each reject the tree.
  const dup = { ...grid, second: leaf("upper") };
  assert.equal(sanitizeStoredSidePaneGroupTree({ root: dup }), null);
  const dupId = { ...grid, first: { ...(grid as { first: SidePaneGroupNode }).first, id: "side-split-1" } };
  assert.equal(sanitizeStoredSidePaneGroupTree({ root: dupId }), null);
  assert.equal(sanitizeStoredSidePaneGroupTree({ root: { ...grid, direction: "diagonal" } }), null);
  const clamped = sanitizeStoredSidePaneGroupTree({
    root: { ...grid, ratio: 0.95 },
    target: "fourth",
    tabRegions: { a: "fourth", b: "lower", c: 3 },
    activeTabIds: { fourth: "a", lower: "b", upper: 7 },
  });
  assert.ok(clamped && clamped.root.type === "split");
  assert.equal(clamped.root.ratio, 0.8);
  // A target outside the tree falls back to the first group; mappings to missing regions drop.
  assert.equal(clamped.target, "upper");
  assert.deepEqual(clamped.tabRegions, { b: "lower" });
  assert.deepEqual(clamped.activeTabIds, { lower: "b" });
});

test("corrupt storage reads as nothing and a write failure leaves the live layout alone", () => {
  const storage = fakeStorage();
  storage.map.set(sidePaneGroupTreeStorageKey(null), "{not json");
  assert.equal(readStoredSidePaneGroupTree(null, scope, storage), null);
  const failing = {
    getItem: () => null,
    setItem: () => {
      throw new Error("quota");
    },
  };
  assert.doesNotThrow(() => writeStoredSidePaneGroupTree(null, scope, tree, failing, 1));
});

test("a commit stores its split's tree, merges only for its own scope and never erases another scope", () => {
  const split = { ...scope, target: "lower" as const, root: grid };
  // A changed split stores the tree of the scope the split itself names.
  assert.deepEqual(storedSidePaneGroupTreeWrite(null, split, scope), {
    kind: "set",
    scope: split,
    tree: { target: "lower", root: grid, tabRegions: {}, activeTabIds: {} },
  });
  // An unchanged split writes nothing.
  assert.equal(storedSidePaneGroupTreeWrite(split, split, scope), null);
  // Losing the split in a commit for its own scope is the explicit merge and removes the entry.
  assert.deepEqual(storedSidePaneGroupTreeWrite(split, null, scope), { kind: "remove", scope: split });
  // The same loss in a commit for another task or another workspace (a switch, remote
  // disconnect/reconnect churn) writes nothing and keeps the stored geometry.
  assert.equal(storedSidePaneGroupTreeWrite(split, null, { ...scope, ownerTaskId: "task-2" }), null);
  assert.equal(storedSidePaneGroupTreeWrite(split, null, { ...scope, workspaceKey: "remote:ssh:h:1:u:/w" }), null);
  assert.equal(storedSidePaneGroupTreeWrite(split, null, { workspaceKey: scope.workspaceKey, ownerTaskId: null }), null);
  // A new split for another scope still stores that scope's tree.
  const other = { workspaceKey: "remote:ssh:h:1:u:/w", ownerTaskId: "task-9", target: "upper" as const, root: grid };
  assert.equal(storedSidePaneGroupTreeWrite(split, other, scope)?.kind, "set");
});

test("only the most recently used scopes are kept and a rewrite of the same tree is a no-op", () => {
  const storage = fakeStorage();
  for (let index = 0; index < MAX_STORED_SIDE_PANE_GROUP_TREES + 3; index += 1) {
    writeStoredSidePaneGroupTree(null, { ...scope, ownerTaskId: `task-${index}` }, tree, storage, index);
  }
  assert.equal(readStoredSidePaneGroupTree(null, { ...scope, ownerTaskId: "task-0" }, storage), null);
  assert.equal(readStoredSidePaneGroupTree(null, { ...scope, ownerTaskId: "task-2" }, storage), null);
  assert.deepEqual(readStoredSidePaneGroupTree(null, { ...scope, ownerTaskId: "task-3" }, storage), tree);
  const serialized = storage.map.get(sidePaneGroupTreeStorageKey(null));
  writeStoredSidePaneGroupTree(null, { ...scope, ownerTaskId: "task-3" }, tree, storage, 999);
  assert.equal(storage.map.get(sidePaneGroupTreeStorageKey(null)), serialized);
});
