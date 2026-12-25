// Run with: cd packages/ui && pnpm exec tsx --test test/notesPane.row2424.test.tsx
// Row 2424: the notes pane's view rules and its hook over a fake Host service.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { INotesService } from "@orvlet/services";
import { addPage, emptyNotesTree, exportNotesMarkdown, movePage, removePage, updatePage, type NotesTree } from "@orvlet/shared/notes-pages";
import { flattenNotes, noteMoveTargets, planNoteStep } from "../src/notes/notesPaneModel.js";
import { useNotes, type UseNotes } from "../src/notes/useNotes.js";

const NOW = "2026-11-01T00:00:00.000Z";
let tree: NotesTree = emptyNotesTree();
for (const [id, title, parentId] of [["a", "A", null], ["b", "B", null], ["a1", "A1", "a"], ["a2", "A2", "a"], ["a1x", "A1x", "a1"]] as const) {
  tree = addPage(tree, { id, title, parentId, now: NOW });
}

test("rows follow depth and hide the children of collapsed pages", () => {
  assert.deepEqual(flattenNotes(tree.pages, new Set()).map((row) => `${row.depth}:${row.id}`), ["0:a", "1:a1", "2:a1x", "1:a2", "0:b"]);
  assert.deepEqual(flattenNotes(tree.pages, new Set(["a"])).map((row) => row.id), ["a", "b"]);
});

test("steps swap with siblings, indent under the page above and outdent after the parent", () => {
  assert.equal(planNoteStep(tree.pages, "a", "up"), null);
  assert.deepEqual(planNoteStep(tree.pages, "a", "down"), { parentId: null, position: 1 });
  assert.deepEqual(planNoteStep(tree.pages, "a2", "indent"), { parentId: "a1" });
  assert.equal(planNoteStep(tree.pages, "a1", "indent"), null);
  assert.deepEqual(planNoteStep(tree.pages, "a1x", "outdent"), { parentId: "a", position: 1 });
  assert.equal(planNoteStep(tree.pages, "a", "outdent"), null);
});

test("move targets leave out the page, its subpages and where it already is", () => {
  assert.deepEqual(noteMoveTargets(tree.pages, "a1").map((target) => target.id), [null, "a2", "b"]);
});

function fakeService(): INotesService {
  let current = tree;
  return {
    getTree: async () => current,
    addPage: async (params) => { current = addPage(current, { id: `n${exportNotesMarkdown(current.pages).length}`, title: params.title, parentId: params.parentId ?? null, now: NOW }); return { id: "new", tree: current }; },
    updatePage: async (params) => (current = updatePage(current, params.id, params, NOW)),
    removePage: async (params) => (current = removePage(current, params.id)),
    movePage: async (params) => (current = movePage(current, params.id, params.parentId, params.position)),
    exportMarkdown: async () => exportNotesMarkdown(current.pages),
  };
}

test("the hook keeps the tree the Host answered and shows a refused change without changing the tree", async () => {
  const document = testDom.window.document;
  const container = document.createElement("div");
  document.getElementById("root")!.appendChild(container);
  const root = createRoot(container);
  let latest!: UseNotes;
  const service = fakeService();
  function Probe() { latest = useNotes(service); return null; }
  await act(async () => root.render(<Probe />));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  assert.equal(latest.tree?.pages.length, 2);
  await act(async () => { assert.equal(await latest.move("a2", "a1"), true); });
  assert.deepEqual(latest.tree?.pages[0]?.children.map((page) => page.id), ["a1"]);
  await act(async () => { assert.equal(await latest.move("a", "a1x"), false); });
  assert.match(latest.error ?? "", /cannot move into itself/u);
  assert.equal(latest.tree?.pages.length, 2);
  await act(async () => { assert.equal(await latest.rename("b", "Bee"), true); });
  assert.equal(latest.tree?.pages[1]?.title, "Bee");
  assert.match((await latest.exportMarkdown()) ?? "", /^# A\n\n## A1/u);
  await act(async () => root.unmount());
});
