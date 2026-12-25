// specs/knowledge-collections.md, "Per-project search settings": top N, minimum similarity and mode
// per project identity, applied to the agent's search, with the unreadable-file rule.
// Run with: pnpm exec tsx --test packages/services/test/knowledgeRetrievalSettings.test.ts
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DEFAULT_KNOWLEDGE_RETRIEVAL_SETTINGS } from "@orvlet/shared";
import type { KnowledgeEmbeddingProvider } from "../src/knowledge/knowledgeEmbeddings.js";
import { createKnowledgeService } from "../src/knowledge/knowledgeService.js";
import { createKnowledgeStore } from "../src/knowledge/knowledgeStore.js";

/** Deterministic embedder: counts of a few topic words, so related text is close. */
function topicEmbedder(calls: string[][], model = "topics"): KnowledgeEmbeddingProvider {
  const topics = ["engine", "motor", "garden", "flower", "boat", "sail"];
  return {
    identity: `fake|${model}`,
    async embed(texts) {
      calls.push([...texts]);
      return texts.map((text) => {
        const lower = text.toLowerCase();
        return Float32Array.from(topics.map((topic) => (lower.includes(topic) ? 1 : 0)).concat(0.01));
      });
    },
  };
}

async function setup(t: test.TestContext) {
  const base = await mkdtemp(join(tmpdir(), "orvlet-kr-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const project = join(base, "project");
  await mkdir(project, { recursive: true });
  await writeFile(join(project, "engine.md"), "# Engine\nThe engine and the motor need oil every spring.\n");
  await writeFile(join(project, "garden.md"), "# Garden\nThe flower beds need compost in the garden.\n");
  await writeFile(join(project, "boat.md"), "# Boat\nThe sail of the boat is stored dry.\n");
  const calls: string[][] = [];
  const models: string[] = [];
  const data = join(base, "data");
  const service = createKnowledgeService({
    store: createKnowledgeStore(data),
    credentials: { load: async () => null, save: async () => {}, delete: async () => {} },
    fetch: (async () => {
      throw new Error("no network in tests");
    }) as typeof fetch,
    resolvePdfExtractor: async () => undefined,
    createEmbedder: (config) => {
      models.push(config.model);
      return topicEmbedder(calls, config.model);
    },
  });
  t.after(() => service.disposeAll());
  await service.setEmbeddingConfig({ config: { baseUrl: "http://127.0.0.1:9/v1", model: "topics" } });
  const workspace = { workspacePath: project };
  const created = await service.createCollection({ workspace, name: "Notes", description: "", scope: "workspace" });
  await service.addSources({ id: created.id, paths: [project] });
  await service.whenIdle();
  return { service, workspace, calls, data, project, models, collectionId: created.id };
}

test("settings are stored per project identity and default elsewhere", async (t) => {
  const { service, workspace, data, project } = await setup(t);
  assert.deepEqual(await service.getRetrievalSettings({ workspace }), DEFAULT_KNOWLEDGE_RETRIEVAL_SETTINGS);
  const saved = await service.setRetrievalSettings({ workspace, settings: { topN: 2, minSimilarity: 0.5, mode: "vector" } });
  assert.deepEqual(saved, { topN: 2, minSimilarity: 0.5, mode: "vector", metric: "cosine" });
  assert.deepEqual(await service.getRetrievalSettings({ workspace }), saved);
  // A worktree identity at the same path is another project; remote identities never match.
  assert.deepEqual(await service.getRetrievalSettings({ workspace: { workspacePath: project, workspaceIdentity: "worktree:x" } }), DEFAULT_KNOWLEDGE_RETRIEVAL_SETTINGS);
  assert.deepEqual(await service.getRetrievalSettings({ workspace: { workspacePath: project, remoteSessionId: "r1" } }), DEFAULT_KNOWLEDGE_RETRIEVAL_SETTINGS);
  await assert.rejects(
    service.setRetrievalSettings({ workspace: { workspacePath: project, remoteSessionId: "r1" }, settings: saved }),
    /remote projects are not supported/u,
  );
  await assert.rejects(service.setRetrievalSettings({ workspace, settings: { topN: 50, minSimilarity: 0, mode: "hybrid" } }), /results 1–20/u);
  const file = JSON.parse(await readFile(join(data, "retrieval-v1.json"), "utf8")) as { workspaces: Record<string, unknown> };
  assert.deepEqual(Object.keys(file.workspaces), [project]);
  // The collections file is untouched by these settings.
  assert.ok(!(await readFile(join(data, "collections-v1.json"), "utf8")).includes("minSimilarity"));
});

test("top N, keyword mode, vector mode and the minimum similarity shape the agent's search", async (t) => {
  const { service, workspace, calls } = await setup(t);
  const hybrid = await service.searchForAgent({ workspace, query: "engine oil" });
  assert.equal(hybrid.method, "hybrid");

  await service.setRetrievalSettings({ workspace, settings: { topN: 1, minSimilarity: 0, mode: "keyword" } });
  const before = calls.length;
  const keyword = await service.searchForAgent({ workspace, query: "engine oil" });
  assert.equal(keyword.method, "bm25");
  assert.equal(keyword.results.length, 1, "top N is the default limit");
  assert.equal(calls.length, before, "keyword mode never embeds the query");
  const explicit = await service.searchForAgent({ workspace, query: "the", limit: 3 });
  assert.ok(explicit.results.length <= 3);

  await service.setRetrievalSettings({ workspace, settings: { topN: 5, minSimilarity: 0.5, mode: "vector" } });
  const vector = await service.searchForAgent({ workspace, query: "motor" });
  assert.equal(vector.method, "vector");
  assert.deepEqual(
    vector.results.map((result) => result.path.split("/").at(-1)),
    ["engine.md"],
    "only chunks at least 0.5 similar are returned",
  );
  await service.setRetrievalSettings({ workspace, settings: { topN: 5, minSimilarity: 0, mode: "vector" } });
  const loose = await service.searchForAgent({ workspace, query: "motor" });
  assert.equal(loose.results.length, 3, "a zero minimum keeps every chunk with a vector");

  // No project and the MCP bridge use the defaults.
  const global = await service.searchForMcpBridge({ workspaces: [workspace], query: "engine" });
  assert.equal(global.method, "hybrid");
});

test("vector mode without vectors of the current model falls back to keywords and says so", async (t) => {
  const { service, workspace } = await setup(t);
  await service.setRetrievalSettings({ workspace, settings: { topN: 5, minSimilarity: 0, mode: "vector" } });
  // With embeddings turned off no stored vector matches the current model.
  await service.setEmbeddingConfig({ config: null });
  const response = await service.searchForAgent({ workspace, query: "sail boat" });
  assert.equal(response.method, "bm25");
  assert.match(response.embeddingNote ?? "", /no chunk has a vector of the current embedding model/u);
});

test("an unreadable settings file is never overwritten and searches use the defaults", async (t) => {
  const { service, workspace, data } = await setup(t);
  await writeFile(join(data, "retrieval-v1.json"), "{ broken");
  assert.deepEqual(await service.getRetrievalSettings({ workspace }), DEFAULT_KNOWLEDGE_RETRIEVAL_SETTINGS);
  await assert.rejects(service.setRetrievalSettings({ workspace, settings: { topN: 3, minSimilarity: 0, mode: "hybrid" } }), /not valid/u);
  assert.equal(await readFile(join(data, "retrieval-v1.json"), "utf8"), "{ broken");
  const response = await service.searchForAgent({ workspace, query: "garden" });
  assert.ok(response.results.length > 0);
});

test("a project's own embedding model and distance metric", async (t) => {
  const { service, workspace, collectionId, calls } = await setup(t);
  await service.setRetrievalSettings({
    workspace,
    settings: { topN: 5, minSimilarity: 0, mode: "vector", metric: "euclidean", embeddingModel: "project-model" },
  });
  // Vectors of the app's model do not match the project's model: keyword fallback until Reindex.
  const before = await service.searchForAgent({ workspace, query: "motor" });
  assert.equal(before.method, "bm25");
  await service.reindex({ id: collectionId });
  await service.whenIdle();
  const view = (await service.listCollections({ workspace })).collections.find((collection) => collection.id === collectionId)!;
  assert.equal(view.stats.embeddedChunks, view.stats.chunks, "every chunk has a vector of the project's model");
  const embedded = calls.length;
  const after = await service.searchForAgent({ workspace, query: "motor" });
  assert.equal(after.method, "vector");
  assert.equal(calls.length, embedded + 1, "the question is embedded with the project's model");
  assert.equal(after.results[0]!.path.split("/").at(-1), "engine.md");
  // Euclidean score is 1 / (1 + distance): identical vectors score 1, others less.
  assert.ok(after.results[0]!.score > 0);
  const other = await service.getRetrievalSettings({ workspace: { workspacePath: workspace.workspacePath, workspaceIdentity: "worktree:y" } });
  assert.equal(other.embeddingModel, undefined, "another project keeps the app's model");
});

test("distance metrics", async () => {
  const { vectorSimilarity } = await import("../src/knowledge/knowledgeSearch.js");
  const a = Float32Array.from([1, 0]);
  const b = Float32Array.from([2, 0]);
  assert.equal(vectorSimilarity("cosine", a, b), 1);
  assert.equal(vectorSimilarity("dot", a, b), 2);
  assert.equal(vectorSimilarity("euclidean", a, b), 0.5);
});
