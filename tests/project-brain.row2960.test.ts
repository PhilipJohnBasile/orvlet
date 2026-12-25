// specs/project-brain.md: projects, tasks, blockers and decisions as graph memory, and the bounded brief.
import assert from "node:assert/strict";
import test from "node:test";
import { GraphMemory } from "../packages/shared/src/graph-memory.ts";
import { createProject, projectBrief, recordDecision, rememberTask, setTaskStatus } from "../packages/shared/src/project-brain.ts";

function seeded() {
  const graph = new GraphMemory();
  const project = createProject(graph, "Orvlet", { projectId: "p1", description: "desktop workbench" });
  const schema = rememberTask(graph, project.id, "Add the schema", { taskId: "t-schema", status: "in_progress", priority: "high" });
  rememberTask(graph, project.id, "Write the UI", { taskId: "t-ui", blockedBy: [schema.id] });
  rememberTask(graph, project.id, "Polish docs", { taskId: "t-docs", priority: "low" });
  rememberTask(graph, project.id, "Ship", { taskId: "t-ship", status: "blocked" });
  return { graph, project, schema };
}

test("the brief lists unblocked next actions by status and priority and explains what is blocked", () => {
  const { graph } = seeded();
  const brief = projectBrief(graph, "p1");
  assert.deepEqual(brief.nextActions.map((task) => task.id), ["t-schema", "t-docs"]);
  assert.deepEqual(brief.blockedTasks.map((task) => task.id).sort(), ["t-ship", "t-ui"]);
  assert.deepEqual(brief.blockedTasks.find((task) => task.id === "t-ui")?.blockers.map((blocker) => blocker.id), ["t-schema"]);
  assert.deepEqual(brief.taskCounts, { blocked: 1, in_progress: 1, todo: 2 });
  assert.match(brief.context, /^PROJECT Orvlet \(p1\)\nNEXT ACTIONS\n- \[in_progress\/high\] Add the schema/u);
  assert.match(brief.context, /\[unverified\]/u);
});

test("finishing a task unblocks the tasks that waited for it only when the blocker edge is cleared", () => {
  const { graph } = seeded();
  setTaskStatus(graph, "t-schema", "done", "merged");
  assert.equal(projectBrief(graph, "p1").nextActions.some((task) => task.id === "t-ui"), false, "the edge still names the blocker");
  rememberTask(graph, "p1", "Write the UI", { taskId: "t-ui" });
  assert.equal(projectBrief(graph, "p1").nextActions.some((task) => task.id === "t-ui"), true);
});

test("a superseded decision leaves the brief and a rejected one never enters it", () => {
  const { graph } = seeded();
  recordDecision(graph, "p1", "Use SQLite", "simple", { decisionId: "d1" });
  recordDecision(graph, "p1", "Use SQLite with WAL", "concurrent readers", { decisionId: "d2", supersedesId: "d1" });
  recordDecision(graph, "p1", "Use Postgres", "too heavy", { decisionId: "d3", status: "rejected" });
  assert.deepEqual(projectBrief(graph, "p1").activeDecisions.map((decision) => decision.id), ["d2"]);
});

test("verified nodes are never overwritten, and bad input is refused", () => {
  const { graph } = seeded();
  graph.upsertNode("t-verified", "Task", "From CI", { status: "todo" }, { writer: "system", verified: true });
  graph.addEdge("p1", "HAS_TASK", "t-verified", {}, { writer: "system", verified: true });
  assert.throws(() => rememberTask(graph, "p1", "x", { taskId: "t-verified" }), /source adapter/u);
  assert.throws(() => setTaskStatus(graph, "t-verified", "done"), /source adapter/u);
  assert.throws(() => rememberTask(graph, "p1", "  "), /empty/u);
  assert.throws(() => rememberTask(graph, "p1", "x", { blockedBy: ["nope"] }), /blocker not found/u);
  assert.throws(() => rememberTask(graph, "p1", "x", { status: "weird" as never }), /invalid task status/u);
  assert.throws(() => projectBrief(graph, "t-ui"), /expected Project/u);
});
