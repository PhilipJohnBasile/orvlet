// Run with: node --import tsx --test packages/services/test/notesService.row2424.test.ts
// Row 2424: the notes store on disk (real files).
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { NotesService } from "../src/notes/notesService.js";

const dir = mkdtempSync(join(tmpdir(), "orvlet-notes-"));
after(() => rmSync(dir, { recursive: true, force: true }));

test("pages persist across service instances, with a private file", async () => {
  const path = join(dir, "notes.json");
  const first = new NotesService(path);
  const a = await first.addPage({ title: "Plan", body: "top" });
  const b = await first.addPage({ title: "Step one", parentId: a.id, body: "do it" });
  await first.updatePage(b.id, { title: "Step 1" });
  const again = new NotesService(path);
  const tree = await again.getTree();
  assert.equal(tree.pages[0]?.children[0]?.title, "Step 1");
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(await again.exportMarkdown(), "# Plan\n\ntop\n\n## Step 1\n\ndo it");
  await again.movePage(b.id, null, 0);
  assert.deepEqual((await again.getTree()).pages.map((page) => page.title), ["Step 1", "Plan"]);
});

test("a rule that fails leaves the file as it was", async () => {
  const path = join(dir, "notes2.json");
  const service = new NotesService(path);
  const a = await service.addPage({ title: "A" });
  const child = await service.addPage({ title: "B", parentId: a.id });
  const before = readFileSync(path, "utf8");
  await assert.rejects(service.movePage(a.id, child.id), /itself or its own/u);
  await assert.rejects(service.addPage({ title: "x", parentId: "missing" }), /parent/u);
  assert.equal(readFileSync(path, "utf8"), before);
  assert.equal((await service.removePage(a.id)).pages.length, 0);
});
