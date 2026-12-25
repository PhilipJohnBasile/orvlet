// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/backgroundTasksRestart.test.ts
// Row 2769: the pane's Restart starts an environment action again as a new run. A running action is
// stopped and awaited first, because the runner returns the active run for the same action instead of
// starting a second one (specs/background-sessions-manager.md).
import assert from "node:assert/strict";
import test from "node:test";
import {
  backgroundTaskRestartable,
  restartBackgroundEnvironmentRun,
  type BackgroundTaskEnvironmentActions,
} from "../src/app-shell/backgroundTasksFilter.js";
import type { BackgroundTaskItem } from "../src/app-shell/backgroundTasksModel.js";

const ref = { workspacePath: "/tmp/row2769-project", workspaceIdentity: "row2769-project" };
const snapshot = {
  runId: "run-2",
  kind: "action" as const,
  targetId: "hold",
  name: "Hold",
  command: "sleep 600",
  cwd: "/tmp/row2769-project",
  workspaceKey: "row2769-project",
  workspacePath: "/tmp/row2769-project",
  status: "running" as const,
  exitCode: null,
  startedAt: 2_000,
};

function environmentRow(partial: Partial<BackgroundTaskItem> = {}): BackgroundTaskItem {
  return {
    key: "environment:run-1",
    kind: "environment",
    title: "Hold",
    status: "running",
    environment: { runId: "run-1", runKind: "action", targetId: "hold", cwd: "/tmp/row2769-project", exitCode: null },
    ...partial,
  };
}

function recorder() {
  const calls: string[] = [];
  const params: Record<string, unknown>[] = [];
  const service: BackgroundTaskEnvironmentActions = {
    cancelRun: async (request) => {
      calls.push("cancel");
      params.push(request);
      return null;
    },
    waitForRun: async (runId, timeoutMs) => {
      calls.push(`wait:${runId}:${timeoutMs}`);
      params.push({ runId, timeoutMs });
      return null;
    },
    runAction: async (request) => {
      calls.push("run");
      params.push(request);
      return snapshot;
    },
    restartDevServer: async (request) => {
      calls.push("restart");
      params.push(request);
      return snapshot;
    },
  };
  return { calls, params, service };
}

test("a running action asks the Host to validate and restart its exact run", async () => {
  const { calls, params, service } = recorder();
  const result = await restartBackgroundEnvironmentRun(service, environmentRow(), ref);
  assert.deepEqual(calls, ["run"]);
  assert.deepEqual(params[0], { ...ref, actionId: "hold", restartRunId: "run-1" });
  assert.equal(result?.runId, "run-2");
});

test("a finished action starts again without a stop", async () => {
  const { calls, params, service } = recorder();
  await restartBackgroundEnvironmentRun(service, environmentRow({ status: "completed" }), ref);
  assert.deepEqual(calls, ["run"]);
  assert.deepEqual(params[0], { ...ref, actionId: "hold", restartRunId: "run-1" });
});

test("Restart forwards task and remote attribution without sending runtime turn authority", async () => {
  const { calls, params, service } = recorder();
  const row = environmentRow();
  row.environment!.actionOwner = { ...ref, taskId: "origin-task", remoteSessionId: "origin-route",
    turnId: "never-send-turn", turnSequence: 4, settled: false };
  await restartBackgroundEnvironmentRun(service, row, ref);
  assert.deepEqual(calls, ["run"]);
  assert.deepEqual(params[0], { ...ref, actionId: "hold", restartRunId: "run-1",
    taskId: "origin-task", remoteSessionId: "origin-route" });
});

test("a dev server restarts through the environment service", async () => {
  const { calls, params, service } = recorder();
  const row = environmentRow({
    environment: { runId: "run-1", runKind: "server", targetId: "vite", cwd: "/tmp/row2769-project", exitCode: null },
  });
  await restartBackgroundEnvironmentRun(service, row, ref);
  assert.deepEqual(calls, ["restart"]);
  assert.deepEqual(params[0], { ...ref, candidateId: "vite" });
});

test("a row without an environment target restarts nothing", async () => {
  const { calls, service } = recorder();
  const result = await restartBackgroundEnvironmentRun(
    service,
    { key: "command:1", kind: "command", title: "Shell", status: "running" },
    ref,
  );
  assert.deepEqual(calls, []);
  assert.equal(result, null);
});

test("Restart is offered only for environment actions and dev servers", () => {
  assert.equal(backgroundTaskRestartable(environmentRow()), true);
  assert.equal(
    backgroundTaskRestartable(
      environmentRow({
        environment: { runId: "run-1", runKind: "setup", targetId: "setup", cwd: "/tmp/row2769-project", exitCode: null },
      }),
    ),
    false,
  );
  assert.equal(backgroundTaskRestartable({ key: "command:1", kind: "command", title: "Shell", status: "running" }), false);
});

test("row 2769: finished shell, agent and workflow rows ask the task's agent to restart them", async () => {
  const { backgroundTaskAskRestartable, backgroundTaskRestartRequestText } = await import("../src/app-shell/backgroundTasksFilter.js");
  const command: BackgroundTaskItem = { key: "command:w1", kind: "command", title: "pnpm test", status: "completed", command: "pnpm test", workId: "w1" };
  const agent: BackgroundTaskItem = { key: "agent:c1", kind: "agent", title: "Reviewer", status: "failed", agent: { childSessionId: "c1", subagentType: "reviewer" } };
  const workflow: BackgroundTaskItem = { key: "workflow:r1", kind: "workflow", title: "Release", status: "stopped", workflow: { runId: "r1", workflowName: "release" } };
  for (const item of [command, agent, workflow]) assert.equal(backgroundTaskAskRestartable(item), true);
  assert.match(backgroundTaskRestartRequestText(command) ?? "", /pnpm test/);
  assert.match(backgroundTaskRestartRequestText(agent) ?? "", /Reviewer/);
  assert.match(backgroundTaskRestartRequestText(workflow) ?? "", /release/);
  assert.equal(backgroundTaskAskRestartable({ ...command, status: "running" }), false);
  assert.equal(backgroundTaskRestartRequestText({ ...command, status: "running" }), null);
  assert.equal(backgroundTaskAskRestartable({ key: "pr", kind: "pull-request", title: "PR", status: "completed" }), false);
});
