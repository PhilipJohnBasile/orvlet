import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rename, readFile, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { createKnowledgeService, type CreateKnowledgeServiceOptions } from "../src/knowledge/knowledgeService.js";
import { createKnowledgeStore } from "../src/knowledge/knowledgeStore.js";
import type { StartKnowledgeSourceWatch } from "../src/knowledge/knowledgeSourceWatch.js";

async function fixture(t: test.TestContext, overrides: Partial<CreateKnowledgeServiceOptions> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-knowledge-watch-"));
  const source = join(dir, "source"), manual = join(dir, "manual.txt");
  await mkdir(source);
  await writeFile(join(source, "watched.txt"), "Initial watched text");
  await writeFile(manual, "Manual source stays unchanged until Reindex");
  const store = createKnowledgeStore(join(dir, "data"));
  const options: CreateKnowledgeServiceOptions = {
    store, credentials: { load: async () => null, save: async () => {}, delete: async () => {} },
    fetch: (async () => { throw new Error("Unexpected network"); }) as typeof fetch,
    resolvePdfExtractor: async () => undefined, ...overrides,
  };
  const service = createKnowledgeService(options);
  const workspace = { workspacePath: dir, workspaceIdentity: "workspace:watch-owner" };
  const collection = await service.createCollection({ workspace, name: "Watch", description: "", scope: "workspace" });
  await service.addSources({ id: collection.id, paths: [source, manual] });
  await service.whenIdle();
  t.after(async () => { service.disposeAll(); await service.whenIdle(); await rm(dir, { recursive: true, force: true }); });
  const request = { workspace, id: collection.id, path: source, enabled: true };
  const view = async () => (await service.listCollections({ workspace })).collections[0]!;
  const index = async () => (await store.readIndex(collection.id))!;
  return { dir, source, manual, store, service, options, workspace, collection, request, view, index };
}

async function until(check: () => Promise<boolean>, label: string) {
  const stop = Date.now() + 10_000;
  while (Date.now() < stop) { if (await check()) return; await sleep(50); }
  assert.fail(label);
}

test("real native folder watch catches edits, atomic saves, new/deleted files; pause and restart preserve intent", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.view()).sources[0]!.watch, undefined);
  await f.service.setSourceWatch(f.request);
  await f.service.whenIdle();
  assert.equal((await f.view()).sources[0]!.watchStatus?.state, "watching", JSON.stringify((await f.view()).sources[0]!.watchStatus));
  await writeFile(join(f.source, "watched.txt"), "Changed by actual filesystem notification");
  await writeFile(f.manual, "Unwatched edit must stay out of automatic index");
  await until(async () => (await f.index()).files.some((file) => file.chunks[0]?.text.includes("actual filesystem")), "native write never refreshed");
  assert.match((await f.index()).files.find((file) => file.path === f.manual)!.chunks[0]!.text, /Manual source stays/);
  const temporary = join(f.source, "save.tmp");
  await writeFile(temporary, "Atomic save marker");
  await rename(temporary, join(f.source, "watched.txt"));
  await writeFile(join(f.source, "new.md"), "# New file\nnew marker");
  await writeFile(join(f.source, ".notes.md"), "Visible dot-file initial text");
  await writeFile(join(f.source, ".env"), "SECRET=do-not-index");
  await writeFile(join(f.source, ".gitignore"), "ignored.txt\n");
  await writeFile(join(f.source, "ignored.txt"), "ignored marker");
  await until(async () => (await f.index()).files.some((file) => file.chunks[0]?.text.includes("Atomic save marker")) && (await f.index()).files.some((file) => file.path.endsWith("new.md")), "atomic save/new file missing");
  assert.ok(!(await f.index()).files.some((file) => file.path.endsWith(".env") || file.path.endsWith("ignored.txt")));
  await f.service.whenIdle();
  await writeFile(join(f.source, ".notes.md"), "Visible dot-file updated text");
  await until(async () => (await f.index()).files.some((file) => file.chunks[0]?.text === "Visible dot-file updated text"), "dot-file edit was incorrectly ignored");
  await rm(join(f.source, "new.md"));
  await until(async () => !(await f.index()).files.some((file) => file.path.endsWith("new.md")), "deleted file remained searchable");
  await f.service.setSourceWatch({ ...f.request, enabled: false });
  await f.service.whenIdle();
  const paused = await f.index();
  await writeFile(join(f.source, "watched.txt"), "Paused change");
  await sleep(700);
  assert.deepEqual(await f.index(), paused);
  await f.service.setSourceWatch(f.request);
  await f.service.whenIdle();
  f.service.disposeAll(); await f.service.whenIdle();
  await writeFile(join(f.source, "watched.txt"), "Offline restart catch-up");
  const restarted = createKnowledgeService(f.options);
  try {
    await restarted.whenIdle();
    assert.ok((await f.index()).files.some((file) => file.chunks[0]?.text.includes("Offline restart")));
    assert.equal((await restarted.listCollections({ workspace: f.workspace })).collections[0]!.sources[0]!.watch, true);
  } finally { restarted.disposeAll(); await restarted.whenIdle(); }
});

test("automatic changes preserve unchanged vectors, discard changed vectors and never call provider", async (t) => {
  let calls = 0;
  let changed = () => {};
  const f = await fixture(t, { startSourceWatch: (_source, change) => { changed = change; return { close() {} }; }, createEmbedder: () => ({ identity: "test|vectors", embed: async (texts) => { calls++; return texts.map(() => new Float32Array([1, 0])); } }) });
  await f.service.setEmbeddingConfig({ config: { baseUrl: "http://localhost:9999/v1", model: "test" } });
  await f.service.whenIdle();
  assert.ok(calls > 0);
  const before = calls;
  await f.service.setSourceWatch(f.request); await f.service.whenIdle();
  assert.equal(calls, before);
  await writeFile(join(f.source, "watched.txt"), "Different semantic content with no vector");
  changed();
  await until(async () => (await f.index()).files.some((file) => file.chunks[0]?.text.includes("Different semantic")), "watched content missing");
  const index = await f.index();
  assert.equal(index.files.find((file) => file.path.endsWith("watched.txt"))!.chunks[0]!.vector, undefined);
  assert.ok(index.files.find((file) => file.path === f.manual)!.chunks[0]!.vector);
  assert.equal(calls, before);
  await f.service.reindex({ id: f.collection.id }); await f.service.whenIdle();
  assert.ok(calls > before);
});

test("one data-directory lease owns watches across Hosts; shutdown hands over and cross-Host disable revokes", async (t) => {
  let active = 0, started = 0;
  const startSourceWatch: StartKnowledgeSourceWatch = () => { active++; started++; let closed = false; return { close() { if (!closed) { closed = true; active--; } } }; };
  const f = await fixture(t, { startSourceWatch });
  await f.service.setSourceWatch(f.request); await f.service.whenIdle();
  const other = createKnowledgeService(f.options);
  try {
    await other.whenIdle();
    assert.equal(active, 1); assert.equal(started, 1);
    assert.equal((await other.listCollections({ workspace: f.workspace })).collections[0]!.sources[0]!.watchStatus?.state, "watching");
    assert.equal((await other.listCollections({ workspace: f.workspace })).collections[0]!.sources[0]!.watchStatus?.remoteOwner, true);
    f.service.disposeAll(); await f.service.whenIdle();
    await until(async () => {
      const status = (await other.listCollections({ workspace: f.workspace })).collections[0]!.sources[0]!.watchStatus;
      return status?.state === "watching" && !status.remoteOwner;
    }, "second Host did not take over");
    assert.equal(active, 1); assert.equal(started, 2);
    const third = createKnowledgeService(f.options);
    try {
      await third.setSourceWatch({ ...f.request, enabled: false });
      await until(async () => active === 0, "persisted disable did not revoke elected owner");
      assert.equal((await f.store.readConfig()).collections[0]!.sources[0]!.watch, false);
    } finally { third.disposeAll(); await third.whenIdle(); }
  } finally { other.disposeAll(); await other.whenIdle(); }
});

test("events coalesce, native errors stay visible until Retry, and invalid/hidden requests cannot enable watching", async (t) => {
  let changed = () => {}, failed = (_error: unknown) => {}, started = 0;
  const f = await fixture(t, { startSourceWatch: (_source, change, error) => { changed = change; failed = error; started++; return { close() {} }; } });
  for (const request of [{ ...f.request, enabled: "true" }, { ...f.request, extra: 1 }, { ...f.request, workspace: { workspacePath: f.dir } }, { ...f.request, workspace: { ...f.workspace, remoteSessionId: "remote" } }]) {
    await assert.rejects(f.service.setSourceWatch(request as never));
  }
  assert.equal(started, 0);
  await f.service.setSourceWatch(f.request); await f.service.whenIdle();
  let writes = 0;
  const original = f.store.publishIndex;
  f.store.publishIndex = async (...args) => { writes++; return original(...args); };
  for (let i = 0; i < 1_000; i++) changed();
  await f.service.whenIdle();
  assert.equal(writes, 1);
  failed(new Error("Native notification channel failed"));
  await f.service.whenIdle();
  assert.match((await f.view()).sources[0]!.watchStatus?.error ?? "", /Native notification/);
  await sleep(2_100); assert.equal(started, 1);
  await f.service.setSourceWatch(f.request); await f.service.whenIdle();
  assert.equal(started, 2);
});

test("publication fences config removal and generation changes, and lock admission is cancellable", async (t) => {
  const f = await fixture(t);
  const before = await f.index();
  const captured = (await f.store.readConfig()).collections[0]!;
  await f.store.updateConfig((config) => { config.collections[0]!.sources = []; });
  assert.equal(await f.store.publishIndex({ ...before, indexedAt: 123 }, captured, () => true), false);
  assert.equal(await f.store.publishIndex({ ...before, indexedAt: 123 }, (await f.store.readConfig()).collections[0]!, () => false), false);
  assert.deepEqual(await f.index(), before);
  let unlock!: () => void;
  const hold = new Promise<void>((resolve) => { unlock = resolve; });
  let admitted!: () => void;
  const entered = new Promise<void>((resolve) => { admitted = resolve; });
  const owner = f.store.withIndexLock(f.collection.id, async () => { admitted(); await hold; }, new AbortController().signal);
  await entered;
  const cancellation = new AbortController();
  const waiting = f.store.withIndexLock(f.collection.id, async () => assert.fail("cancelled job entered"), cancellation.signal);
  cancellation.abort(new Error("test cancellation"));
  await assert.rejects(waiting, /test cancellation|abort/);
  unlock(); await owner;
  assert.equal(await readFile(join(f.source, "watched.txt"), "utf8"), "Initial watched text");
});

test("automatic read failures retain the complete index; missing files remove content and recover", async (t) => {
  let changed = () => {};
  const f = await fixture(t, { startSourceWatch: (_source, change) => { changed = change; return { close() {} }; } });
  await f.service.setSourceWatch(f.request); await f.service.whenIdle();
  const before = await f.index();
  // EISDIR is reproducible without root-sensitive chmod permission assumptions.
  await mkdir(join(f.source, ".gitignore")); changed(); await f.service.whenIdle();
  assert.equal((await f.view()).state, "failed");
  assert.match((await f.view()).error ?? "", /EISDIR/);
  assert.deepEqual(await f.index(), before);
  await rm(join(f.source, ".gitignore"), { recursive: true });
  await symlink("loop.txt", join(f.source, "loop.txt")); changed(); await f.service.whenIdle();
  assert.match((await f.view()).error ?? "", /ELOOP/);
  assert.deepEqual(await f.index(), before);
  await rm(join(f.source, "loop.txt")); await rm(join(f.source, "watched.txt"));
  changed(); await f.service.whenIdle();
  assert.equal((await f.view()).state, "indexed");
  assert.deepEqual((await f.index()).files.map((file) => file.path), [f.manual]);
});

test("disabling a source or shutting down during a pending publish prevents late replacement", async (t) => {
  let changed = () => {};
  const f = await fixture(t, { startSourceWatch: (_source, change) => { changed = change; return { close() {} }; } });
  await f.service.setSourceWatch(f.request); await f.service.whenIdle();
  const before = await f.index();
  const original = f.store.publishIndex;
  let release!: () => void, entered!: () => void;
  let ready = new Promise<void>((resolve) => { entered = resolve; });
  let held = new Promise<void>((resolve) => { release = resolve; });
  f.store.publishIndex = async (...args) => { entered(); await held; return original(...args); };
  await writeFile(join(f.source, "watched.txt"), "Must not publish after disabling"); changed();
  await ready;
  await f.service.setSourceWatch({ ...f.request, enabled: false });
  release(); await f.service.whenIdle();
  assert.deepEqual(await f.index(), before);
  ready = new Promise<void>((resolve) => { entered = resolve; });
  held = new Promise<void>((resolve) => { release = resolve; });
  await f.service.setSourceWatch(f.request);
  await ready;
  f.service.disposeAll(); release(); await f.service.whenIdle();
  assert.deepEqual(await f.index(), before);
});

test("removing the last watched source still admits its replacement index and drops search results", async (t) => {
  const f = await fixture(t, { startSourceWatch: () => ({ close() {} }) });
  await f.service.setSourceWatch(f.request); await f.service.whenIdle();
  assert.ok((await f.index()).files.some((file) => file.path.endsWith("watched.txt")));
  await f.service.removeSource({ id: f.collection.id, path: f.source }); await f.service.whenIdle();
  assert.deepEqual((await f.index()).files.map((file) => file.path), [f.manual]);
  const search = await f.service.search({ workspace: f.workspace, query: "Initial watched text" });
  assert.ok(search.results.every((result) => result.path === f.manual));
  assert.equal((await f.view()).state, "indexed");
});
