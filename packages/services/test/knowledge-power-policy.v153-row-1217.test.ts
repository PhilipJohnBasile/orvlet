import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import type { OrvletEnginePower } from "@orvlet/shared/orvlet-engine";
import { createKnowledgeService } from "../src/knowledge/knowledgeService.js";
import { createKnowledgeStore } from "../src/knowledge/knowledgeStore.js";

const quietPolicy = {
  mode: "quiet" as const,
  dutyCycle: 0.5,
  backgroundPaused: true,
  reasons: ["quiet"],
  conditions: { thermalState: 0, lowPowerMode: false, powerSource: "ac" as const },
};

async function fixture(t: test.TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-knowledge-power-row1217-"));
  const source = join(dir, "watched");
  await mkdir(source);
  const watchedFile = join(source, "note.md");
  await writeFile(watchedFile, "Initial snapshot");
  const store = createKnowledgeStore(join(dir, "data"));
  let changed: (() => void) | undefined;
  let onPowerPolicy: ((policy: OrvletEnginePower | undefined) => void) | undefined;
  const service = createKnowledgeService({
    store,
    credentials: { load: async () => null, save: async () => {}, delete: async () => {} },
    fetch: (async () => { throw new Error("Unexpected network"); }) as typeof fetch,
    resolvePdfExtractor: async () => undefined,
    subscribePowerPolicy: (listener) => { onPowerPolicy = listener; listener(undefined); return () => { onPowerPolicy = undefined; }; },
    startSourceWatch: (_path, onChange) => { changed = onChange; return { close() {} }; },
  });
  const workspace = { workspacePath: dir, workspaceIdentity: "workspace:power-row1217" };
  const collection = await service.createCollection({ workspace, name: "Power", description: "", scope: "workspace" });
  await service.addSources({ id: collection.id, paths: [source] });
  await service.whenIdle();
  await service.setSourceWatch({ workspace, id: collection.id, path: source, enabled: true });
  await service.whenIdle();
  t.after(async () => { service.disposeAll(); await service.whenIdle(); await rm(dir, { recursive: true, force: true }); });
  return { service, store, collection, watchedFile, change: () => changed?.(), applyPowerPolicy: (policy: OrvletEnginePower | undefined) => onPowerPolicy?.(policy) };
}

test("power-paused watch refresh stays pending and catches up after policy clears", async (t) => {
  const f = await fixture(t);
  const before = await f.store.readIndex(f.collection.id);
  assert.ok(before);
  f.applyPowerPolicy(quietPolicy);
  await writeFile(f.watchedFile, "Updated while power paused");
  f.change();
  await delay(150);
  assert.deepEqual(await f.store.readIndex(f.collection.id), before, "watch work ran during the power pause");

  f.applyPowerPolicy(undefined);
  await f.service.whenIdle();
  const after = await f.store.readIndex(f.collection.id);
  assert.ok(after?.files.some((file) => file.chunks.some((chunk) => chunk.text.includes("Updated while power paused"))));
});

test("manual reindex remains foreground while watch refreshes are power-paused", async (t) => {
  const f = await fixture(t);
  f.applyPowerPolicy(quietPolicy);
  await writeFile(f.watchedFile, "User requested reindex while paused");
  f.change();
  await f.service.reindex({ id: f.collection.id });
  // Deferred watch work keeps whenIdle pending; observe the foreground result directly.
  await assertSnapshotContains(f.store, f.collection.id, "User requested reindex while paused");
  f.applyPowerPolicy(undefined);
  await f.service.whenIdle();
  await assertSnapshotContains(f.store, f.collection.id, "User requested reindex while paused");
  assert.equal(await readFile(f.watchedFile, "utf8"), "User requested reindex while paused");
});

async function assertSnapshotContains(store: ReturnType<typeof createKnowledgeStore>, id: string, text: string) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const snapshot = await store.readIndex(id);
    if (snapshot?.files.some((file) => file.chunks.some((chunk) => chunk.text.includes(text)))) return;
    await delay(20);
  }
  assert.fail("Expected the requested index snapshot to be published");
}
