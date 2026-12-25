// specs/orvlet-engine-embedding-runtime-identity.md: engine vectors are bound to the native
// compatibility identity (encoder file contents, preprocessing, exact runtime revisions). A changed
// identity is rejected, Reindex rebuilds only the stale vectors of that collection, and documents,
// other collections and remote workspaces with the same path are untouched.
// Run with: pnpm exec tsx --test packages/services/test/knowledgeEngineIdentity.test.ts
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  KNOWLEDGE_ENGINE_IDENTITY_CHANGED,
  KNOWLEDGE_ENGINE_NO_IDENTITY,
  type KnowledgeEngineEmbeddingAccess,
} from "../src/knowledge/knowledgeEmbeddings.js";
import { createKnowledgeService } from "../src/knowledge/knowledgeService.js";
import { createKnowledgeStore } from "../src/knowledge/knowledgeStore.js";

const MODEL = "sentence-transformers/all-MiniLM-L6-v2";
const RUNTIME = "mlx-swift-0.31.6@0bb916c67f4b9e5c682cbe02a42c701c93ab5021/lm-ee673d6a71d76e67b532dc7eaf91d92edc3bb8bb/tokenizers-1.3.4@c21fdcde390313a6d98d8e33a346f2c3486c3ab0";
/** Native compatibility keys as the engine prints them (KnowledgeEmbeddingIdentity.compatibilityKey). */
const native = (options: { files?: string; strategy?: string; pipeline?: string; runtime?: string } = {}) =>
  ["v1", "mlx-swift-embedding-v1", options.files ?? "a".repeat(64), "und", "1", "384", options.runtime ?? RUNTIME,
    options.strategy ?? "mean", "l2-v1", options.pipeline ?? "dense-sentence-v1/bert/mean/tokens256/complete-token-windows-weighted-mean"].join("|");

async function tempDir(t: test.TestContext, prefix: string): Promise<string> {
  const dir = await mkdtemp(join(process.env.ORVLET_TEST_TMP_DIR ?? tmpdir(), `orvlet-kei-${prefix}-`));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function engine(state: { native: string | undefined }) {
  const calls: string[][] = [];
  const access: KnowledgeEngineEmbeddingAccess = {
    chosenModel: async () => MODEL,
    async embed(texts) {
      calls.push([...texts]);
      const topics = ["turbine", "garden", "soil", "engine"];
      return {
        model: MODEL,
        vectors: texts.map((text) => topics.map((topic) => (text.toLowerCase().includes(topic) ? 1 : 0) + 0.01)),
        ...(state.native ? { identity: state.native } : {}),
      };
    },
  };
  return { access, calls };
}

function serviceAt(t: test.TestContext, data: string, access: KnowledgeEngineEmbeddingAccess | undefined) {
  const service = createKnowledgeService({
    store: createKnowledgeStore(join(data, "knowledge")),
    credentials: { load: async () => null, save: async () => {}, delete: async () => {} },
    fetch: (async () => {
      throw new Error("no network in tests");
    }) as typeof fetch,
    resolvePdfExtractor: async () => undefined,
    ...(access ? { orvletEngine: access } : {}),
  });
  t.after(() => service.disposeAll());
  return service;
}

async function identities(data: string, id: string): Promise<(string | undefined)[]> {
  const index = JSON.parse(await readFile(join(data, "knowledge", "indexes", `${id}.json`), "utf8")) as {
    files: { chunks: { vectorIdentity?: string }[] }[];
  };
  return index.files.flatMap((file) => file.chunks.map((chunk) => chunk.vectorIdentity));
}

async function setup(t: test.TestContext) {
  const source = await tempDir(t, "src");
  const data = await tempDir(t, "data");
  await writeFile(join(source, "engine.md"), "The turbine spins inside the engine housing.\n");
  await writeFile(join(source, "garden.md"), "Plant the flower in rich garden soil.\n");
  const state = { native: native() as string | undefined };
  const fake = engine(state);
  const service = serviceAt(t, data, fake.access);
  await service.setEmbeddingConfig({ config: { provider: "orvlet-engine" } });
  const workspace = { workspacePath: source };
  const collection = await service.createCollection({ workspace, name: "Notes", description: "", scope: "workspace" });
  await service.addSources({ id: collection.id, paths: [source] });
  await service.whenIdle();
  return { source, data, state, fake, service, workspace, collection };
}

const bound = (nativeIdentity: string) => `orvlet-engine|${MODEL}|${nativeIdentity}`;

for (const [label, changed] of [
  ["changed tokenizer files", native({ files: "b".repeat(64) })],
  ["changed pooling", native({ strategy: "first" })],
  ["changed native adapter", native({ pipeline: "dense-sentence-v1/bert/mean/tokens256/complete-token-windows-weighted-mean/stable-gelu-v2" })],
  ["replaced checkpoint", native({ files: "c".repeat(64) })],
  ["changed runtime revision", native({ runtime: RUNTIME.replace("tokenizers-1.3.4@c21fdcde", "tokenizers-1.3.5@11111111") })],
] as const) {
  test(`${label}: stale vectors are rejected and Reindex rebuilds only them, keeping documents`, async (t) => {
    const { source, data, state, fake, service, workspace, collection } = await setup(t);
    const original = bound(native());
    assert.deepEqual(await identities(data, collection.id), [original, original]);
    assert.equal((await service.search({ workspace, query: "turbine" })).method, "hybrid");
    const sourceBytes = [await readFile(join(source, "engine.md")), await readFile(join(source, "garden.md"))];
    const collectionsFile = await readFile(join(data, "knowledge", "collections-v1.json"), "utf8");

    state.native = changed;
    fake.calls.length = 0;
    // The first request that sees the new identity refuses to compare old vectors.
    const rejected = await service.search({ workspace, query: "turbine" });
    assert.equal(rejected.method, "bm25");
    assert.equal(rejected.embeddingNote, `Keyword search only: ${KNOWLEDGE_ENGINE_IDENTITY_CHANGED}`);
    assert.equal(rejected.results[0]?.path, join(source, "engine.md"), "documents stay keyword-searchable");
    const listed = (await service.listCollections({ workspace })).collections[0]!;
    assert.equal(listed.stats.embeddedChunks, 0, "old vectors no longer count");
    assert.equal(listed.stats.chunks, 2);
    assert.equal((await service.listCollections({ workspace })).embedding.identity, bound(changed));
    // Nothing was rewritten by the rejection itself.
    assert.deepEqual(await identities(data, collection.id), [original, original]);

    fake.calls.length = 0;
    await service.reindex({ id: collection.id });
    await service.whenIdle();
    assert.deepEqual(fake.calls[0], ["."]);
    assert.equal(fake.calls.flat().length, 3, "one identity probe and the two stale chunks");
    assert.deepEqual(await identities(data, collection.id), [bound(changed), bound(changed)]);
    assert.equal((await service.search({ workspace, query: "turbine" })).method, "hybrid");
    assert.deepEqual([await readFile(join(source, "engine.md")), await readFile(join(source, "garden.md"))], sourceBytes);
    assert.equal(await readFile(join(data, "knowledge", "collections-v1.json"), "utf8"), collectionsFile);

    // A further Reindex with the same identity re-embeds nothing.
    fake.calls.length = 0;
    await service.reindex({ id: collection.id });
    await service.whenIdle();
    assert.deepEqual(fake.calls, [["."]]);
  });
}

test("the identity change detected during a rebuild fails it with a Reindex action instead of mixing vectors", async (t) => {
  const { data, state, fake, service, workspace, collection } = await setup(t);
  await writeFile(join((await service.listCollections({ workspace })).collections[0]!.sources[0]!.path, "new.md"), "More garden soil notes.\n");
  // The probe sees identity A, the chunk batch already identity B (checkpoint replaced in between).
  const embed = fake.access.embed.bind(fake.access);
  let first = true;
  fake.access.embed = async (texts, options) => {
    const result = await embed(texts, options);
    if (first) first = false;
    else state.native = native({ files: "d".repeat(64) });
    return { ...result, ...(texts[0] === "." ? {} : { identity: state.native! }) };
  };
  await service.reindex({ id: collection.id });
  await service.whenIdle();
  const listed = (await service.listCollections({ workspace })).collections[0]!;
  assert.equal(listed.embeddingError, KNOWLEDGE_ENGINE_IDENTITY_CHANGED);
  const stored = await identities(data, collection.id);
  assert.ok(!stored.includes(bound(native({ files: "d".repeat(64) }))), "no vector is stored under the wrong identity");
  assert.equal(stored.filter((identity) => identity === undefined).length, 1, "the new chunk stays keyword-only");
});

test("restart keeps the bound identity, so stored vectors stay valid without a probe", async (t) => {
  const { data, state, fake, service, workspace, collection } = await setup(t);
  service.disposeAll();
  const restarted = engine(state);
  const again = serviceAt(t, data, restarted.access);
  const listed = (await again.listCollections({ workspace })).collections[0]!;
  assert.equal(listed.stats.embeddedChunks, 2);
  assert.equal((await again.listCollections({ workspace })).embedding.identity, bound(native()));
  assert.equal(restarted.calls.length, 0, "listing never contacts the engine");
  assert.equal((await again.search({ workspace, query: "turbine" })).method, "hybrid");
  assert.deepEqual(restarted.calls, [["turbine"]]);
  assert.equal(fake.calls.flat().length, 3, "setup embedded one probe and two chunks, nothing since");
  assert.deepEqual(await identities(data, collection.id), [bound(native()), bound(native())]);
});

test("a corrupt identity record means unverified; Reindex repairs it and keeps documents and collections", async (t) => {
  const { source, data, state, service, workspace, collection } = await setup(t);
  service.disposeAll();
  const record = join(data, "knowledge", "engine-embedding-identity-v1.json");
  await writeFile(record, "{ not json");
  const collectionsFile = await readFile(join(data, "knowledge", "collections-v1.json"), "utf8");
  const restarted = engine(state);
  const again = serviceAt(t, data, restarted.access);
  assert.equal((await again.listCollections({ workspace })).embedding.identity, `orvlet-engine|${MODEL}|unverified`);
  assert.equal((await again.listCollections({ workspace })).collections[0]!.stats.embeddedChunks, 0);
  const keyword = await again.search({ workspace, query: "turbine" });
  assert.equal(keyword.method, "bm25");
  assert.equal(restarted.calls.length, 0, "unverified vectors never trigger a query embedding");
  await again.reindex({ id: collection.id });
  await again.whenIdle();
  assert.deepEqual(JSON.parse(await readFile(record, "utf8")).encoders[MODEL].identity, native());
  assert.deepEqual(restarted.calls, [["."]], "the stored vectors carry the probed identity, so none is re-embedded");
  assert.equal((await again.search({ workspace, query: "turbine" })).method, "hybrid");
  assert.equal(await readFile(join(data, "knowledge", "collections-v1.json"), "utf8"), collectionsFile);
  assert.equal(await readFile(join(source, "engine.md"), "utf8"), "The turbine spins inside the engine housing.\n");
});

test("an engine that reports no identity stores no vectors", async (t) => {
  const source = await tempDir(t, "src");
  const data = await tempDir(t, "data");
  await writeFile(join(source, "a.md"), "turbine notes\n");
  const fake = engine({ native: undefined });
  const service = serviceAt(t, data, fake.access);
  await service.setEmbeddingConfig({ config: { provider: "orvlet-engine" } });
  const collection = await service.createCollection({ workspace: null, name: "A", description: "", scope: "global" });
  await service.addSources({ id: collection.id, paths: [source] });
  await service.whenIdle();
  assert.equal((await service.listCollections({ workspace: null })).collections[0]!.embeddingError, KNOWLEDGE_ENGINE_NO_IDENTITY);
  assert.deepEqual(await identities(data, collection.id), [undefined]);
});

test("same-path workspaces keep their own scope: one rebuild never touches another, remote refs see nothing", async (t) => {
  const { source, data, state, fake, service, workspace, collection } = await setup(t);
  // A second local project at the same path under another workspace identity (a separate checkout identity).
  const other = { workspacePath: source, workspaceIdentity: "local:other-checkout" };
  const second = await service.createCollection({ workspace: other, name: "Other", description: "", scope: "workspace" });
  await service.addSources({ id: second.id, paths: [source] });
  await service.whenIdle();
  const secondIndex = join(data, "knowledge", "indexes", `${second.id}.json`);
  state.native = native({ files: "e".repeat(64) });
  await service.search({ workspace, query: "turbine" });
  const before = await readFile(secondIndex, "utf8");
  await service.reindex({ id: collection.id });
  await service.whenIdle();
  assert.deepEqual(await identities(data, collection.id), [bound(state.native), bound(state.native)]);
  assert.equal(await readFile(secondIndex, "utf8"), before, "the other collection keeps its index until its own Reindex");
  assert.equal((await service.listCollections({ workspace: other })).collections.find((entry) => entry.id === second.id)!.stats.embeddedChunks, 0);

  // A remote runtime with the identical path sees neither collection and causes no engine call.
  fake.calls.length = 0;
  const remote = { workspacePath: source, workspaceIdentity: `remote:host-b:${source}`, remoteSessionId: "remote-session-1" };
  assert.deepEqual((await service.listCollections({ workspace: remote })).collections, []);
  assert.deepEqual((await service.search({ workspace: remote, query: "turbine" })).results, []);
  assert.equal(fake.calls.length, 0);

  // The remote host has its own knowledge directory and no engine; nothing local leaks into it.
  const remoteData = await tempDir(t, "remote");
  await mkdir(join(remoteData, "knowledge"), { recursive: true });
  const remoteHost = serviceAt(t, remoteData, undefined);
  assert.deepEqual((await remoteHost.listCollections({ workspace: { workspacePath: source } })).collections, []);
  await assert.rejects(readFile(join(remoteData, "knowledge", "engine-embedding-identity-v1.json")), { code: "ENOENT" });
});
