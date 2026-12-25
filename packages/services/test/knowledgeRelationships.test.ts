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

test("persisted relationship membership and passage order survive restart and cross page boundaries", async (t) => {
  const f = await fixture(t);
  await f.service.addSources({ id: f.collection.id, paths: [f.source, f.path] });
  await f.service.whenIdle();
  const request = {
    workspace: f.workspace,
    collectionId: f.collection.id,
    view: "relationships" as const,
  };
  const graph = await f.service.inspect(request);
  assert.equal(graph.status, "relationships");
  if (graph.status !== "relationships") return;
  assert.equal(graph.scope, "workspace");
  assert.equal(graph.workspaceKey, "workspace:owner");
  assert.equal(graph.files.length, 1);
  assert.equal(graph.files[0]!.sourceIds.length, 2);
  assert.equal(graph.sources.length, 2);
  assert.ok(graph.timeline.some((event) => event.kind === "snapshot"));
  assert.equal(graph.undatedFiles, 0);
  assert.equal(graph.unindexedSources, 0);
  const page = await f.service.inspect({
    ...request,
    filePath: f.path,
    offset: 20,
    limit: 2,
    revision: graph.revision,
  });
  assert.equal(page.status, "relationships");
  if (page.status !== "relationships") return;
  assert.equal(page.chunks[0]!.ordinal, 21);
  assert.equal(page.chunks[0]!.previousOrdinal, 20);
  assert.equal(page.chunks[1]!.nextOrdinal, 23);
  assert.equal(page.nextOffset, 22);
  assert.ok(!JSON.stringify(page).includes("not executable"));
  const restarted = createKnowledgeService(f.options);
  t.after(() => restarted.disposeAll());
  assert.deepEqual(await restarted.inspect(request), graph);
  const filtered = await restarted.inspect({ ...request, filter: "no-match" });
  assert.equal(filtered.status, "relationships");
  if (filtered.status === "relationships") {
    assert.equal(filtered.total, 0);
    assert.equal(filtered.sources[0]!.files, 1);
  }
  assert.equal(await readFile(f.path, "utf8"), f.content);
});

test("relationships enforce exact workspace identity, remote ownership and current source membership", async (t) => {
  const f = await fixture(t);
  await f.service.addSources({ id: f.collection.id, paths: [f.source] });
  await f.service.whenIdle();
  const request = {
    workspace: f.workspace,
    collectionId: f.collection.id,
    view: "relationships" as const,
  };
  for (const workspace of [
    null,
    { workspacePath: f.source },
    { ...f.workspace, workspaceIdentity: "workspace:other" },
    { ...f.workspace, remoteSessionId: "remote" },
  ])
    await assert.rejects(f.service.inspect({ ...request, workspace }), /not available/);
  const graph = await f.service.inspect(request);
  assert.equal(graph.status, "relationships");
  if (graph.status !== "relationships") return;
  await f.store.updateConfig((config) => {
    config.collections[0]!.sources = [];
  });
  assert.deepEqual(await f.service.inspect({ ...request, revision: graph.revision }), {
    status: "stale",
  });
  const hidden = await f.service.inspect(request);
  assert.equal(hidden.status, "relationships");
  if (hidden.status === "relationships") {
    assert.deepEqual(hidden.files, []);
    assert.deepEqual(hidden.timeline, []);
  }
  await assert.rejects(
    f.service.inspect({ ...request, filePath: f.path }),
    /not in the collection/,
  );
});

test("timeline uses recorded valid dates, omits private fields and counts undated or unindexed roots", async (t) => {
  const f = await fixture(t);
  const absent = join(f.dir, "empty");
  await f.store.updateConfig((config) => {
    config.collections[0]!.sources = [
      { path: f.path, kind: "file" },
      { path: absent, kind: "folder" },
      { path: join(f.source, ".env"), kind: "file" },
    ];
  });
  const index: StoredKnowledgeIndex = {
    schemaVersion: 1,
    chunkingVersion: 1,
    collectionId: f.collection.id,
    indexedAt: 0,
    sourceRefreshes: [
      { path: f.path, at: 0 },
      { path: absent, at: 100 },
    ],
    skipped: [],
    files: [
      {
        path: f.path,
        kind: "pdf",
        size: 1,
        mtimeMs: 123456,
        sha256: "a".repeat(64),
        pageCount: 4,
        chunks: [
          {
            startLine: 3,
            endLine: 5,
            page: 4,
            heading: "Literal <tag>",
            text: "private text",
            vector: "private vector",
            vectorIdentity: "private provider",
          },
        ],
      },
    ],
  };
  await f.store.writeIndex(index);
  const request = {
    workspace: f.workspace,
    collectionId: f.collection.id,
    view: "relationships" as const,
    filePath: f.path,
  };
  const undated = await f.service.inspect(request);
  assert.equal(undated.status, "relationships");
  if (undated.status !== "relationships") return;
  assert.equal(undated.sources.length, 2);
  assert.deepEqual(undated.timeline, []);
  assert.equal(undated.undatedFiles, 1);
  assert.equal(undated.undatedSources, 1);
  assert.equal(undated.unindexedSources, 1);
  assert.deepEqual(undated.chunks, [
    { ordinal: 1, startLine: 3, endLine: 5, page: 4, heading: "Literal <tag>" },
  ]);
  assert.ok(!JSON.stringify(undated).includes("private"));
  assert.ok(!JSON.stringify(undated).includes("123456"));
  index.indexedAt = 200;
  index.sourceRefreshes![0]!.at = 100;
  await f.store.writeIndex(index);
  const dated = await f.service.inspect(request);
  assert.equal(dated.status, "relationships");
  if (dated.status === "relationships")
    assert.deepEqual(
      dated.timeline.map((e) => [e.kind, e.at]),
      [
        ["source", 100],
        ["snapshot", 200],
      ],
    );
  index.indexedAt = 9e15;
  index.sourceRefreshes![0]!.at = 9e15;
  await f.store.writeIndex(index);
  const invalidDate = await f.service.inspect(request);
  assert.equal(invalidDate.status, "relationships");
  if (invalidDate.status === "relationships") assert.deepEqual(invalidDate.timeline, []);
});

test("global relationships stay available to a remote workspace and invalid views fail", async (t) => {
  const f = await fixture(t);
  const global = await f.service.createCollection({
    name: "Global",
    description: "",
    scope: "global",
    workspace: null,
  });
  await f.service.addSources({ id: global.id, paths: [f.path] });
  await f.service.whenIdle();
  const request = {
    workspace: { ...f.workspace, remoteSessionId: "remote" },
    collectionId: global.id,
    view: "relationships" as const,
  };
  const graph = await f.service.inspect(request);
  assert.equal(graph.status, "relationships");
  if (graph.status === "relationships") {
    assert.equal(graph.scope, "global");
    assert.equal(graph.workspaceKey, undefined);
    assert.equal(graph.files.length, 1);
  }
  await assert.rejects(
    f.service.inspect({ ...request, view: "inferred" } as never),
    /Invalid knowledge inspection/,
  );
});
