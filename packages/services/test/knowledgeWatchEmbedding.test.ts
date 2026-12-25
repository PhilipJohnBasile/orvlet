import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, rm, stat, utimes } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { createKnowledgeService } from "../src/knowledge/knowledgeService.js";
import { createKnowledgeStore, decodeVector } from "../src/knowledge/knowledgeStore.js";

async function fixture(t: test.TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-watch-embedding-"));
  const paths = [join(dir, "authorized.txt"), join(dir, "keyword.txt"), join(dir, "manual.txt")];
  await Promise.all(paths.map((path) => writeFile(path, "alpha-old")));
  const timestamp = 1_790_000_000;
  await Promise.all(paths.map((path) => utimes(path, timestamp, timestamp)));
  const calls: { identity: string; texts: readonly string[] }[] = [];
  const events = new Map<string, () => void>();
  let failure = false;
  let duringEmbed: (() => Promise<void>) | undefined;
  const store = createKnowledgeStore(join(dir, "data"));
  const service = createKnowledgeService({ store,
    credentials: { load: async () => null, save: async () => {}, delete: async () => {} },
    fetch: (async () => { throw new Error("No network"); }) as typeof fetch,
    resolvePdfExtractor: async () => undefined,
    startSourceWatch: (source, changed) => { events.set(source.path, changed); return { close() { events.delete(source.path); } }; },
    createEmbedder: (config) => ({ identity: `fixture|${config.model}`, async embed(texts) {
      calls.push({ identity: `fixture|${config.model}`, texts: [...texts] });
      await duringEmbed?.();
      if (failure) throw new Error("Provider unavailable");
      return texts.map((text) => new Float32Array([text.includes("bravo-new") ? 9 : 1, 2]));
    } }),
  });
  t.after(async () => { service.disposeAll(); await service.whenIdle(); await rm(dir, { recursive: true, force: true }); });
  const workspace = { workspacePath: dir };
  const collection = await service.createCollection({ workspace, name: "Embedding consent", description: "", scope: "workspace" });
  await service.setEmbeddingConfig({ config: { baseUrl: "http://localhost:9999", model: "one" } });
  await service.addSources({ id: collection.id, paths }); await service.whenIdle();
  const watch = (path: string, embeddingIdentity?: string | null) => service.setSourceWatch({ workspace, id: collection.id, path, enabled: true, ...(embeddingIdentity !== undefined ? { embeddingIdentity } : {}) });
  const index = async () => (await store.readIndex(collection.id))!;
  const view = async () => (await service.listCollections({ workspace })).collections[0]!;
  return { dir, paths, store, service, workspace, collection, watch, index, view, events, calls, timestamp,
    fail(value: boolean) { failure = value; },
    during(callback?: () => Promise<void>) { duringEmbed = callback; },
  };
}

test("explicit consent reembeds same-size/restored-mtime changes only for authorized watched sources", async (t) => {
  const f = await fixture(t);
  await f.watch(f.paths[0]!, "fixture|one"); await f.watch(f.paths[1]!); await f.service.whenIdle();
  f.calls.length = 0;
  const before = await f.index();
  const manualTime = (await f.view()).sources[2]!.lastRefreshedAt;
  await Promise.all(f.paths.map(async (path) => { await writeFile(path, "bravo-new"); await utimes(path, f.timestamp, f.timestamp); }));
  assert.equal((await stat(f.paths[0]!)).mtimeMs, before.files.find((file) => file.path === f.paths[0])!.mtimeMs);
  f.events.get(f.paths[0]!)!(); await f.service.whenIdle();
  const after = await f.index();
  const authorized = after.files.find((file) => file.path === f.paths[0])!;
  const keyword = after.files.find((file) => file.path === f.paths[1])!;
  const manual = after.files.find((file) => file.path === f.paths[2])!;
  assert.equal(authorized.chunks[0]!.text, "bravo-new");
  assert.deepEqual([...decodeVector(authorized.chunks[0]!.vector!)!], [9, 2]);
  assert.notEqual(authorized.sha256, before.files.find((file) => file.path === f.paths[0])!.sha256);
  assert.equal(keyword.chunks[0]!.text, "bravo-new"); assert.equal(keyword.chunks[0]!.vector, undefined);
  assert.equal(manual.chunks[0]!.text, "alpha-old");
  assert.equal(f.calls.length, 1); assert.equal(f.calls[0]!.texts.length, 1);
  assert.ok(f.calls[0]!.texts[0]!.startsWith("authorized.txt"));
  assert.equal((await f.view()).sources[2]!.lastRefreshedAt, manualTime);
  assert.ok((await f.view()).sources[0]!.lastRefreshedAt! > manualTime!);
  f.events.get(f.paths[0]!)!(); await f.service.whenIdle(); assert.equal(f.calls.length, 1, "identical hash retains vector");
});

test("automatic embedding failure retains full prior index and does not retry unchanged input", async (t) => {
  const f = await fixture(t);
  await f.watch(f.paths[0]!, "fixture|one"); await f.service.whenIdle();
  const before = await f.index(); f.calls.length = 0;
  f.fail(true); await writeFile(f.paths[0]!, "bravo-new"); f.events.get(f.paths[0]!)!();
  await f.service.whenIdle();
  assert.deepEqual(await f.index(), before);
  assert.match((await f.view()).error ?? "", /Automatic embeddings failed.*previous snapshot retained/);
  assert.equal(f.calls.length, 1);
  await delay(2_200); assert.equal(f.calls.length, 1);
  f.fail(false); await f.watch(f.paths[0]!); await f.service.whenIdle();
  assert.equal(f.calls.length, 2); assert.equal((await f.view()).state, "indexed");
});

test("provider changes and revocation during embedding fence batches/publication without new consent", async (t) => {
  const f = await fixture(t);
  await assert.rejects(f.watch(f.paths[0]!, "fixture|other"), /provider changed/);
  await f.watch(f.paths[0]!, "fixture|one"); await f.service.whenIdle();
  const before = await f.index(); f.calls.length = 0;
  await f.store.updateConfig((config) => { config.embedding = { baseUrl: "http://localhost:9998", model: "two" }; });
  await writeFile(f.paths[0]!, "bravo-new"); f.events.get(f.paths[0]!)!(); await f.service.whenIdle();
  assert.equal(f.calls.length, 0); assert.deepEqual(await f.index(), before);
  assert.match((await f.view()).error ?? "", /authorization changed/);
  await assert.rejects(f.watch(f.paths[0]!, "fixture|one"), /provider changed/);
  await f.watch(f.paths[0]!, "fixture|two"); await f.service.whenIdle();
  assert.equal(f.calls.length, 1); assert.equal(f.calls[0]!.identity, "fixture|two");
  const consented = await f.index();
  f.during(async () => { await f.store.updateConfig((config) => { delete config.collections[0]!.sources[0]!.watchEmbeddingIdentity; config.collections[0]!.sources[0]!.watchRevision!++; }); });
  await writeFile(f.paths[0]!, "Another changed passage"); f.events.get(f.paths[0]!)!(); await f.service.whenIdle();
  assert.deepEqual(await f.index(), consented);
  assert.match((await f.view()).error ?? "", /authorization changed/);
  assert.equal(await readFile(f.paths[0]!, "utf8"), "Another changed passage");
});

test("live encoder identity change refuses consented watch before engine inference", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-watch-engine-"));
  const path = join(dir, "source.txt"); await writeFile(path, "Initial text");
  let model = "encoder-a", calls = 0, changed = () => {};
  const store = createKnowledgeStore(join(dir, "data"));
  const service = createKnowledgeService({ store,
    credentials: { load: async () => null, save: async () => {}, delete: async () => {} }, fetch,
    resolvePdfExtractor: async () => undefined,
    startSourceWatch: (_source, event) => { changed = event; return { close() {} }; },
    orvletEngine: { chosenModel: async () => model, embed: async (texts) => { calls++; return { model, vectors: texts.map(() => [1, 2]), identity: `native:${model}` }; } },
  });
  t.after(async () => { service.disposeAll(); await service.whenIdle(); await rm(dir, { recursive: true, force: true }); });
  const workspace = { workspacePath: dir };
  const collection = await service.createCollection({ workspace, name: "Engine", description: "", scope: "workspace" });
  await service.setEmbeddingConfig({ config: { provider: "orvlet-engine" } });
  await service.addSources({ id: collection.id, paths: [path] }); await service.whenIdle();
  const identity = (await service.listCollections({ workspace })).embedding.identity!;
  await service.setSourceWatch({ workspace, id: collection.id, path, enabled: true, embeddingIdentity: identity }); await service.whenIdle();
  const before = await store.readIndex(collection.id), beforeCalls = calls;
  model = "encoder-b"; await writeFile(path, "Modified input"); changed(); await service.whenIdle();
  assert.equal(calls, beforeCalls); assert.deepEqual(await store.readIndex(collection.id), before);
  assert.match((await service.listCollections({ workspace })).collections[0]!.error ?? "", /authorization changed/);
});
