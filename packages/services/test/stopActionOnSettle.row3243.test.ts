// Disposable shell/Node fixtures only. No agent, provider, account or native application.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { EnvironmentActionTaskState } from "@orvlet/shared";
import { parseEnvironmentFile, serializeEnvironmentDefinition } from "../src/environments/environmentFile.js";
import { mergeWorkspaceActions, validateWorkspaceActionEntries, createWorkspaceActionsStore } from "../src/environments/environmentLocalActions.js";
import { EnvironmentProcessRunner } from "../src/environments/environmentProcessRunner.js";
import { createEnvironmentService } from "../src/environments/environmentService.js";
import { createMemoryProjectEnvironmentRecordStore } from "../src/environments/environmentTrustStore.js";

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
async function until(check: () => Promise<boolean> | boolean) {
  for (let i = 0; i < 200; i++) { if (await check()) return; await delay(25); }
  assert.fail("Disposable process did not reach the expected state within five seconds.");
}

test("option validates, round-trips and permits an explicit false workspace override", () => {
  const file = 'version = 1\n[[actions]]\nname = "Watch"\ncommand = "echo watch"\nstop_on_settle = true\nrun_on_settle = true\n';
  const result = parseEnvironmentFile(file);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.definition.actions[0]?.stopOnSettle, true);
  assert.match(serializeEnvironmentDefinition(result.definition), /stop_on_settle = true/u);
  assert.equal(parseEnvironmentFile(file.replace('stop_on_settle = true', 'stop_on_settle = "true"')).ok, false);
  assert.throws(() => validateWorkspaceActionEntries([{ name: "Watch", command: "x", stopOnSettle: "yes" }]));
  const merged = mergeWorkspaceActions(result.definition.actions, [{ name: "Watch", command: "x", stopOnSettle: false }]);
  assert.equal(merged[0]?.stopOnSettle === true, false);
  assert.equal(merged[0]?.runOnSettle, true);
});

test("runtime settlement isolates task, action, turn and route; descendants exit and output survives Undo", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-row3243-"));
  const runner = new EnvironmentProcessRunner();
  t.after(async () => { await runner.disposeAllAndWait(); await rm(root, { recursive: true, force: true }); });
  const child = join(root, "child.cjs");
  const marker = join(root, "descendant-exited");
  await writeFile(child, `const fs = require('node:fs/promises'); console.log('descendant-ready'); process.on('SIGTERM', async () => { await fs.writeFile(${JSON.stringify(marker)}, 'exited'); process.exit(0); }); setInterval(() => {}, 1000);`);
  const command = `${quote(process.execPath)} ${quote(child)} & wait`;
  const a: EnvironmentActionTaskState = { workspacePath: root, workspaceIdentity: "project-a", taskId: "task-a", turnId: "turn-a", turnSequence: 10, settled: false };
  const b = { ...a, taskId: "task-b", turnId: "turn-b" };
  const remote = { ...a, remoteSessionId: "lease-two" };
  for (const state of [a, b, remote]) runner.observeTaskState(state);
  const start = (targetId: string, owner?: EnvironmentActionTaskState, stopOnSettle = true) => runner.start({ kind: "action", targetId, name: targetId, command, cwd: root, workspaceKey: "project-a", workspacePath: root, actionOwner: owner, stopOnSettle, env: { ...process.env, SHELL: "/bin/sh" } });
  const owned = start("watch", a);
  const otherTask = start("watch", b);
  const otherAction = start("other", a, false);
  const unrelated = start("shell");
  const otherRoute = start("watch", remote);
  assert.equal(new Set([owned, otherTask, otherAction, unrelated, otherRoute].map(r => r.runId)).size, 5);
  await until(() => [owned, otherTask, otherAction, unrelated, otherRoute].every(r => runner.getOutput(r.runId).chunks.some(c => c.text.includes("descendant-ready"))));
  runner.observeTaskState({ ...a, workspaceIdentity: "different-project", settled: true });
  assert.equal(runner.get(owned.runId)?.status, "running");
  // A queued continuation defers settlement; the final turn settles the whole task.
  runner.observeTaskState({ ...a, settled: false });
  const continuation = { ...a, turnId: "queued-continuation", turnSequence: 11 };
  runner.observeTaskState(continuation);
  assert.equal(runner.get(owned.runId)?.status, "running");
  runner.observeTaskState({ ...continuation, settled: true });
  assert.equal((await runner.waitForExit(owned.runId, 5000))?.status, "cancelled");
  assert.equal(await readFile(marker, "utf8"), "exited", "descendant acknowledged termination before runner observed close");
  assert.match(runner.getOutput(owned.runId).chunks.map(c => c.text).join(""), /descendant-ready/u);
  for (const run of [otherTask, otherAction, unrelated, otherRoute]) assert.equal(runner.get(run.runId)?.status, "running");
  // Shelf Undo has no process operation; even a repeated active fact cannot resurrect this turn.
  runner.observeTaskState(continuation);
  assert.equal(runner.captureActionOwner(continuation), undefined);
  assert.equal(runner.get(owned.runId)?.status, "cancelled");
  const newer = { ...a, turnId: "newer", turnSequence: 20 };
  runner.observeTaskState(newer);
  const newRun = start("watch", runner.captureActionOwner(newer));
  runner.observeTaskState({ ...a, settled: true });
  assert.equal(runner.get(newRun.runId)?.status, "running");
  runner.forgetTask(newer);
  assert.equal(runner.captureActionOwner(newer), undefined);
});

test("service requires trust and active task attribution and refuses settled attribution", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-row3243-service-"));
  const runner = new EnvironmentProcessRunner();
  const service = createEnvironmentService({ runner, records: createMemoryProjectEnvironmentRecordStore(), workspaceActions: createWorkspaceActionsStore(join(root, "actions.json")), folderTrust: { isAutomationAllowed: async () => true } });
  t.after(async () => { await service.disposeAllAndWait(); await rm(root, { recursive: true, force: true }); });
  await mkdir(join(root, ".orvlet"));
  await writeFile(join(root, ".orvlet/environment.toml"), 'version = 1\n[[actions]]\nname = "Watch"\ncommand = "echo output"\nstop_on_settle = true\n');
  const ref = { workspacePath: root };
  await assert.rejects(service.runAction({ ...ref, actionId: "watch", taskId: "a" }), /Enable/u);
  const state = await service.getProjectEnvironment(ref);
  assert.equal(state.file.status, "ok");
  if (state.file.status !== "ok") return;
  await service.enableProjectEnvironment({ ...ref, contentHash: state.file.contentHash });
  await assert.rejects(service.runAction({ ...ref, actionId: "watch" }), /active task/u);
  await assert.rejects(service.runAction({ ...ref, actionId: "watch", taskId: "a" }), /active runtime turn/u);
  const owner = { ...ref, taskId: "a", turnId: "first", turnSequence: 1, settled: false };
  runner.observeTaskState(owner);
  const run = await service.runAction({ ...ref, actionId: "watch", taskId: "a" });
  assert.equal(run.actionOwner?.turnId, "first");
  assert.equal(run.stopOnSettle, true);
  await service.waitForRun(run.runId, 5000);
  runner.observeTaskState({ ...owner, settled: true });
  await assert.rejects(service.runAction({ ...ref, actionId: "watch", taskId: "a" }), /active runtime turn/u);
});

test("settlement during asynchronous secret preparation cannot admit a stale action", async (t) => {
  const { createActionStarter } = await import("../src/environments/environmentWorkspaceActionOperations.js");
  const runner = new EnvironmentProcessRunner();
  t.after(() => runner.disposeAllAndWait());
  const owner = { workspacePath: tmpdir(), taskId: "preparing", turnId: "old", turnSequence: 1, settled: false };
  runner.observeTaskState(owner);
  let release!: (value: string) => void;
  let entered!: () => void;
  const preparing = new Promise<void>(resolve => { entered = resolve; });
  const start = createActionStarter({ runner, logRun: run => run, baseEnv: {}, secrets: { load: async () => { entered(); return new Promise<string>(resolve => { release = resolve; }); } } });
  const definition = { version: 1 as const, actions: [], servers: [], env: {}, secrets: { TOKEN: "fixture" } };
  const pending = start({ workspacePath: tmpdir(), workspaceKey: tmpdir(), root: tmpdir() }, definition, { id: "watch", name: "Watch", command: "echo should-not-start", stopOnSettle: true }, { taskId: "preparing" });
  await preparing;
  runner.observeTaskState({ ...owner, settled: true });
  release("disposable-secret");
  await assert.rejects(pending, /active runtime turn/u);
  assert.deepEqual(runner.list(), []);
});

test("Host Restart preserves attribution and refuses ineligible or foreign tasks before cancellation", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-row3243-restart-"));
  const runner = new EnvironmentProcessRunner();
  const service = createEnvironmentService({ runner, records: createMemoryProjectEnvironmentRecordStore(),
    workspaceActions: createWorkspaceActionsStore(join(root, "actions.json")), folderTrust: { isAutomationAllowed: async () => true } });
  t.after(async () => { await service.disposeAllAndWait(); await rm(root, { recursive: true, force: true }); });
  await mkdir(join(root, ".orvlet"));
  const command = `${quote(process.execPath)} -e ${quote("console.log('restart-ready'); setInterval(() => {}, 1000)")}`;
  await writeFile(join(root, ".orvlet/environment.toml"), `version = 1\n[[actions]]\nname = "Watch"\ncommand = ${JSON.stringify(command)}\nstop_on_settle = true\n`);
  const ref = { workspacePath: root };
  const definition = await service.getProjectEnvironment(ref);
  assert.equal(definition.file.status, "ok");
  if (definition.file.status !== "ok") return;
  await service.enableProjectEnvironment({ ...ref, contentHash: definition.file.contentHash });
  const owner = { ...ref, taskId: "origin", turnId: "turn-one", turnSequence: 1, settled: false };
  runner.observeTaskState(owner);
  const original = await service.runAction({ ...ref, actionId: "watch", taskId: owner.taskId });
  await until(() => runner.getOutput(original.runId).chunks.some(chunk => chunk.text.includes("restart-ready")));
  runner.forgetTask(owner);
  await assert.rejects(service.runAction({ ...ref, actionId: "watch", taskId: owner.taskId, restartRunId: original.runId }), /active runtime turn/u);
  assert.equal(runner.get(original.runId)?.status, "running");
  runner.observeTaskState(owner);
  runner.observeTaskState({ ...owner, taskId: "foreign-task" });
  await assert.rejects(service.runAction({ ...ref, actionId: "watch", taskId: "foreign-task", restartRunId: original.runId }), /owning task/u);
  assert.equal(runner.get(original.runId)?.status, "running");
  const nextTurn = { ...owner, turnId: "turn-two", turnSequence: 2 };
  runner.observeTaskState(nextTurn);
  const replacement = await service.runAction({ ...ref, actionId: "watch", taskId: owner.taskId, restartRunId: original.runId });
  assert.notEqual(replacement.runId, original.runId);
  assert.equal(runner.get(original.runId)?.status, "cancelled");
  assert.equal(replacement.actionOwner?.turnId, "turn-two");
  assert.match(runner.getOutput(original.runId).chunks.map(chunk => chunk.text).join(""), /restart-ready/u);
  runner.observeTaskState({ ...owner, settled: true });
  assert.equal(runner.get(replacement.runId)?.status, "running", "delayed old settlement cannot stop the replacement");
  runner.observeTaskState({ ...nextTurn, settled: true });
  assert.equal((await runner.waitForExit(replacement.runId, 5000))?.status, "cancelled");
  await assert.rejects(service.runAction({ ...ref, actionId: "watch", taskId: owner.taskId, restartRunId: replacement.runId }), /active runtime turn/u);
});
