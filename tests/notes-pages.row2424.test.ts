// Run with: node --import tsx --test tests/notes-pages.row2424.test.ts
// Row 2424: notes with pages and subpages (pure rules).
import assert from "node:assert/strict";
import test from "node:test";
import {
  NOTES_MAX_DEPTH, addPage, countPages, emptyNotesTree, exportNotesMarkdown, findPage, movePage, parseNotesTree, removePage, updatePage,
} from "../packages/shared/src/notesPages.ts";

const T = "2026-10-31T00:00:00.000Z";
const build = () => {
  let tree = emptyNotesTree();
  tree = addPage(tree, { id: "a", title: "Alpha", body: "alpha body", now: T });
  tree = addPage(tree, { id: "b", title: "Beta", now: T });
  tree = addPage(tree, { id: "a1", title: "Alpha one", parentId: "a", body: "inner", now: T });
  tree = addPage(tree, { id: "a2", title: "Alpha two", parentId: "a", now: T });
  return tree;
};

test("pages and subpages are added, renamed and removed; the input tree is never changed", () => {
  const tree = build();
  assert.equal(countPages(tree.pages), 4);
  assert.deepEqual(tree.pages.map((page) => page.id), ["a", "b"]);
  assert.deepEqual(findPage(tree.pages, "a")?.children.map((page) => page.id), ["a1", "a2"]);
  const renamed = updatePage(tree, "a1", { title: "  Renamed ", body: "new" }, "2026-11-01T00:00:00.000Z");
  assert.equal(findPage(renamed.pages, "a1")?.title, "Renamed");
  assert.equal(findPage(renamed.pages, "a1")?.updatedAt, "2026-11-01T00:00:00.000Z");
  assert.equal(findPage(tree.pages, "a1")?.title, "Alpha one", "the old tree is untouched");
  assert.equal(countPages(removePage(tree, "a").pages), 1, "removing a page removes its subpages");
  assert.throws(() => addPage(tree, { id: "a", title: "Dup", now: T }), /already used/u);
  assert.throws(() => addPage(tree, { id: "z", title: " ", now: T }), /title/u);
  assert.throws(() => addPage(tree, { id: "z", title: "Z", parentId: "nope", now: T }), /parent/u);
});

test("pages move and reorder, never into themselves, never past the depth limit", () => {
  const tree = build();
  assert.deepEqual(movePage(tree, "b", null, 0).pages.map((page) => page.id), ["b", "a"], "reorder at the top level");
  const under = movePage(tree, "b", "a", 1);
  assert.deepEqual(findPage(under.pages, "a")?.children.map((page) => page.id), ["a1", "b", "a2"]);
  assert.deepEqual(movePage(tree, "a2", null).pages.map((page) => page.id), ["a", "b", "a2"], "a subpage can be promoted");
  assert.throws(() => movePage(tree, "a", "a1"), /itself or its own/u);
  assert.throws(() => movePage(tree, "a", "a"), /itself or its own/u);
  let deep = emptyNotesTree();
  let parent: string | null = null;
  for (let level = 1; level <= NOTES_MAX_DEPTH; level += 1) {
    deep = addPage(deep, { id: `d${level}`, title: `Level ${level}`, parentId: parent, now: T });
    parent = `d${level}`;
  }
  assert.throws(() => addPage(deep, { id: "too-deep", title: "x", parentId: parent, now: T }), /levels deep/u);
  const withExtra = addPage(deep, { id: "x", title: "x", now: T });
  assert.throws(() => movePage(withExtra, "x", parent), /levels deep/u);
});

test("export is one Markdown document with heading levels from depth", () => {
  assert.equal(
    exportNotesMarkdown(build().pages),
    "# Alpha\n\nalpha body\n\n## Alpha one\n\ninner\n\n## Alpha two\n\n# Beta",
  );
});

test("a stored tree keeps good pages, drops bad ones with their subpages and repeated ids", () => {
  const good = build();
  const stored = JSON.parse(JSON.stringify(good));
  stored.pages[0].children.push({ id: "a1", title: "Repeat", body: "", createdAt: T, updatedAt: T, children: [] });
  stored.pages.push({ id: "bad", title: "", body: "", createdAt: T, updatedAt: T, children: [{ id: "inner", title: "I", body: "", createdAt: T, updatedAt: T, children: [] }] });
  const parsed = parseNotesTree(stored);
  assert.deepEqual(parsed?.pages.map((page) => page.id), ["a", "b"]);
  assert.equal(countPages(parsed?.pages ?? []), 4);
  assert.equal(parseNotesTree({ version: 2, pages: [] }), null);
  assert.equal(parseNotesTree("x"), null);
});
