// Run with: pnpm exec tsx --test packages/services/test/graphMemoryService.row2958.test.ts
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createGraphMemoryService } from "../src/graph-memory/graphMemoryService.ts";

async function setup(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), "orvlet-graph-memory-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "project");
  await mkdir(join(workspace, "src"), { recursive: true });
  await writeFile(join(workspace, "README.md"), "# Demo\n");
  await writeFile(join(workspace, "src", "parser.ts"), "export function parse(input: string) { return input; }\nexport class Lexer {}\n");
  const service = createGraphMemoryService({
    dataRoot: join(root, "data"),
    listTasks: async () => [{ taskId: "task-1", title: "Ship the parser", status: "indexed", updatedAt: 1 }],
    now: () => "2026-11-02T10:00:00.000Z",
  });
  return { root, workspace, service };
}

test("ingestion writes verified File and Symbol facts with source, revision and time", async (t) => {
  const { workspace, service } = await setup(t);
  const { view, summary } = await service.ingestWorkspace({ workspacePath: workspace, label: "Demo" });
  assert.equal(summary.fileCount, 2);
  assert.equal(summary.symbolCount, 2);
  assert.equal(summary.taskCount, 1);
  const files = view.nodes.filter((node) => node.kind === "File");
  assert.equal(files.length, 2);
  for (const node of view.nodes) {
    assert.ok(node.source);
    assert.equal(node.verified, true);
    assert.equal(node.writer, "system");
    assert.equal(node.observedAt, "2026-11-02T10:00:00.000Z");
  }
  assert.ok(view.edges.some((edge) => edge.rel === "HAS_SYMBOL"));
  assert.ok(view.edges.some((edge) => edge.rel === "HAS_TASK"));
  assert.equal(view.counts.unverified, 0);
});

test("a model-written fact is stored unverified, survives a reload, and cannot be promoted by asking", async (t) => {
  const { root, workspace, service } = await setup(t);
  await service.ingestWorkspace({ workspacePath: workspace, label: "Demo" });
  const recorded = await service.recordFact({ target: { workspacePath: workspace }, kind: "Claim", label: "The parser handles every grammar" });
  assert.equal(recorded.verified, false);
  assert.equal(recorded.downgraded, true);
  const claim = recorded.view.nodes.find((node) => node.id === recorded.nodeId);
  assert.equal(claim?.verified, false);
  assert.equal(claim?.writer, "model");
  const fresh = createGraphMemoryService({ dataRoot: join(root, "data"), listTasks: async () => [] });
  const reloaded = await fresh.getGraph({ workspacePath: workspace });
  assert.equal(reloaded?.nodes.find((node) => node.id === recorded.nodeId)?.verified, false, "the model fact is still unverified after a reload");
  const file = reloaded?.nodes.find((node) => node.kind === "File");
  assert.ok(file);
  await assert.rejects(() => service.forgetFact({ target: { workspacePath: workspace }, id: file!.id }), /refusing to delete verified/u);
  const removed = await service.forgetFact({ target: { workspacePath: workspace }, id: recorded.nodeId });
  assert.equal(removed.removed, true);
});

test("the benchmark runner records every library suite and marks the live pull request as skipped without a repo", async (t) => {
  const { root, workspace, service } = await setup(t);
  await service.ingestWorkspace({ workspacePath: workspace, label: "Demo" });
  const report = await service.runBenchmarks({});
  assert.equal(report.passed, true, JSON.stringify(report.suites.filter((suite) => !suite.passed)));
  assert.deepEqual(report.suites.map((suite) => suite.suite), ["regression", "storage_scale", "context_efficiency", "soul_evaluation"]);
  assert.ok(report.skipped.some((entry) => entry.startsWith("live_pull_request")));
  const last = await service.lastBenchmarks();
  assert.equal(last?.suites.length, 4);
  assert.ok(JSON.parse(await (await import("node:fs/promises")).readFile(join(root, "data", "graph-memory", "benchmarks-latest.json"), "utf8")).passed);
});
