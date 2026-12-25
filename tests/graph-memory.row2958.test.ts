// Row 2958: typed project graph, File/Symbol/Checkpoint kinds, typed HAS_/REFERENCES_ edges, deterministic workspace
// ingestion and the model write path that can never verify itself.
import assert from "node:assert/strict";
import test from "node:test";
import { GraphMemory, isProvenanceRelation } from "../packages/shared/src/graph-memory.ts";
import {
  fileNodeId, graphView, ingestWorkspaceSnapshot, languageOf, parseGraphMemorySnapshot, projectNodeId, scanSymbols,
  type WorkspaceSnapshot,
} from "../packages/shared/src/graph-memory-ingest.ts";

const SHA = "c".repeat(40);

function snapshot(overrides: Partial<WorkspaceSnapshot> = {}): WorkspaceSnapshot {
  return {
    project: { id: "p1", label: "Demo" },
    repository: { path: "/tmp/demo", remote: "https://example.com/demo.git" },
    branch: "main", commit: SHA, commitSubject: "Add the parser", observedAt: "2026-11-02T10:00:00.000Z",
    files: [
      { path: "src/parser.ts", bytes: 120, language: "TypeScript" },
      { path: "README.md", bytes: 40, language: "Markdown" },
    ],
    symbols: [{ name: "parse", kind: "function", file: "src/parser.ts", line: 1 }],
    tasks: [{ id: "task-1", title: "Ship the parser", status: "indexed", updatedAt: "2026-11-02T09:00:00.000Z" }],
    decisions: [{ id: "decision-1", title: "Use a recursive parser", rationale: "small and testable", status: "accepted", createdAt: "2026-11-02T09:30:00.000Z" }],
    ...overrides,
  };
}

test("the kind union has File, Symbol and Checkpoint; provenance relations are the typed HAS_/REFERENCES_ set", () => {
  const graph = new GraphMemory();
  graph.upsertNode("checkpoint:1", "Checkpoint", "Before the refactor", {});
  graph.upsertNode("file:1", "File", "src/a.ts", {});
  graph.upsertNode("symbol:1", "Symbol", "run", {});
  assert.equal(graph.getNode("checkpoint:1")?.kind, "Checkpoint");
  assert.equal(graph.getNode("file:1")?.kind, "File");
  assert.equal(graph.getNode("symbol:1")?.kind, "Symbol");
  assert.equal(isProvenanceRelation("HAS_FILE"), true);
  assert.equal(isProvenanceRelation("REFERENCES_SYMBOL"), true);
  assert.equal(isProvenanceRelation("VALIDATED_BY"), false);
  graph.link("file:1", "HAS_SYMBOL", "symbol:1", {}, { writer: "system", verified: true, sourceSha: SHA });
  assert.throws(() => graph.link("file:1", "VALIDATED_BY" as never, "symbol:1"), /not a provenance relation/u);
});

test("deterministic ingestion builds project, repository, branch, commit, file, symbol, task and decision facts with provenance", () => {
  const graph = new GraphMemory();
  const summary = ingestWorkspaceSnapshot(graph, snapshot());
  assert.equal(summary.fileCount, 2);
  assert.equal(summary.symbolCount, 1);
  assert.equal(summary.taskCount, 1);
  assert.equal(summary.decisionCount, 1);
  assert.ok(graph.getNode(projectNodeId("p1")));
  for (const node of graph.allNodes()) {
    assert.equal(node.writer, "system");
    assert.equal(node.verified, true);
    assert.ok(node.source, `${node.id} has a source`);
    assert.equal(node.sourceSha, SHA);
    assert.equal(node.observedAt, "2026-11-02T10:00:00.000Z");
    assert.equal(node.confidence, 1);
  }
  const file = graph.getNode(fileNodeId("src/parser.ts"));
  assert.ok(file);
  const rels = graph.allEdges().map((edge) => edge.rel);
  for (const rel of ["HAS_REPOSITORY", "HAS_BRANCH", "HAS_COMMIT", "HAS_FILE", "HAS_SYMBOL", "HAS_TASK", "HAS_DECISION", "REFERENCES_COMMIT"]) assert.ok(rels.includes(rel), `the graph has a ${rel} edge`);
  const view = graphView("p1", "2026-11-02T10:00:00.000Z", SHA, graph);
  assert.equal(view.counts.unverified, 0);
  assert.equal(view.nodes.find((node) => node.id === file?.id)?.authority, "verified_source_object");
});

test("re-ingestion replaces the deterministic subset and keeps a model-written fact", () => {
  const graph = new GraphMemory();
  ingestWorkspaceSnapshot(graph, snapshot());
  const claim = graph.upsertNode("claim:model", "Claim", "The parser handles every grammar", {}, { writer: "model", verified: true });
  assert.equal(claim.verified, false, "the model write is downgraded");
  ingestWorkspaceSnapshot(graph, snapshot({ files: [{ path: "src/lexer.ts", bytes: 10, language: "TypeScript" }], symbols: [], tasks: [], decisions: [] }));
  assert.equal(graph.getNode("claim:model")?.verified, false, "the model fact survives");
  assert.equal(graph.getNode(fileNodeId("src/parser.ts")), null, "the old file left the deterministic subset");
  assert.ok(graph.getNode(fileNodeId("src/lexer.ts")));
  assert.equal(graph.allNodes().filter((node) => node.kind === "File").length, 1);
});

test("the snapshot round-trips through JSON and a foreign shape is refused", () => {
  const graph = new GraphMemory();
  ingestWorkspaceSnapshot(graph, snapshot());
  const parsed = parseGraphMemorySnapshot(JSON.parse(JSON.stringify(graph.snapshot())));
  assert.ok(parsed);
  assert.equal(GraphMemory.restore(parsed).size.nodes, graph.size.nodes);
  assert.equal(parseGraphMemorySnapshot({ version: 2 }), null);
  assert.equal(parseGraphMemorySnapshot({ version: 1, nodes: [{ id: 1 }], edges: [], vectors: [] }), null);
});

test("symbol scanning and language labels are deterministic", () => {
  const symbols = scanSymbols("export const LIMIT = 5;\nexport function run() {}\nexport interface Row {}\nclass Parser {}\ndef go():\n  pass\n");
  assert.deepEqual(symbols, [
    { name: "LIMIT", kind: "constant", line: 1 },
    { name: "run", kind: "function", line: 2 },
    { name: "Row", kind: "interface", line: 3 },
    { name: "Parser", kind: "class", line: 4 },
    { name: "go", kind: "function", line: 5 },
  ]);
  assert.equal(languageOf("src/a.ts"), "TypeScript");
  assert.equal(languageOf("README.md"), "Markdown");
  assert.equal(languageOf("Makefile"), null);
});
