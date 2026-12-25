// specs/orvlet-brain-mcp.md, "Sessions": durable work sessions with immutable, chained checkpoints and a rebuilt handoff.
import assert from "node:assert/strict";
import test from "node:test";
import { GraphMemory } from "../packages/shared/src/graph-memory.ts";
import { checkpointSession, handoffBrief, setSessionStatus, startSession } from "../packages/shared/src/agent-sessions.ts";
import { createProject, rememberTask } from "../packages/shared/src/project-brain.ts";
import { buildSnapshot, extractSymbols, sha256Hex } from "../packages/shared/src/workspace-snapshot.ts";

function seeded() {
  const graph = new GraphMemory();
  createProject(graph, "Orvlet", { projectId: "p1" });
  rememberTask(graph, "p1", "Add the schema", { taskId: "t1", status: "in_progress" });
  return graph;
}

test("checkpoints are numbered, chained and the handoff names the latest one", () => {
  const graph = seeded();
  const session = startSession(graph, "p1", "Ship task nesting", { at: "2026-11-01T10:00:00.000Z" });
  checkpointSession(graph, session.id, { summary: "Schema done", nextSteps: ["Write the UI"], files: ["a.ts"] });
  const second = checkpointSession(graph, session.id, { summary: "UI half done", nextSteps: ["Finish drag", "Add test"], openQuestions: ["Keyboard path?"] });
  assert.equal(second.number, 2);
  assert.equal(graph.explain(second.checkpoint.id).outgoing.some((edge) => edge.rel === "PREVIOUS" && edge.dst === `${session.id}:checkpoint:1`), true);
  const brief = handoffBrief(graph, "p1");
  assert.equal(brief.checkpoint?.data.number, 2);
  assert.deepEqual(brief.nextSteps, ["Finish drag", "Add test"]);
  assert.match(brief.context, /^SESSION Ship task nesting \(active, 2 checkpoints\) \[unverified\]\nLAST CHECKPOINT 2: UI half done/u);
  assert.match(brief.context, /PROJECT Orvlet \(p1\)/u);
});

test("starting a session pauses the previous active one and makes the new one current", () => {
  const graph = seeded();
  const first = startSession(graph, "p1", "First goal", { at: "2026-11-01T10:00:00.000Z" });
  const second = startSession(graph, "p1", "Second goal", { at: "2026-11-01T11:00:00.000Z" });
  assert.equal(graph.getNode(first.id)?.data.status, "paused");
  assert.equal(handoffBrief(graph, "p1").session?.id, second.id);
  setSessionStatus(graph, second.id, "done");
  assert.equal(graph.getNode(second.id)?.data.status, "done");
});

test("the handoff survives a snapshot and restore, and bad input is refused", () => {
  const graph = seeded();
  const session = startSession(graph, "p1", "Goal");
  checkpointSession(graph, session.id, { summary: "Midway", nextSteps: ["Continue"] });
  const restored = GraphMemory.restore(graph.snapshot());
  assert.deepEqual(handoffBrief(restored, "p1").nextSteps, ["Continue"]);
  assert.throws(() => startSession(graph, "nope", "x"), /project not found/u);
  assert.throws(() => startSession(graph, "p1", "  "), /goal/u);
  assert.throws(() => checkpointSession(graph, "missing", { summary: "x" }), /work session not found/u);
  assert.throws(() => checkpointSession(graph, session.id, { summary: " " }), /summary/u);
  assert.equal(handoffBrief(seeded(), "p1").context.startsWith("No work session yet."), true);
});

test("handoffBrief emits must_inspect_changed_state when files or TS/Swift symbols change since checkpoint", () => {
  const snap = (files: { path: string; body: string }[], incomplete: { path: string | null; reason: string }[] = []) =>
    buildSnapshot(
      files.map((f) => ({ path: f.path, sha256: sha256Hex(f.body), bytes: f.body.length, language: f.path.endsWith(".swift") ? "swift" : "typescript", test: false, symbols: extractSymbols(f.path, f.body) })),
      incomplete,
    );
  const graph = seeded();
  const baseSnap = snap([
    { path: "src/app.ts", body: "export function greet(name: string) { return name; }\n" },
    { path: "Sources/Model.swift", body: "public struct Runner {\n  func step() {}\n}\n" },
  ]);
  const session = startSession(graph, "p1", "Refactor runner", { workspaceSnapshot: baseSnap });
  checkpointSession(graph, session.id, { summary: "Checkpointed clean", nextSteps: ["Run build"], workspaceSnapshot: baseSnap });

  const unchanged = handoffBrief(graph, "p1", { currentSnapshot: baseSnap });
  assert.equal(unchanged.recommendedAction, "resume_from_checkpoint");
  assert.equal(unchanged.workspaceChange?.changed, false);

  const mutatedSnap = snap([
    { path: "src/app.ts", body: "export function greet(name: string, loud: boolean) { return name; }\n" },
    { path: "Sources/Model.swift", body: "public struct Runner {\n  func step() {}\n  func reset() {}\n}\n" },
  ]);
  const changed = handoffBrief(graph, "p1", { currentSnapshot: mutatedSnap });
  assert.equal(changed.recommendedAction, "must_inspect_changed_state");
  assert.equal(changed.workspaceChange?.changed, true);
  assert.match(changed.context, /RESUME ACTION: must_inspect_changed_state/u);
  assert.match(changed.context, /SYMBOLS src\/app\.ts: .*signature:function:greet/u);
  assert.match(changed.context, /SYMBOLS Sources\/Model\.swift: \+function:reset/u);

  const incomplete = handoffBrief(graph, "p1", { currentSnapshot: snap(
    [
      { path: "src/app.ts", body: "export function greet(name: string) { return name; }\n" },
      { path: "Sources/Model.swift", body: "public struct Runner {\n  func step() {}\n}\n" },
    ],
    [{ path: null, reason: "file limit reached" }],
  ) });
  assert.equal(incomplete.recommendedAction, "inspect_unknown_workspace_state");
  assert.equal(incomplete.workspaceChange?.changed, null);
});
