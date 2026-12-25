// Run with: node --import tsx --test packages/services/test/notesHostService.row2424.test.ts
// Row 2424: the typed Host service the notes pane calls: schema-checked params, the data-folder file, registration.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { ServiceChannels } from "@orvlet/shared";
import { INotesService } from "../src/notes/notesContract.js";
import { createNotesService } from "../src/notes/notesService.js";

const dir = mkdtempSync(join(tmpdir(), "orvlet-notes-host-"));
after(() => rmSync(dir, { recursive: true, force: true }));

test("the contract uses the notes channel and the Local Host registers the service on notes.json", () => {
  assert.equal(INotesService.channelName, ServiceChannels.Notes);
  const node = readFileSync(new URL("../src/node.ts", import.meta.url), "utf8");
  assert.match(node, /INotesService,\s*createNotesService\(join\(getOrvletDataRootDir\(\), "notes\.json"\)/u);
});

test("add, rename, move, reorder and export go through the typed service and persist", async () => {
  const path = join(dir, "notes.json");
  const service = createNotesService(path);
  const a = await service.addPage({ title: "Plan" });
  const b = await service.addPage({ title: "Step", parentId: a.id });
  const c = await service.addPage({ title: "Other" });
  await service.updatePage({ id: b.id, title: "Step 1", body: "do it" });
  await service.movePage({ id: b.id, parentId: c.id });
  await service.movePage({ id: c.id, parentId: null, position: 0 });
  const tree = await createNotesService(path).getTree();
  assert.deepEqual(tree.pages.map((page) => page.title), ["Other", "Plan"]);
  assert.equal(tree.pages[0]?.children[0]?.title, "Step 1");
  assert.equal(await service.exportMarkdown(), "# Other\n\n## Step 1\n\ndo it\n\n# Plan");
  await service.removePage({ id: c.id });
  assert.deepEqual((await service.getTree()).pages.map((page) => page.title), ["Plan"]);
});

test("malformed renderer calls are refused before the rules run", async () => {
  const service = createNotesService(join(dir, "notes-bad.json"));
  await assert.rejects(async () => service.addPage({ title: 5 } as never));
  await assert.rejects(async () => service.addPage({ title: "x", extra: true } as never));
  await assert.rejects(async () => service.movePage({ id: "a", parentId: "b", position: -1 }));
  await assert.rejects(async () => service.updatePage({ id: "", title: "x" }));
  await assert.rejects(async () => service.removePage({ id: "missing" }), /does not exist/u);
  assert.deepEqual((await service.getTree()).pages, []);
});
