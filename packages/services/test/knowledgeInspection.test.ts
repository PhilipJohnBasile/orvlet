import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { createKnowledgeService } from "../src/knowledge/knowledgeService.js";
import {
  createKnowledgeStore,
  type StoredKnowledgeIndex,
} from "../src/knowledge/knowledgeStore.js";
import { inspectKnowledgeIndex } from "../src/knowledge/knowledgeInspection.js";

async function fixture(t: test.TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-inspection-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = join(dir, "source");
  await mkdir(source);
  const path = join(source, "manual.md");
  const content = [
    "# Boundary marker",
    ...Array.from(
      { length: 1800 },
      (_, i) => `Line ${i + 2}: literal <script>not executable</script> ${"text ".repeat(10)}`,
    ),
  ].join("\n");
  await writeFile(path, content);
  await writeFile(join(source, ".env"), "SECRET=never-index");
  const store = createKnowledgeStore(join(dir, "index"));
  const options = {
    store,
    credentials: { load: async () => null, save: async () => {}, delete: async () => {} },
    fetch: (async () => {
      throw new Error("Inspection must not call the network");
    }) as typeof fetch,
    resolvePdfExtractor: async () => undefined,
  };
  const service = createKnowledgeService(options);
  t.after(() => service.disposeAll());
  const workspace = { workspacePath: source, workspaceIdentity: "workspace:owner" };
  const collection = await service.createCollection({
    name: "Manual",
    description: "",
    scope: "workspace",
    workspace,
  });
  return { dir, source, path, content, store, service, workspace, collection, options };
}

test("real indexed chunks are complete, paged, literal, revision-fenced and survive service restart", async (t) => {
  const f = await fixture(t);
  const request = { workspace: f.workspace, collectionId: f.collection.id };
  assert.deepEqual(await f.service.inspect(request), { status: "not-indexed" });
  await f.service.addSources({ id: f.collection.id, paths: [f.source] });
  await f.service.whenIdle();
  const files = await f.service.inspect(request);
  assert.equal(files.status, "files");
  if (files.status !== "files") return;
  assert.equal(files.total, 1);
  assert.equal(files.files[0]?.path, f.path);
  assert.ok(files.files[0]!.chunks > 50);
  const index = (await f.store.readIndex(f.collection.id))!;
  const pages = [];
  let offset: number | null = 0;
  while (offset !== null) {
    const result = await f.service.inspect({
      ...request,
      filePath: f.path,
      revision: files.revision,
      offset,
    });
    assert.equal(result.status, "chunks");
    if (result.status !== "chunks") break;
    assert.ok(result.chunks.length <= 20);
    pages.push(...result.chunks);
    offset = result.nextOffset;
  }
  assert.equal(pages.length, index.files[0]!.chunks.length);
  assert.deepEqual(
    pages.map(({ ordinal: _ordinal, ...chunk }) => chunk),
    index.files[0]!.chunks,
  );
  assert.ok(pages.some((chunk) => chunk.text.includes("<script>not executable</script>")));
  assert.equal(await readFile(f.path, "utf8"), f.content);
  const restarted = createKnowledgeService(f.options);
  t.after(() => restarted.disposeAll());
  assert.deepEqual(await restarted.inspect(request), files);
  await writeFile(f.path, "# Replacement\nnew indexed contents");
  await f.service.reindex({ id: f.collection.id });
  await f.service.whenIdle();
  assert.deepEqual(await restarted.inspect({ ...request, revision: files.revision }), {
    status: "stale",
  });
});

test("workspace identity, remote session, unknown files and invalid numeric inputs are refused", async (t) => {
  const f = await fixture(t);
  await f.service.addSources({ id: f.collection.id, paths: [f.source] });
  await f.service.whenIdle();
  const request = { workspace: f.workspace, collectionId: f.collection.id };
  for (const workspace of [
    null,
    { workspacePath: f.source },
    { ...f.workspace, workspaceIdentity: "workspace:other" },
    { ...f.workspace, remoteSessionId: "remote-session" },
  ]) {
    await assert.rejects(f.service.inspect({ ...request, workspace }), /not available/);
  }
  await assert.rejects(
    f.service.inspect({ ...request, filePath: join(f.dir, "arbitrary.txt") }),
    /not in the collection/,
  );
  for (const patch of [
    { limit: 0 },
    { limit: 51 },
    { offset: -1 },
    { offset: 0.5 },
    { limit: true },
    { offset: "1" },
    { surprise: true },
  ]) {
    await assert.rejects(
      f.service.inspect({ ...request, ...patch } as never),
      /Invalid knowledge inspection/,
    );
  }
  assert.equal((await f.service.inspect(request)).status, "files");
});

test("split long lines retain every character, including full 1600-character chunks", async (t) => {
  const f = await fixture(t);
  const text = `start\n${"x".repeat(3_207)}\nend`;
  await writeFile(f.path, text);
  await f.service.addSources({ id: f.collection.id, paths: [f.path] });
  await f.service.whenIdle();
  const result = await f.service.inspect({
    workspace: f.workspace,
    collectionId: f.collection.id,
    filePath: f.path,
  });
  assert.equal(result.status, "chunks");
  if (result.status !== "chunks") return;
  const chunks = (await f.store.readIndex(f.collection.id))!.files[0]!.chunks;
  assert.deepEqual(
    result.chunks.map(({ ordinal: _ordinal, ...chunk }) => chunk),
    chunks,
  );
  assert.ok(result.chunks.some((chunk) => chunk.text.length === 1_600));
  assert.equal(
    result.chunks.reduce(
      (n, chunk) => n + [...chunk.text].filter((char) => char === "x").length,
      0,
    ),
    3_207,
  );
  assert.ok(
    result.chunks.filter((chunk) => chunk.startLine === 2 && chunk.endLine === 2).length >= 2,
  );
});

test("current source removal hides old completed chunks and global scope stays inspectable", async (t) => {
  const f = await fixture(t);
  await f.service.addSources({ id: f.collection.id, paths: [f.source] });
  await f.service.whenIdle();
  await f.store.updateConfig((config) => {
    config.collections[0]!.sources = [];
  });
  const result = await f.service.inspect({ workspace: f.workspace, collectionId: f.collection.id });
  assert.equal(result.status, "files");
  if (result.status === "files") assert.equal(result.total, 0);
  await assert.rejects(
    f.service.inspect({ workspace: f.workspace, collectionId: f.collection.id, filePath: f.path }),
    /not in the collection/,
  );
  const global = await f.service.createCollection({
    name: "Global",
    description: "",
    scope: "global",
    workspace: null,
  });
  assert.deepEqual(
    await f.service.inspect({
      workspace: { ...f.workspace, remoteSessionId: "remote" },
      collectionId: global.id,
    }),
    { status: "not-indexed" },
  );
});

test("PDF page/line/heading metadata is preserved and vectors never leave inspection", async (t) => {
  const f = await fixture(t);
  await f.store.updateConfig((config) => {
    config.collections[0]!.sources = [{ path: f.path, kind: "file" }];
  });
  const index: StoredKnowledgeIndex = {
    schemaVersion: 1,
    chunkingVersion: 1,
    collectionId: f.collection.id,
    indexedAt: 123,
    skipped: [],
    files: [
      {
        path: f.path,
        kind: "pdf",
        size: 1,
        mtimeMs: 123,
        sha256: "a".repeat(64),
        pageCount: 4,
        ocrPages: 1,
        chunks: [
          {
            startLine: 3,
            endLine: 5,
            page: 4,
            heading: "Section",
            text: "Full stored text",
            vector: "AQIDBA==",
            vectorIdentity: "private-provider",
          },
        ],
      },
    ],
  };
  await f.store.writeIndex(index);
  const result = await f.service.inspect({
    workspace: f.workspace,
    collectionId: f.collection.id,
    filePath: f.path,
  });
  assert.equal(result.status, "chunks");
  if (result.status !== "chunks") return;
  assert.deepEqual(result.chunks, [
    { ordinal: 1, startLine: 3, endLine: 5, page: 4, heading: "Section", text: "Full stored text" },
  ]);
  assert.equal(result.file.ocrPages, 1);
  assert.ok(!JSON.stringify(result).includes("private-provider"));
});

test("definition/index changes during a read return stale without disclosing chunk text", async (t) => {
  const f = await fixture(t);
  const config = await f.store.readConfig();
  const index = {
    schemaVersion: 1,
    chunkingVersion: 1,
    collectionId: f.collection.id,
    indexedAt: 1,
    files: [],
    skipped: [],
  } as StoredKnowledgeIndex;
  let count = 0;
  const result = await inspectKnowledgeIndex(
    {
      readConfig: async () => config,
      loadIndex: async () => ({ index, signature: String(++count) }),
    },
    { workspace: f.workspace, collectionId: f.collection.id },
  );
  assert.deepEqual(result, { status: "stale" });
  let reads = 0;
  assert.deepEqual(
    await inspectKnowledgeIndex(
      {
        readConfig: async () => ({
          ...config,
          collections: config.collections.map((entry) => ({
            ...entry,
            name: ++reads === 1 ? "Before" : "After",
          })),
        }),
        loadIndex: async () => ({ index, signature: "same" }),
      },
      { workspace: f.workspace, collectionId: f.collection.id },
    ),
    { status: "stale" },
  );
});
