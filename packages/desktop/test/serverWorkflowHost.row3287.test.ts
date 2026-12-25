// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { ChannelClient, ChannelServer, Emitter, ProxyChannel, type VSBuffer } from "@orvlet/rpc";
import { IServerWorkflowService, ServerWorkflowEngine, ServerWorkflowStore } from "@orvlet/services/server-workflows";
import { workflowScope, type WorkflowCommand, type WorkflowScope } from "@orvlet/shared/server-workflows";
import type { OrvletTaskMeta } from "@orvlet/shared/orvlet-task-types-core";
import { withFileLock } from "@orvlet/shared/node";
import type { IOrvletTaskService } from "@orvlet/services/session/orvletTaskService";
import { createWindowHostControllerRuntime } from "../src/host/windowHostControllerService.js";
import { createServerWorkflowHost, exposeServerWorkflowChannel } from "../src/host/serverWorkflowHost.js";

const scope = { kind: "local", workspacePath: "/same" } as const;
const source = scope;
const noTasks = { getTaskMeta: async () => null, getTaskSnapshot: async () => null };
const register: WorkflowCommand = { kind: "register", definition: { id: "job", version: 1, triggers: [] } };
const start: WorkflowCommand = { kind: "start", workflow: "job", startKey: "one" };

async function setup(t: TestContext) {
  const dataRoot = await mkdtemp(join(tmpdir(), "orvlet-workflow-"));
  const policy = { enabled: true, webhook: false, now: 0 };
  const failures = t.mock.fn(() => {});
  const create = () => createServerWorkflowHost({
    dataRoot, enabled: async () => policy.enabled, webhookAllowed: async () => policy.webhook,
    now: () => policy.now, reportFailure: failures,
  });
  const host = create();
  const renderer = new Emitter<VSBuffer>();
  const owner = new Emitter<VSBuffer>();
  const client = new ChannelClient({ onMessage: renderer.event, send: (frame) => queueMicrotask(() => owner.fire(frame)) });
  const server = new ChannelServer({ onMessage: owner.event, send: (frame) => queueMicrotask(() => renderer.fire(frame)) }, "host");
  exposeServerWorkflowChannel(server, host.service, "desktop-continuous", "local", "interactive");
  const service = ProxyChannel.toService<IServerWorkflowService>(client.getChannel(IServerWorkflowService.channelName));
  const execute = (command: WorkflowCommand, route: WorkflowScope = scope) => service.execute({ scope: route, command });
  t.after(async () => {
    client.dispose();
    server.dispose();
    renderer.dispose();
    owner.dispose();
    await host.dispose();
    await rm(dataRoot, { recursive: true, force: true });
  });
  return { dataRoot, policy, create, host, failures, service, execute, file: join(dataRoot, "server-workflows", "state.json") };
}

test("interactive desktop channel requires a loaded controller source and refuses stale remote leases", async (t) => {
  const { host, service, execute, dataRoot, policy } = await setup(t);
  const denied = { registerChannel: () => assert.fail("Workflow authority escaped the desktop port") };
  exposeServerWorkflowChannel(denied, host.service, "desktop-continuous", "local", "read-only");
  exposeServerWorkflowChannel(denied, host.service, "desktop-continuous", "remote", "interactive");
  exposeServerWorkflowChannel(denied, host.service, "web-remote-replayable", "local", "interactive");
  await assert.rejects(service.read(scope));
  host.sourceReady(source, noTasks);
  assert.deepEqual((await service.read(scope)).runs, []);
  assert.deepEqual(await readdir(dataRoot), []);
  const first = { kind: "remote", workspacePath: "/same", workspaceIdentity: "remote:ssh:one:22:dev:/same", remoteSessionId: "old" } as const;
  const second = { kind: "remote", workspacePath: "/same", workspaceIdentity: "remote:ssh:two:22:dev:/same", remoteSessionId: "other" } as const;
  host.sourceReady(first, noTasks);
  host.sourceReady(second, noTasks);
  await execute(register, first);
  await execute(start, first);
  assert.deepEqual((await service.read(scope)).definitions, []);
  assert.deepEqual((await service.read(second)).runs, []);
  await assert.rejects(service.read({ ...first, workspacePath: "/different" }));
  await assert.rejects(service.read({ kind: "local", workspacePath: "/same", workspaceIdentity: first.workspaceIdentity }));
  await assert.rejects(service.read({ kind: "remote", workspacePath: "/same", workspaceIdentity: first.workspaceIdentity } as unknown as WorkflowScope));
  const rebound = { ...first, remoteSessionId: "new" } as const;
  host.sourceReady(rebound, noTasks);
  host.sourceReleased(first);
  await assert.rejects(execute(start, first));
  assert.equal((await service.read(rebound)).runs.length, 1);
  policy.enabled = false;
  await assert.rejects(service.read(rebound));
  await assert.rejects(execute(start, rebound));
});

test("local controller sources with non-remote workspaceIdentity bind cleanly while remote identities fail closed", async (t) => {
  const { host, service, execute } = await setup(t);
  const localAlt = { kind: "local", workspacePath: "/same", workspaceIdentity: "local:worktree-a" } as const;
  const remoteSame = { kind: "remote", workspacePath: "/same", workspaceIdentity: "remote:ssh:one:22:dev:/same", remoteSessionId: "s1" } as const;
  assert.equal(workflowScope.safeParse(localAlt).success, true);
  assert.equal(workflowScope.safeParse({ kind: "local", workspacePath: "/same", workspaceIdentity: "remote:ssh:one:22:dev:/same" }).success, false);
  assert.equal(workflowScope.safeParse({ kind: "local", workspacePath: "/same", workspaceIdentity: " remote:ssh:one:22:dev:/same " }).success, false);
  assert.equal(workflowScope.safeParse({ kind: "local", workspacePath: "/same", remoteSessionId: "s1" }).success, false);
  assert.equal(workflowScope.safeParse({ kind: "remote", workspacePath: "/same", workspaceIdentity: "remote:ssh:one:22:dev:/same" }).success, false);
  assert.equal(workflowScope.safeParse({ kind: "remote", workspacePath: "/same", remoteSessionId: "s1" }).success, false);
  const child = {
    workspacePath: "/same", workspaceIdentity: "local:worktree-a", taskId: "child-alt", parentTaskId: "parent-alt",
  } as OrvletTaskMeta;
  host.sourceReady(source, noTasks);
  host.sourceReady(localAlt, {
    getTaskMeta: async () => child,
    getTaskSnapshot: async () => ({ meta: child, messages: [{ role: "assistant" as const, content: "Local alt detail", timestamp: 0 }] }),
  });
  host.sourceReady(remoteSame, noTasks);
  host.sourceReady({ kind: "local", workspacePath: "/same", workspaceIdentity: remoteSame.workspaceIdentity }, noTasks);
  host.sourceReady({ kind: "local", workspacePath: "/same", workspaceIdentity: "remote:ssh:one:22:dev:/same" }, noTasks);
  await execute(register, localAlt);
  await execute(start, localAlt);
  const altView = await service.read(localAlt);
  assert.equal(altView.workspaceKey, "local:worktree-a");
  assert.equal(altView.runs.length, 1);
  assert.deepEqual((await service.read(source)).runs, []);
  assert.deepEqual((await service.read(remoteSame)).runs, []);
  await assert.rejects(service.read({ kind: "remote", workspacePath: "/same", workspaceIdentity: "local:worktree-a", remoteSessionId: "s1" }));
  const detail = await service.inspectSubagent({ scope: localAlt, runId: altView.runs[0]!.id, taskId: "child-alt" });
  assert.equal(detail.workspaceKey, "local:worktree-a");
  assert.equal(detail.transcript[0]?.text, "Local alt detail");
  child.workspaceIdentity = undefined;
  await assert.rejects(service.inspectSubagent({ scope: localAlt, runId: altView.runs[0]!.id, taskId: "child-alt" }));
  // Cross-kind sourceReady cannot evict an active remote lease even on a synthetic non-prefixed identity.
  const syntheticRemote = { kind: "remote", workspacePath: "/same", workspaceIdentity: "custom:remote", remoteSessionId: "s2" } as const;
  host.sourceReady(syntheticRemote, noTasks);
  host.sourceReady({ kind: "local", workspacePath: "/same", workspaceIdentity: "custom:remote" }, noTasks);
  assert.deepEqual((await service.read(syntheticRemote)).runs, []);
  await assert.rejects(service.read({ kind: "local", workspacePath: "/same", workspaceIdentity: "custom:remote" }));
});

test("reconcile does not start a trigger clock while disabled, and reconcileAll/read toggle clocks cleanly", async (t) => {
  const { host, create, policy, service, execute, file } = await setup(t);
  host.sourceReady(source, noTasks);
  await execute({ kind: "register", definition: { id: "job", version: 1, triggers: [{ kind: "interval", everyMs: 5000 }] } });
  await execute(start);
  const runId = (await service.read(scope)).runs.find((r) => r.startKey.includes("manual"))!.id;
  await execute({ kind: "sleep", runId, wakeAt: 1000 });
  await host.dispose();

  policy.enabled = false;
  policy.now = 1500;
  let enabledChecks = 0;
  let clockTimers = 0;
  const realSetTimeout = globalThis.setTimeout;
  const timeoutMock = t.mock.method(globalThis, "setTimeout", ((...args: Parameters<typeof setTimeout>) => {
    if (args[1] === 1_000) clockTimers += 1;
    return realSetTimeout(...args);
  }) as typeof setTimeout);
  t.after(() => timeoutMock.mock.restore());

  const gated = createServerWorkflowHost({
    dataRoot: join(file, "..", ".."),
    enabled: async () => { enabledChecks += 1; return policy.enabled; },
    webhookAllowed: async () => false,
    now: () => policy.now,
    reportFailure: () => assert.fail("Unexpected reconcile failure"),
  });
  t.after(() => gated.dispose());
  const notices = t.mock.fn(() => {});
  const listener = gated.service.onDynamicChange(scope)(notices);
  t.after(() => listener.dispose());

  gated.sourceReady(source, noTasks);
  await delay(30);
  assert.equal(enabledChecks, 1);
  assert.equal(clockTimers, 0);
  const store = new ServerWorkflowStore(file);
  assert.equal((await store.read()).runs.find((r) => r.id === runId)?.status, "sleeping");

  policy.enabled = true;
  await gated.reconcileAll();
  for (let n = 0; n < 100 && (await gated.service.read(scope)).runs.find((r) => r.id === runId)?.status !== "running"; n++) await delay(10);
  assert.equal((await gated.service.read(scope)).runs.find((r) => r.id === runId)?.status, "running");
  assert.ok(clockTimers >= 1);

  await gated.service.execute({ scope, command: { kind: "sleep", runId, wakeAt: 2000 } });
  const noticesBeforeDisable = notices.mock.callCount();
  policy.enabled = false;
  await gated.reconcileAll();
  assert.ok(notices.mock.callCount() > noticesBeforeDisable);
  await assert.rejects(gated.service.read(scope));
  policy.now = 2500;
  const checksAfterDisable = enabledChecks;
  await delay(30);
  assert.equal(enabledChecks, checksAfterDisable);
  assert.equal((await store.read()).runs.find((r) => r.id === runId)?.status, "sleeping");

  // Re-enabling without reconcileAll reconciles on read and wakes the due sleeper.
  policy.enabled = true;
  await gated.service.read(scope);
  for (let n = 0; n < 100 && (await gated.service.read(scope)).runs.find((r) => r.id === runId)?.status !== "running"; n++) await delay(10);
  assert.equal((await gated.service.read(scope)).runs.find((r) => r.id === runId)?.status, "running");
  void create;
});

test("the binary service admits schedules, exact versions, managed webhook deliveries and keyed issue/PR events", async (t) => {
  const { host, policy, service, execute, file } = await setup(t);
  host.sourceReady(source, noTasks);
  const notices = t.mock.fn(() => {});
  const listener = service.onDynamicChange(scope)(notices);
  t.after(() => listener.dispose());
  const definition = { id: "job", version: 1, triggers: [
    { kind: "interval" as const, everyMs: 5000 }, { kind: "daily" as const, minuteUTC: 0 },
    { kind: "webhook" as const, perMinute: 1 }, { kind: "issue" as const, event: "opened" },
    { kind: "pr" as const, event: "merged" },
  ] };
  await execute({ kind: "register", definition });
  await execute(start);
  for (let n = 0; n < 100 && ((await service.read(scope)).runs.length < 3 || notices.mock.callCount() < 4); n++) await delay(10);
  const first = await service.read(scope);
  assert.equal(first.runs.length, 3);
  const manual = first.runs.find((run) => run.startKey.includes("manual"))!;
  assert.ok(manual);
  assert.ok(notices.mock.callCount() >= 4);
  const hook = { kind: "webhook", workflow: "job", version: 1, deliveryId: "h" } as const;
  const activation = { kind: "activateWebhook", workflow: "job", version: 1, ownerApproved: true } as const;
  await assert.rejects(execute(activation));
  policy.webhook = true;
  await assert.rejects(execute(hook));
  await execute(activation);
  await execute(hook);
  await execute(hook);
  await assert.rejects(execute({ ...hook, deliveryId: "new" }));
  policy.webhook = false;
  await assert.rejects(execute(hook));
  for (const [kind, event] of [["issue", "opened"], ["pr", "merged"]] as const) {
    const eventDelivery = { ...hook, kind, event };
    await assert.rejects(execute({ ...eventDelivery, event: "unmatched" }));
    await execute(eventDelivery);
    await execute(eventDelivery);
  }
  await execute({ kind: "register", definition: { ...definition, version: 2, triggers: [] } });
  await execute(start);
  policy.webhook = true;
  await assert.rejects(execute(activation));
  await assert.rejects(execute(hook));
  const after = await service.read(scope);
  assert.equal(after.runs.length, 6);
  assert.ok(after.runs.some(({ id }) => id === manual.id));
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  await assert.rejects(execute({ ...start, workspaceKey: "foreign" } as WorkflowCommand));
});

test("sleepers wake after restart, signals deduplicate, stale answers fail and values persist across runs", async (t) => {
  const { host, create, policy, service, execute } = await setup(t);
  host.sourceReady(source, noTasks);
  await execute(register);
  await execute(start);
  const runId = (await service.read(scope)).runs[0]!.id;
  await execute({ kind: "ask", runId, question: "Continue?" });
  const questionId = (await service.read(scope)).runs[0]!.questionId!;
  await assert.rejects(execute({ kind: "answer", runId, questionId: "stale", answer: false }));
  await execute({ kind: "answer", runId, questionId, answer: true });
  const signal = { kind: "signal", channel: "ready", signalKey: "a", payload: 42 } as const;
  await execute(signal);
  await execute(signal);
  assert.equal((await service.read(scope)).signals.length, 1);
  await execute({ kind: "wait", runId, channel: "ready" });
  await execute({ kind: "set", namespace: "cache", name: "review", value: { approved: false } });
  await execute({ kind: "sleep", runId, wakeAt: 2500 });
  await assert.rejects(execute({ kind: "resume", runId }));
  await host.dispose();
  policy.now = 2501;
  const reopened = create();
  t.after(() => reopened.dispose());
  reopened.sourceReady(source, noTasks);
  for (let n = 0; n < 100 && (await reopened.service.read(scope)).runs[0]?.status !== "running"; n++) await delay(10);
  const state = await reopened.service.read(scope);
  assert.equal(state.runs[0]?.id, runId);
  assert.equal(state.runs[0]?.status, "running");
  assert.equal(state.runs[0]?.result, 42);
  assert.deepEqual(state.kv[0]?.value, { approved: false });
  await reopened.service.execute({ scope, command: { kind: "cancel", runId } });
  await assert.rejects(reopened.service.execute({ scope, command: { kind: "resume", runId } }));
});

test("independent Hosts retain each other's writes, skip no-op replacements and recheck a queued lease", async (t) => {
  const { host, file, execute, service } = await setup(t);
  host.sourceReady(source, noTasks);
  await execute(register);
  const second = new ServerWorkflowEngine(new ServerWorkflowStore(file), { workspacePath: "/other" });
  await Promise.all(Array.from({ length: 8 }, (_, n) => n % 2
    ? second.set("shared", String(n), n)
    : execute({ kind: "set", namespace: "shared", name: String(n), value: n })));
  assert.equal((await second.entries("shared")).length, 4);
  assert.equal((await service.read(scope)).kv.length, 4);
  const before = await stat(file);
  await second.tick();
  assert.equal((await stat(file)).ino, before.ino);
  let queued!: Promise<unknown>;
  await withFileLock(file, async () => {
    queued = assert.rejects(execute(start));
    await delay(15);
    host.sourceReleased(source);
  });
  await queued;
  assert.deepEqual((await new ServerWorkflowStore(file).read()).runs, []);
  await writeFile(file, '{"format":777}');
  host.sourceReady(source, noTasks);
  await assert.rejects(execute(start));
  assert.equal(await readFile(file, "utf8"), '{"format":777}');
});

test("explicit subagent inspection validates both task reads and projects visible text and canonical PRs only", async (t) => {
  const { host, service, execute, file } = await setup(t);
  const link = { host: "github.com", owner: "test", repo: "repo", number: 12, url: "https://github.com/test/repo/pull/12" };
  const updatedLink = { host: "github.com", owner: "test", repo: "repo", number: 19, url: "https://github.com/test/repo/pull/19" };
  const child = { workspacePath: scope.workspacePath, taskId: "child", parentTaskId: "parent", pullRequests: [link, { ...link, url: "file:///secret" }] } as OrvletTaskMeta;
  const next: OrvletTaskMeta = { ...child, pullRequests: [updatedLink, { ...link, url: "file:///secret" }] };
  const taskRead = t.mock.fn(async () => ({ meta: next, messages: [
    { role: "assistant" as const, content: "Visible result", timestamp: 0, thought: "private" },
    { role: "user" as const, content: "private", timestamp: 1 },
  ] }));
  host.sourceReady(source, { getTaskMeta: async () => child, getTaskSnapshot: taskRead });
  await execute(register);
  await execute(start);
  const runId = (await service.read(scope)).runs[0]!.id;
  const inspect = () => service.inspectSubagent({ scope, runId, taskId: "child" });
  assert.equal(taskRead.mock.callCount(), 0);
  const detail = await inspect();
  assert.equal(detail.transcript[0]?.text, "Visible result");
  assert.deepEqual(detail.pullRequests, [{ url: updatedLink.url, title: "test/repo#19" }]);
  assert.doesNotMatch(JSON.stringify(detail), /private|secret|pull\/12/u);
  assert.doesNotMatch(await readFile(file, "utf8"), /Visible result|private/u);
  // Clearing pullRequests on snapshot.meta does not fall back to pre-snapshot child metadata.
  next.pullRequests = undefined;
  assert.deepEqual((await inspect()).pullRequests, []);
  next.workspaceIdentity = "foreign";
  await assert.rejects(inspect());
  next.workspaceIdentity = scope.workspacePath;
  await assert.rejects(inspect());
  child.workspaceIdentity = scope.workspacePath;
  await assert.rejects(inspect());
  child.workspaceIdentity = undefined;
  child.parentTaskId = "   ";
  await assert.rejects(inspect());
  child.parentTaskId = "child";
  await assert.rejects(inspect());
  assert.equal(taskRead.mock.callCount(), 4);
});

test("the controller grants the lease only after a successful snapshot and invalidates an offline refresh", async (t) => {
  const { host, service, execute } = await setup(t);
  let online = true;
  let indexRead = Promise.reject<never[]>(Error("Workspace unavailable"));
  const tasks = {
    ...noTasks, listTasks: () => indexRead, listPinnedTasks: async () => [], listArchivedTasks: async () => [],
  } as unknown as IOrvletTaskService;
  const runtime = createWindowHostControllerRuntime({
    createId: () => "snapshot", resolveSource: () => ({
      scope: source, taskService: tasks, sourceAvailability: online ? "online" : "offline",
    }),
    onSourceReady: host.sourceReady, onSourceReleased: host.sourceReleased,
  });
  t.after(() => runtime.dispose());
  const request = () => runtime.service.listTaskList({ kind: "active", sortBy: "updated", workspaceScopes: [scope] });
  await request();
  await assert.rejects(service.read(scope));
  indexRead = Promise.resolve([]);
  await request();
  await execute(register);
  assert.equal((await service.read(scope)).definitions.length, 1);
  runtime.disconnectSource(source);
  await assert.rejects(service.read(scope));
  const delayed = Promise.withResolvers<never[]>();
  indexRead = delayed.promise;
  const pending = request();
  await delay(0);
  online = false;
  await request();
  delayed.resolve([]);
  await pending;
  await assert.rejects(service.read(scope));
  online = true;
  await request();
  assert.equal((await service.read(scope)).definitions.length, 1);
  runtime.removeSource(source);
  await assert.rejects(service.read(scope));
});
