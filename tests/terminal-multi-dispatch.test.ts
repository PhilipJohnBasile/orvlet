import test from "node:test";
import assert from "node:assert/strict";
import {
  type TerminalSessionOverview,
  filterTerminalSessions,
  createMultiDispatchPlan,
  executeMultiDispatchPlan,
} from "../packages/shared/src/terminalMultiDispatch.js";

const sampleSessions: TerminalSessionOverview[] = [
  {
    id: "term-1",
    nickname: "Dev Server",
    cwd: "/Users/dev/project/frontend",
    status: "running",
    lastCommand: "pnpm dev",
    lastActivityAt: new Date().toISOString(),
    previewLines: ["Vite v5.1.0 ready", "Local: http://localhost:5173"],
  },
  {
    id: "term-2",
    nickname: "API Backend",
    cwd: "/Users/dev/project/backend",
    status: "idle",
    lastCommand: "cargo build",
    lastActivityAt: new Date().toISOString(),
    previewLines: ["Compiling backend v0.1.0", "Finished dev target"],
  },
  {
    id: "term-3",
    nickname: "Docker Daemon",
    cwd: "/Users/dev/project/infra",
    status: "terminated",
    lastCommand: "docker compose down",
    lastActivityAt: new Date().toISOString(),
    previewLines: ["Container stopped", "Container removed"],
  },
];

test("filterTerminalSessions: filters by query across nickname, cwd, and status", () => {
  const all = filterTerminalSessions(sampleSessions, "");
  assert.equal(all.length, 3);

  const server = filterTerminalSessions(sampleSessions, "Server");
  assert.equal(server.length, 1);
  assert.equal(server[0].id, "term-1");

  const backend = filterTerminalSessions(sampleSessions, "backend");
  assert.equal(backend.length, 1);
  assert.equal(backend[0].id, "term-2");

  const running = filterTerminalSessions(sampleSessions, "running");
  assert.equal(running.length, 1);
  assert.equal(running[0].id, "term-1");
});

test("createMultiDispatchPlan: validates commands and targets", () => {
  assert.throws(() => {
    createMultiDispatchPlan("", ["term-1"]);
  }, /cannot be empty/);

  assert.throws(() => {
    createMultiDispatchPlan("git status", []);
  }, /At least one target/);

  const plan = createMultiDispatchPlan("echo hello", ["term-1", "term-2", "term-1"]);
  assert.equal(plan.command, "echo hello");
  assert.equal(plan.targetSessionIds.length, 2);
  assert.ok(plan.id.startsWith("dispatch-"));
  assert.equal(plan.confirmed, false);
});

test("executeMultiDispatchPlan: executes across targets with failure isolation", async () => {
  const plan = createMultiDispatchPlan("make test", ["term-1", "term-2", "term-3"]);
  plan.confirmed = true;

  const result = await executeMultiDispatchPlan(plan, async (sessionId, _cmd) => {
    if (sessionId === "term-3") {
      throw new Error("Session is disconnected");
    }
  });

  assert.equal(result.totalTargets, 3);
  assert.equal(result.succeededCount, 2);
  assert.equal(result.failedCount, 1);

  const failed = result.results.find((r) => !r.success);
  assert.ok(failed);
  assert.equal(failed.sessionId, "term-3");
  assert.equal(failed.error, "Session is disconnected");
});
