// Run with: pnpm exec tsx --test tests/visual-workflow-editor.test.ts
// Visual workflow editor (specs/visual-workflow-editor.md): editing helpers, and the ownership rule —
// the editor adds no second way to start, approve or schedule a workflow. Starting stays with the
// saved-workflow launcher (`startSavedWorkflow`), approvals with the existing permission flow and
// scheduling with Automations.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  compileVisualWorkflowGraph,
  validateVisualWorkflowGraph,
  VISUAL_WORKFLOW_TEMPLATES,
} from "../packages/shared/src/visual-workflow/index.ts";
import {
  addVisualWorkflowNode,
  connectVisualWorkflowNodes,
  emptyVisualWorkflowGraph,
  isValidVisualWorkflowName,
  moveVisualWorkflowNode,
  parseArgumentLines,
  parseToolList,
  removeVisualWorkflowEdge,
  removeVisualWorkflowNode,
  setVisualWorkflowEdgeLabel,
  updateVisualWorkflowNode,
} from "../packages/ui/src/settings/saved-workflows/visual-editor/visualWorkflowEditorModel.ts";

const root = join(import.meta.dirname, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");

test("building a branched graph with the editing helpers yields a valid, compilable workflow", () => {
  let graph = emptyVisualWorkflowGraph();
  const add = (kind: "agent" | "command" | "branch") => {
    const added = addVisualWorkflowNode(graph, kind);
    graph = added.graph;
    return added.nodeId;
  };
  const review = add("agent");
  const decision = add("branch");
  const report = add("agent");
  const fix = add("agent");
  assert.deepEqual([review, decision, report, fix], ["step1", "decision1", "step2", "step3"]);
  // Unique subagent names are proposed.
  assert.deepEqual(
    graph.nodes.flatMap((node) => (node.kind === "agent" ? [node.actor] : [])),
    ["worker-1", "worker-2", "worker-3"],
  );
  for (const id of [review, report, fix]) {
    graph = updateVisualWorkflowNode(graph, id, { title: `Step ${id}`, prompt: "Do it." });
  }
  graph = connectVisualWorkflowNodes(graph, review, decision);
  graph = connectVisualWorkflowNodes(graph, decision, report);
  graph = connectVisualWorkflowNodes(graph, decision, fix);
  // First connection out of a decision is "yes", the next "no"; plain connections carry no label.
  assert.deepEqual(
    graph.edges.map((edge) => [edge.from, edge.to, edge.when]),
    [
      [review, decision, undefined],
      [decision, report, "yes"],
      [decision, fix, "no"],
    ],
  );
  // The decision was given the nearest earlier step as its source.
  assert.equal(graph.nodes.find((node) => node.id === decision)?.kind === "branch" && (graph.nodes.find((node) => node.id === decision) as { source: string }).source, review);
  assert.deepEqual(validateVisualWorkflowGraph(graph), []);
  assert.ok(compileVisualWorkflowGraph(graph).includes(`if (results["${review}"]?.ok === true)`));

  // Connecting the same pair again is a no-op; a loop is accepted on the canvas but blocks saving.
  assert.equal(connectVisualWorkflowNodes(graph, review, decision), graph);
  const looped = connectVisualWorkflowNodes(graph, fix, review);
  assert.deepEqual(validateVisualWorkflowGraph(looped).map((issue) => issue.code), ["cycle"]);
  assert.throws(() => compileVisualWorkflowGraph(looped));

  const flipped = setVisualWorkflowEdgeLabel(graph, graph.edges[1]!.id, "no");
  assert.equal(flipped.edges[1]!.when, "no");
  assert.deepEqual(removeVisualWorkflowEdge(graph, graph.edges[0]!.id).edges.length, 2);
  const withoutDecision = removeVisualWorkflowNode(graph, decision);
  assert.equal(withoutDecision.edges.length, 0);
  assert.deepEqual(moveVisualWorkflowNode(graph, review, { x: 10.4, y: 20.6 }).nodes[0]!.position, { x: 10, y: 21 });
  // An edit cannot change a node's id or kind.
  const renamed = updateVisualWorkflowNode(graph, review, { id: "other", kind: "command" } as never);
  assert.equal(renamed.nodes[0]!.id, review);
  assert.equal(renamed.nodes[0]!.kind, "agent");
});

test("field parsers and names", () => {
  assert.equal(parseToolList(""), undefined);
  assert.deepEqual(parseToolList("none"), []);
  assert.deepEqual(parseToolList("Read, Grep\nGlob,"), ["Read", "Grep", "Glob"]);
  assert.deepEqual(parseArgumentLines("run\ntest -- --watch=false\n"), ["run", "test -- --watch=false"]);
  assert.equal(isValidVisualWorkflowName("review-and-fix_2.v1"), true);
  for (const bad of ["", "../x", "a b", "x".repeat(65)]) assert.equal(isValidVisualWorkflowName(bad), false);
});

test("the editor and its methods own no run, approval or schedule", () => {
  const files = [
    "packages/shared/src/visual-workflow/graph.ts",
    "packages/shared/src/visual-workflow/compile.ts",
    "packages/shared/src/visual-workflow/preview.ts",
    "packages/shared/src/visual-workflow/templates.ts",
    "packages/ui/src/settings/saved-workflows/visual-editor/VisualWorkflowEditor.tsx",
    "packages/ui/src/settings/saved-workflows/visual-editor/NewVisualWorkflowView.tsx",
    "packages/ui/src/settings/saved-workflows/visual-editor/SavedWorkflowVersionsPanel.tsx",
    "packages/ui/src/settings/saved-workflows/visual-editor/visualWorkflowEditorModel.ts",
    "apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol/saved-workflow-editor.ts",
    "apps/orvlet-cli/packages/core/src/tool/handlers/saved-workflows/versions.ts",
    "apps/orvlet-cli/packages/core/src/tool/handlers/saved-workflows/editor-check.ts",
  ];
  const forbidden = [
    /startSavedWorkflow/,
    /useSavedWorkflowLauncher/,
    /createSession|sendPrompt|sendMessage/,
    /[Ss]cheduler|cron/,
    /[Aa]utomationService|createAutomation|updateAutomation/,
    /PermissionRequest|respondToPermission|permissionMode|approvePermission/,
    /workflowActorsFullAccess|WORKFLOW_ACTORS_FULL_ACCESS/,
    /isolation:/,
  ];
  for (const file of files) {
    const source = read(file);
    for (const pattern of forbidden) {
      assert.equal(pattern.test(source), false, `${file} must not reference ${pattern}`);
    }
  }

  // The new protocol methods dispatch only to the editor handlers.
  const dispatch = read("apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol/server-dispatch-plugins.ts");
  for (const [method, handler] of [
    ["workflowsCheck", "checkSavedWorkflowScriptOp"],
    ["workflowsSave", "saveSavedWorkflowScriptOp"],
    ["workflowsVersions", "listSavedWorkflowVersionsOp"],
    ["workflowsGetVersion", "getSavedWorkflowVersionOp"],
    ["workflowsRestoreVersion", "restoreSavedWorkflowVersionOp"],
  ] as const) {
    assert.match(
      dispatch,
      new RegExp(`case orvletProtocolMethods\\.${method}:\\n\\s+return await ${handler}\\(owner\\.context, request\\.params\\);`),
    );
  }

  // Compiled workflows ask for nothing beyond the persona the user drew: no worktree isolation, no
  // full-access option, and tool lists only narrow the task's tools (specs/dynamic-workflows.md).
  for (const template of VISUAL_WORKFLOW_TEMPLATES) {
    const script = compileVisualWorkflowGraph(template.graph, { argNames: Object.keys(template.args) });
    assert.doesNotMatch(script, /isolation|fullAccess|yolo|permission/i);
    assert.equal((script.match(/agent\(/g) ?? []).length, template.graph.nodes.filter((node) => node.kind === "agent").length);
  }
});
