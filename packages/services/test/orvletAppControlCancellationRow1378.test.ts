import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { Emitter } from "@orvlet/rpc";
import type { OrvletProtocolMessage, OrvletAppControlResponse } from "@orvlet/shared";
import { createOrvletAgentService } from "../src/orvlet-agent/orvletAgentService.js";
import { OrvletAgentProcessManager } from "../src/orvlet-agent/orvletAgentProcessManager.js";
import { OrvletProtocolClient } from "../src/orvlet-agent/orvletProtocolClient.js";
import type { OrvletProtocolTransport, OrvletProtocolTransportClosedEvent } from "../src/orvlet-agent/orvletProtocolTransport.js";
const workspace = { workspacePath: "/private/owned", workspaceKey: "/private/owned" };
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
function memoryClient() {
  const incoming = new Emitter<OrvletProtocolMessage>(); const closed = new Emitter<OrvletProtocolTransportClosedEvent>(); const sent: OrvletProtocolMessage[] = [];
  const transport: OrvletProtocolTransport = { kind: "memory", onMessage: incoming.event, onClose: closed.event, async send(message) { sent.push(message); if ("method" in message && "id" in message && message.method === "session/list") queueMicrotask(() => incoming.fire({ id: message.id, result: { sessions: [] } })); }, dispose() { incoming.dispose(); closed.dispose(); } };
  return { client: new OrvletProtocolClient(transport), incoming, closed, sent };
}
test("same-client exact identities cancel only their waiter; close cleans up and late idle cannot respond", async () => {
  const first = memoryClient(); const second = memoryClient(); const replacementClient = memoryClient(); let current = first.client;
  const replacement = mock.method(OrvletAgentProcessManager.prototype, "getExistingClient", () => current);
  const pending = new Map<string, { signal: AbortSignal; finish(): void }>(); let subscriptions = 0;
  const service = createOrvletAgentService({ appControl: request => {
    assert.ok(request.signal); const signal = request.signal; subscriptions++;
    return new Promise<OrvletAppControlResponse>(resolve => {
      let settled = false; const cleanup = () => { if (settled) return false; settled = true; subscriptions--; signal.removeEventListener("abort", abort); return true; };
      const abort = () => { cleanup(); };
      pending.set(request.requestId, { signal, finish() { cleanup(); resolve({ ok: true, taskIdle: true, message: "Target idle" }); } });
      if (signal.aborted) abort(); else signal.addEventListener("abort", abort, { once: true });
    });
  } });
  const wait = (c: ReturnType<typeof memoryClient>, requestId: string, sessionId = "sender") => c.incoming.fire({ id: "wire-" + requestId, method: "interaction/appControl", params: { workspace, sessionId, requestId, operation: { kind: "wait_task_idle", taskId: "target" } } });
  const cancel = (c: ReturnType<typeof memoryClient>, requestId: string, sessionId = "sender", scope = workspace) => c.incoming.fire({ method: "interaction/appControlCancelled", params: { workspace: scope, sessionId, requestId } });
  try {
    await service.listSessions({ workspacePath: workspace.workspacePath, runtimePolicy: "existing-only" });
    current = second.client; await service.listSessions({ workspacePath: "/private/other", runtimePolicy: "existing-only" }); current = first.client;
    wait(first, "wait-one"); wait(first, "wait-two"); await tick(); assert.equal(subscriptions, 2);
    cancel(first, "wait-one", "wrong-session"); cancel(first, "unknown"); cancel(first, "wait-one", "sender", { workspacePath: "/other", workspaceKey: "/other" }); cancel(second, "wait-one");
    assert.equal(pending.get("wait-one")?.signal.aborted, false);
    wait(first, "wait-one"); await tick(); assert.equal(subscriptions, 2); assert.ok(first.sent.some(m => "error" in m));
    cancel(first, "wait-one"); await tick(); assert.equal(subscriptions, 1); assert.equal(pending.get("wait-two")?.signal.aborted, false);
    pending.get("wait-one")?.finish(); await tick(); assert.equal(first.sent.filter(m => "id" in m && m.id === "wire-wait-one" && "result" in m).length, 0);
    pending.get("wait-two")?.finish(); await tick(); assert.equal(subscriptions, 0); assert.ok(first.sent.some(m => "id" in m && m.id === "wire-wait-two" && "result" in m)); cancel(first, "wait-two");
    wait(first, "wait-close"); await tick(); first.closed.fire({ reason: "Owned client closed" }); await tick(); assert.equal(subscriptions, 0); first.client.dispose();
    current = replacementClient.client; await service.listSessions({ workspacePath: workspace.workspacePath, runtimePolicy: "existing-only" }); wait(replacementClient, "wait-one"); await tick(); cancel(first, "wait-one"); assert.equal(pending.get("wait-one")?.signal.aborted, false);
    replacementClient.closed.fire({ reason: "Replacement closed" }); await tick(); assert.equal(subscriptions, 0);
  } finally { replacement.mock.restore(); first.client.dispose(); second.client.dispose(); replacementClient.client.dispose(); await service.disposeAllAndWait(); }
});

test("public workspace invalidation aborts before close and rejects stale-client cancellation", async () => {
  const first = memoryClient(); const next = memoryClient(); let current = first.client;
  const existing = mock.method(OrvletAgentProcessManager.prototype, "getExistingClient", () => current);
  let releaseDispose!: () => void;
  const disposal = mock.method(OrvletAgentProcessManager.prototype, "disposeWorkspace", () => new Promise<void>(resolve => { releaseDispose = resolve; }));
  const callbacks: Array<{ signal: AbortSignal; finish(): void }> = [];
  const service = createOrvletAgentService({ appControl: request => new Promise<OrvletAppControlResponse>(resolve => {
    assert.ok(request.signal);
    callbacks.push({ signal: request.signal, finish: () => resolve({ ok: true, taskIdle: true, message: "Late target idle" }) });
  }) });
  const wait = (c: ReturnType<typeof memoryClient>) => c.incoming.fire({ id: "wire-owned", method: "interaction/appControl", params: { workspace, sessionId: "sender", requestId: "owned", operation: { kind: "wait_task_idle", taskId: "target" } } });
  try {
    await service.listSessions({ workspacePath: workspace.workspacePath, runtimePolicy: "existing-only" });
    wait(first); await tick(); assert.equal(callbacks.length, 1);
    const invalidating = service.disposeWorkspace({ workspacePath: workspace.workspacePath });
    assert.equal(callbacks[0]?.signal.aborted, true);
    // No transport close has been emitted: invalidation itself must abort the waiter.
    callbacks[0]?.finish(); await tick();
    assert.equal(first.sent.filter(m => "id" in m && m.id === "wire-owned" && "result" in m).length, 0);
    releaseDispose(); await invalidating;
    current = next.client;
    await service.listSessions({ workspacePath: workspace.workspacePath, runtimePolicy: "existing-only" });
    wait(next); await tick();
    first.incoming.fire({ method: "interaction/appControlCancelled", params: { workspace, sessionId: "sender", requestId: "owned" } });
    assert.equal(callbacks[1]?.signal.aborted, false);
    next.incoming.fire({ method: "interaction/appControlCancelled", params: { workspace, sessionId: "sender", requestId: "owned" } });
    assert.equal(callbacks[1]?.signal.aborted, true); callbacks[1]?.finish(); await tick();
    assert.equal(next.sent.filter(m => "id" in m && m.id === "wire-owned" && "result" in m).length, 0);
  } finally { existing.mock.restore(); disposal.mock.restore(); first.client.dispose(); next.client.dispose(); await service.disposeAllAndWait(); }
});
for (const mode of ["synchronous", "asynchronous"] as const) test(`callback failure returns failed and releases active key (${mode})`, async () => {
  const c = memoryClient(); const existing = mock.method(OrvletAgentProcessManager.prototype, "getExistingClient", () => c.client); let calls = 0;
  const service = createOrvletAgentService({ appControl: () => {
    calls++;
    if (calls === 1) { const failure = new Error("Owned callback failure"); if (mode === "synchronous") throw failure; return Promise.reject(failure); }
    return Promise.resolve({ ok: true, taskIdle: true, message: "Task idle" });
  } });
  const wait = (id: string) => c.incoming.fire({ id, method: "interaction/appControl", params: { workspace, sessionId: "sender", requestId: "same", operation: { kind: "wait_task_idle", taskId: "target" } } });
  try {
    await service.listSessions({ workspacePath: workspace.workspacePath, runtimePolicy: "existing-only" });
    wait("first"); await tick();
    assert.deepEqual(c.sent.find(m => "id" in m && m.id === "first" && "result" in m), { id: "first", result: { ok: false, code: "failed", message: "Owned callback failure" } });
    wait("second"); await tick(); assert.equal(calls, 2);
    assert.ok(c.sent.some(m => "id" in m && m.id === "second" && "result" in m));
  } finally { existing.mock.restore(); c.client.dispose(); await service.disposeAllAndWait(); }
});
test("equal paths with distinct remote workspace identities cannot cancel an owned wait", async () => {
  const c = memoryClient(); const existing = mock.method(OrvletAgentProcessManager.prototype, "getExistingClient", () => c.client);
  const owner = { workspacePath: workspace.workspacePath, workspaceIdentity: "remote:owner", remoteSessionId: "remote-owner", workspaceKey: "remote:owner" };
  let signal!: AbortSignal; let finish!: () => void;
  const service = createOrvletAgentService({ appControl: request => new Promise<OrvletAppControlResponse>(resolve => { assert.ok(request.signal); signal = request.signal; finish = () => resolve({ ok: true, taskIdle: true, message: "Target idle" }); }) });
  try {
    await service.listSessions({ workspacePath: owner.workspacePath, workspaceIdentity: owner.workspaceIdentity, remoteSessionId: owner.remoteSessionId, runtimePolicy: "existing-only" });
    c.incoming.fire({ id: "remote-wire", method: "interaction/appControl", params: { workspace: owner, sessionId: "sender", requestId: "remote-wait", operation: { kind: "wait_task_idle", taskId: "target" } } });
    await tick(); assert.ok(signal);
    for (const wrong of [{ ...owner, workspaceIdentity: "remote:other", workspaceKey: "remote:other" }, { ...owner, remoteSessionId: "remote-other" }]) {
      c.incoming.fire({ method: "interaction/appControlCancelled", params: { workspace: wrong, sessionId: "sender", requestId: "remote-wait" } });
      assert.equal(signal.aborted, false);
    }
    c.incoming.fire({ method: "interaction/appControlCancelled", params: { workspace: owner, sessionId: "sender", requestId: "remote-wait" } });
    assert.equal(signal.aborted, true); finish(); await tick();
    assert.equal(c.sent.filter(m => "id" in m && m.id === "remote-wire" && "result" in m).length, 0);
  } finally { existing.mock.restore(); c.client.dispose(); await service.disposeAllAndWait(); }
});
