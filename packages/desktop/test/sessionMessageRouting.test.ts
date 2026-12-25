import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { HostMessageTypes, HostResponseTypes } from "@orvlet/shared";

test("Main routes only within the sender workspace and correlates the receiving Host's receipt", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-mailbox-"));
  const savedEnv = process.env.ORVLET_ENV;
  const savedLog = process.env.ORVLET_E2E_RUNTIME_LOG_DIR;
  process.env.ORVLET_ENV = "test";
  process.env.ORVLET_E2E_RUNTIME_LOG_DIR = dir;
  t.after(async () => {
    if (savedEnv === undefined) delete process.env.ORVLET_ENV;
    else process.env.ORVLET_ENV = savedEnv;
    if (savedLog === undefined) delete process.env.ORVLET_E2E_RUNTIME_LOG_DIR;
    else process.env.ORVLET_E2E_RUNTIME_LOG_DIR = savedLog;
    await rm(dir, { recursive: true, force: true });
  });
  const { TaskRealtimeBus } = await import("../src/main/taskRealtimeBus.js");
  const bus = new TaskRealtimeBus({ logger: { info() {}, warn() {} } });
  const register = (hostId: string, windowId: number) => {
    const messages: unknown[] = [];
    const child = Object.assign(new EventEmitter(), {
      postMessage: (message: unknown) => messages.push(message),
    });
    bus.registerHost({ hostId, windowId, workspaceKeys: ["/repo"], child: child as never });
    t.after(() => bus.unregisterHost(hostId));
    return { messages, send: (message: unknown) => child.emit("message", message) };
  };
  const source = register("source", 1);
  const target = register("target", 2);
  const request = {
    workspaceKey: "/repo",
    fromSessionId: "from",
    toSessionId: "to",
    requestId: "r1",
    messageId: "m1",
    content: "Hello",
    createdAt: new Date().toISOString(),
  };
  const send = () => source.send({ type: HostResponseTypes.SessionMessageSendRequested, request });
  send();
  const receipt = { status: "success", messageId: "m1", requestId: "r1", sessionId: "from" };
  assert.deepEqual(source.messages.pop(), {
    type: HostMessageTypes.SessionMessageDeliveryResult,
    result: { ...receipt, outcome: "local" },
  });
  target.send({
    type: HostResponseTypes.SessionRouteAnnounce,
    route: { sessionId: "to", workspaceKey: "/repo" },
  });
  send();
  assert.deepEqual(target.messages.pop(), {
    type: HostMessageTypes.SessionMessageDeliver,
    request,
  });
  const result = { ...receipt, outcome: "held" };
  target.send({
    type: HostResponseTypes.SessionMessageDeliverResult,
    result: { ...result, messageId: "wrong" },
  });
  source.send({ type: HostResponseTypes.SessionMessageDeliverResult, result });
  assert.deepEqual(source.messages, []);
  target.send({ type: HostResponseTypes.SessionMessageDeliverResult, result });
  assert.deepEqual(source.messages.pop(), {
    type: HostMessageTypes.SessionMessageDeliveryResult,
    result,
  });
  target.send({ type: HostResponseTypes.SessionMessageDeliverResult, result });
  assert.deepEqual(source.messages, []);
  source.send({
    type: HostResponseTypes.SessionMessageSendRequested,
    request: { ...request, workspaceKey: "other" },
  });
  assert.deepEqual(target.messages, []);
  assert.deepEqual(source.messages.pop(), {
    type: HostMessageTypes.SessionMessageDeliveryResult,
    result: {
      ...receipt,
      status: "failed",
      error: "Sender workspace is no longer active.",
    },
  });
  const remoteKey = "remote:ssh:fixture:/repo";
  const remoteRoute = { workspaceIdentity: remoteKey, workspacePath: "/repo", remoteSessionId: "lease", generation: 7 };
  bus.updateHostWorkspaceKeys("target", ["/repo", remoteKey]);
  bus.updateHostWorkspaceKeys("source", ["/repo", remoteKey]);
  target.send({ type: HostResponseTypes.SessionRouteAnnounce, route: { sessionId: "to", workspaceKey: remoteKey, remoteRoute } });
  const remoteRequest = { ...request, workspaceKey: remoteKey, content: "  exact content  " };
  source.send({ type: HostResponseTypes.SessionMessageSendRequested, request: remoteRequest });
  assert.deepEqual(target.messages.pop(), { type: HostMessageTypes.SessionMessageDeliver, remoteRoute, request: remoteRequest });
  target.send({ type: HostResponseTypes.SessionMessageDeliverResult, result });
  assert.deepEqual(source.messages.pop(), { type: HostMessageTypes.SessionMessageDeliveryResult, result });

});

test("oversized UTF-8 stream batches preserve owner text, sequence and observer gap", async (t) => {
  const { TaskRealtimeBus } = await import("../src/main/taskRealtimeBus.js");
  const bus = new TaskRealtimeBus({ logger: { info() {}, warn() {} } });
  const target = { workspacePath: "/repo", workspaceKey: "/repo", traceId: "run", runId: "run", taskId: "task" };
  type Event = { type: string; reason?: string; fromSeq: number; toSeq: number; ops: { event: { content: string } }[] };
  function register(hostId: string, windowId: number) {
    const events: Event[] = [];
    const child = Object.assign(new EventEmitter(), {
      postMessage(message: { event?: Event }) { if (message.event) events.push(message.event); },
    });
    bus.registerHost({ hostId, windowId, workspaceKeys: ["/repo"], child: child as never });
    t.after(() => bus.unregisterHost(hostId));
    return { child, events };
  }
  const owner = register("owner", 1);
  const observer = register("observer", 2);
  owner.child.emit("message", { type: HostResponseTypes.TaskRunLeaseAcquire, request: { ...target, leaseRequestId: "lease" } });
  const content = "a" + "🙂".repeat(150_000);
  owner.child.emit("message", { type: HostResponseTypes.TaskStreamOpPublish, target,
    op: { kind: "stream_event", event: { type: "agent_message_chunk", taskId: target.taskId, traceId: target.traceId, content } } });
  owner.child.emit("message", { type: HostResponseTypes.TaskRunLeaseRelease, target });
  const batches = owner.events.filter(e => e.type === "task_stream_mirror_batch");
  assert.ok(batches.length > 1);
  assert.equal(batches.flatMap(e => e.ops.map(op => op.event.content)).join(""), content);
  let next = 1;
  for (const batch of batches) {
    assert.equal(batch.fromSeq, next);
    next = batch.toSeq + 1;
    for (const op of batch.ops) assert.ok(op.event.content.isWellFormed());
  }
  assert.ok(observer.events.some(e => e.reason === "stream_mirror_gap"));
  assert.ok(observer.events.every(e => e.type !== "task_stream_mirror_batch"));
});
