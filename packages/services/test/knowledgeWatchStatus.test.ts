import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { acquireFileLock } from "@orvlet/shared/node";
import { createKnowledgeWatchStatusProjection, knowledgeWatchDefinition, KNOWLEDGE_WATCH_STATUS_FILE, type KnowledgeWatchProjection } from "../src/knowledge/knowledgeWatchStatus.js";
import { createKnowledgeWatchManager } from "../src/knowledge/knowledgeWatchManager.js";
import { createKnowledgeService } from "../src/knowledge/knowledgeService.js";
import { createKnowledgeStore } from "../src/knowledge/knowledgeStore.js";

test("private bounded receipts validate owner liveness, heartbeat, schema and monotonic publication", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-watch-status-"));
  let now = Date.now();
  const values: KnowledgeWatchProjection[] = [{ id: "kc_12345678", definition: "a".repeat(64), sources: [{ path: "/fixture.txt", status: { state: "watching" } }] }];
  const projection = createKnowledgeWatchStatusProjection({ directory, now: () => now, snapshot: async () => structuredClone(values) });
  const path = join(directory, KNOWLEDGE_WATCH_STATUS_FILE);
  t.after(async () => { await projection.stop(); await rm(directory, { recursive: true, force: true }); });
  await projection.start();
  const first = (await projection.read())!;
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  now += 2_000; await projection.flush();
  const heartbeat = (await projection.read())!;
  assert.equal(heartbeat.revision, first.revision); assert.ok(heartbeat.heartbeat > first.heartbeat);
  values[0]!.job = { state: "failed", error: "Retained old snapshot" };
  await projection.flush();
  const failed = (await projection.read())!;
  assert.equal(failed.revision, first.revision + 1);
  assert.equal(failed.collections[0]!.job?.state, "failed");
  for (const invalid of [
    { ...failed, heartbeat: now - 10_001 }, { ...failed, heartbeat: now + 2_001 },
    { ...failed, pid: 2_147_483_647 }, { ...failed, revision: -1 }, { ...failed, revision: first.revision },
    { ...failed, collections: [failed.collections[0], failed.collections[0]] },
    { ...failed, collections: [{ ...failed.collections[0], job: { state: "failed", error: "x".repeat(4097) } }] },
  ]) {
    await writeFile(path, JSON.stringify(invalid)); assert.equal(await projection.read(), undefined);
  }
  await writeFile(path, "x".repeat(1024 * 1024 + 1)); assert.equal(await projection.read(), undefined);
  await writeFile(path, "{bad"); assert.equal(await projection.read(), undefined);
  await projection.flush(); assert.ok(await projection.read());
  await projection.stop(); await assert.rejects(readFile(path), { code: "ENOENT" });
});

test("shutdown drains in-flight projection and never removes another owner's receipt", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-watch-status-stop-"));
  let block: Promise<void> | undefined, enter = () => {};
  const projection = createKnowledgeWatchStatusProjection({ directory, now: Date.now, snapshot: async () => { enter(); await block; return []; } });
  const path = join(directory, KNOWLEDGE_WATCH_STATUS_FILE);
  t.after(async () => { await projection.stop(); await rm(directory, { recursive: true, force: true }); });
  await projection.start();
  let release!: () => void;
  block = new Promise<void>((resolve) => { release = resolve; });
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const writing = projection.flush(); await entered;
  const stopping = projection.stop(); release(); await Promise.all([writing, stopping]);
  await assert.rejects(readFile(path), { code: "ENOENT" });
  block = undefined;
  await projection.start();
  const receipt = (await projection.read())!;
  receipt.owner = "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa";
  await writeFile(path, JSON.stringify(receipt));
  await projection.stop(); assert.equal(JSON.parse(await readFile(path, "utf8")).owner, receipt.owner);
});

test("projection write failure is explicit and a later metadata retry can recover", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-watch-status-write-"));
  const path = join(directory, KNOWLEDGE_WATCH_STATUS_FILE);
  const projection = createKnowledgeWatchStatusProjection({ directory, now: Date.now, snapshot: async () => [] });
  t.after(async () => { await projection.stop(); await rm(directory, { recursive: true, force: true }); });
  await mkdir(path);
  await projection.start();
  assert.match(projection.problem() ?? "", /could not be saved/);
  assert.equal(await projection.read(), undefined);
  await rm(path, { recursive: true }); await projection.flush();
  assert.equal(projection.problem(), undefined); assert.ok(await projection.read());
});

test("follower reconciliation clears stale/corrupt owner status without treating heartbeats as changes", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-watch-reconcile-"));
  const source = join(directory, "source.txt"); await writeFile(source, "private source");
  const store = createKnowledgeStore(join(directory, "data"));
  const collection = { id: "kc_abcdefgh", name: "Fixture", description: "", scope: "global" as const,
    sources: [{ path: source, kind: "file" as const, watch: true }], createdAt: 1, updatedAt: 1 };
  await store.updateConfig((config) => { config.collections.push(collection); });
  const config = await store.readConfig();
  const definition = knowledgeWatchDefinition(collection, config);
  const unlock = await acquireFileLock(join(store.directory, "source-watch-owner"), [], 1000, 2000);
  let now = Date.now(), events = 0;
  const projection = createKnowledgeWatchStatusProjection({ directory: store.directory, now: () => now, snapshot: async () => [{
    id: collection.id, definition, sources: [{ path: source, status: { state: "pending" } }],
    job: { state: "failed", error: "Preserved owner failure" }, indexSignature: "1:2:3",
  }] });
  await projection.start();
  const follower = createKnowledgeWatchManager({ store, now: () => now,
    dirty: () => assert.fail("Follower must not cancel owner jobs"), refresh: () => assert.fail("Follower must not admit jobs"),
    changed: () => { events++; }, indexState: async () => undefined, jobStatus: () => undefined,
    startWatch: () => { assert.fail("Follower must not create native handles"); },
  });
  t.after(async () => { await follower.dispose(Promise.resolve()); await projection.stop(); await unlock(); await rm(directory, { recursive: true, force: true }); });
  await follower.ready;
  assert.equal(follower.jobStatus(collection.id, definition)?.state, "failed");
  for (const state of ["queued", "indexing"] as const) {
    const active = { state, statusAt: 0 };
    assert.equal(follower.jobStatus(collection.id, definition, active), active);
  }
  assert.equal(follower.status(collection.id, source, definition).remoteOwner, true);
  const firstEvents = events;
  now += 2_000; await projection.flush(); await follower.sync(); assert.equal(events, firstEvents);
  now += 10_001; await follower.sync();
  assert.equal(follower.jobStatus(collection.id, definition), undefined);
  assert.match(follower.status(collection.id, source, definition).error ?? "", /unavailable/);
  assert.ok(events > firstEvents);
  await projection.flush(); await follower.sync(); assert.equal(follower.jobStatus(collection.id, definition)?.state, "failed");
  await writeFile(join(store.directory, KNOWLEDGE_WATCH_STATUS_FILE), "corrupt"); await follower.sync();
  assert.equal(follower.jobStatus(collection.id, definition), undefined);
  assert.match(follower.status(collection.id, source, definition).error ?? "", /may be stale/);
  await projection.flush(); await follower.sync();
  await store.updateConfig((current) => { current.collections[0]!.description = "changed"; });
  await follower.sync(); assert.equal(follower.jobStatus(collection.id, definition), undefined);
  await store.updateConfig((current) => { current.collections[0]!.sources[0]!.watch = false; });
  await follower.sync();
  assert.ok(await projection.read(), "Follower must not delete the elected owner's receipt on revocation");
});

async function until(check: () => Promise<boolean>, label: string) {
  const deadline = Date.now() + 12_000;
  while (Date.now() < deadline) { if (await check()) return; await sleep(50); }
  assert.fail(label);
}

test("another live Host observes refreshes, encoder/read failures, recovery and owner takeover without duplicate work", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-watch-two-hosts-"));
  const path = join(directory, "source"); await mkdir(path);
  const content = join(path, "source.txt"); await writeFile(content, "initial");
  const store = createKnowledgeStore(join(directory, "data"));
  let event = () => {}, watchError = (_error: unknown) => {};
  let calls = 0, handles = 0, fail = false;
  let failLocalJob = false;
  const options = {
    store, credentials: { load: async () => null, save: async () => {}, delete: async () => {} },
    fetch: (async () => { throw new Error("Unexpected network"); }) as typeof fetch,
    resolvePdfExtractor: async () => undefined,
    startSourceWatch: (_source: unknown, changed: () => void, error: (error: unknown) => void) => {
      handles++; event = changed; let closed = false;
      const close = () => { if (!closed) { handles--; closed = true; } };
      watchError = (failure) => { close(); error(failure); };
      return { close };
    },
    createEmbedder: () => ({ identity: "fixture|one", async embed(texts: readonly string[]) {
      calls++; if (fail) throw new Error("Encoder unavailable");
      return texts.map(() => new Float32Array([1, 2]));
    } }),
  };
  const owner = createKnowledgeService(options);
  const workspace = { workspacePath: directory, workspaceIdentity: "workspace:two-hosts" };
  const collection = await owner.createCollection({ workspace, scope: "workspace", name: "Two Hosts", description: "" });
  await owner.setEmbeddingConfig({ config: { baseUrl: "http://localhost:9999", model: "one" } });
  await owner.addSources({ id: collection.id, paths: [path] }); await owner.whenIdle();
  const watch = { workspace, id: collection.id, path, enabled: true, embeddingIdentity: "fixture|one" };
  await owner.setSourceWatch(watch); await owner.whenIdle();
  const follower = createKnowledgeService({ ...options, resolvePdfExtractor: async () => {
    if (failLocalJob) throw new Error("Earlier manual job failed in this window");
    return undefined;
  } });
  const notices: string[] = [];
  const listener = follower.onDidChangeCollections((change) => { if (change.collectionId) notices.push(change.collectionId); });
  t.after(async () => {
    listener.dispose(); owner.disposeAll(); follower.disposeAll();
    await Promise.all([owner.whenIdle(), follower.whenIdle()]);
    await rm(directory, { recursive: true, force: true });
  });
  const view = async () => (await follower.listCollections({ workspace })).collections[0]!;
  await follower.whenIdle();
  assert.equal((await view()).sources[0]!.watchStatus?.remoteOwner, true); assert.equal(handles, 1);
  failLocalJob = true; await follower.reindex({ id: collection.id }); await follower.whenIdle();
  assert.match((await view()).error ?? "", /Earlier manual job/);
  await sleep(2_200);
  assert.match((await view()).error ?? "", /Earlier manual job/, "old owner success and heartbeat cannot erase a newer local failure");
  const before = (await view()).sources[0]!.lastRefreshedAt!;
  notices.length = 0;
  await writeFile(content, "changed in owner"); event(); await owner.whenIdle();
  await until(async () => notices.length > 0 && (await view()).sources[0]!.lastRefreshedAt! > before, "follower received no completed-index event");
  assert.equal((await view()).state, "indexed", "new accepted owner index must supersede old local failure");
  const stable = await store.readIndex(collection.id);
  await follower.reindex({ id: collection.id }); await follower.whenIdle();
  assert.match((await view()).error ?? "", /Earlier manual job/);
  fail = true; notices.length = 0;
  await writeFile(content, "encoder fails here"); event(); await owner.whenIdle();
  await until(async () => notices.length > 0 && /Automatic embeddings failed/u.test((await view()).error ?? ""), "follower did not receive newer encoder failure");
  assert.match((await view()).error ?? "", /Automatic embeddings failed/);
  assert.deepEqual(await store.readIndex(collection.id), stable);
  const failedCalls = calls; await sleep(2_200); assert.equal(calls, failedCalls, "projection must not retry inference");
  // A new collection definition must not inherit the old projected failure, even before polling.
  await store.updateConfig((config) => { config.collections[0]!.description = "Replaced definition"; });
  assert.notEqual((await view()).state, "failed");
  assert.match((await view()).sources[0]!.watchStatus?.error ?? "", /unavailable/);
  fail = false; await follower.setSourceWatch(watch);
  failLocalJob = false;
  await until(async () => (await view()).state === "indexed" && (await view()).sources[0]!.watchStatus?.state === "watching", "retry was not reflected in follower");
  const beforeReadFailure = await store.readIndex(collection.id);
  await mkdir(join(path, ".gitignore")); event(); await owner.whenIdle();
  await until(async () => /EISDIR/u.test((await view()).error ?? ""), "index read failure was not projected");
  assert.deepEqual(await store.readIndex(collection.id), beforeReadFailure);
  await rm(join(path, ".gitignore"), { recursive: true });
  await follower.setSourceWatch(watch);
  await until(async () => (await view()).state === "indexed" && (await view()).sources[0]!.watchStatus?.state === "watching", "read failure recovery missing");
  watchError(new Error("Notification read failed")); await owner.whenIdle();
  await until(async () => /Notification read failed/u.test((await view()).sources[0]!.watchStatus?.error ?? ""), "watch read failure was not projected");
  owner.disposeAll(); await owner.whenIdle();
  await until(async () => !(await view()).sources[0]!.watchStatus?.remoteOwner && (await view()).sources[0]!.watchStatus?.state === "watching", "follower did not assume ownership");
  assert.equal(handles, 1);
  await writeFile(content, "after owner shutdown"); event(); await follower.whenIdle();
  assert.equal((await store.readIndex(collection.id))!.files[0]!.chunks[0]!.text, "after owner shutdown");
});
