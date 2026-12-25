// Run with: pnpm exec tsx --test tests/visual-workflow-gate.row2097.test.ts
// A "Human release" gate node (specs/workflow-approval-gates.md) compiles to world.gate, which the real workflow
// analyzer accepts; the graph round-trips, an empty summary is rejected, and the preview shows what is released.
import assert from "node:assert/strict";
import test from "node:test";
import { analyzeWorkflowScript } from "../apps/orvlet-cli/packages/dynamic-workflow/src/index.ts";
import {
  compileVisualWorkflowGraph,
  previewVisualWorkflowGraph,
  readVisualWorkflowGraphFromScript,
  validateVisualWorkflowGraph,
  type VisualWorkflowGraph,
} from "../packages/shared/src/visual-workflow/index.ts";

const pos = (y: number) => ({ x: 0, y });
function graph(summary = "Release this?\n\n{{steps.draft}}"): VisualWorkflowGraph {
  return {
    version: 1,
    nodes: [
      { id: "draft", kind: "agent", title: "Draft", position: pos(0), actor: "writer", role: "You write.", prompt: "Write the notice.", tools: [] },
      { id: "gate", kind: "gate", title: "Human release", position: pos(100), summary },
      { id: "publish", kind: "agent", title: "Publish", position: pos(200), actor: "publisher", role: "You publish.", prompt: "Publish: {{steps.draft}}", tools: [] },
    ],
    edges: [
      { id: "e1", from: "draft", to: "gate" },
      { id: "e2", from: "gate", to: "publish" },
    ],
  };
}

test("a gate compiles to world.gate before the steps that follow it, and the analyzer accepts it", () => {
  const script = compileVisualWorkflowGraph(graph(), {});
  assert.match(script, /await world\.gate\("Human release", /u);
  assert.ok(script.indexOf("world.gate") < script.indexOf('agent("publisher"'));
  const analysis = analyzeWorkflowScript(script);
  assert.deepEqual(analysis.diagnostics, [], JSON.stringify(analysis.diagnostics));
  const read = readVisualWorkflowGraphFromScript(script, {});
  assert.ok(read.ok);
  assert.deepEqual(read.graph, graph());
});

test("an empty gate summary is rejected", () => {
  assert.deepEqual(validateVisualWorkflowGraph(graph("  "), {}).map((issue) => issue.code), ["missing_prompt"]);
});

test("the preview treats the gate as released and shows what the person would be asked", () => {
  const steps = previewVisualWorkflowGraph(graph(), { summaries: { draft: "A draft notice." } });
  const gate = steps.find((step) => step.nodeId === "gate")!;
  assert.equal(gate.kind, "gate");
  assert.equal(gate.release, "Release this?\n\nA draft notice.");
  assert.equal(steps.find((step) => step.nodeId === "publish")!.runs, true);
});
