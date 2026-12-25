import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import { V4_WIRE_PROTOCOL_VERSION, type ConversationSnapshot, type ToolCallRow } from "@orvlet/shared/orvlet-protocol-v4";
import { agentPresenceConnectionTarget, useAgentPresence } from "../src/file-editor/useAgentPresence.js";
import { acquireSessionsIndex, releaseSessionsIndex, listLiveSessionsIndexes } from "../src/v4/sessionsIndexRegistry.js";
import { resolveWorkspaceRemoteSessionId } from "../src/lib/workspaceServiceResolver.js";
import { acquireWorkspaceConnection } from "../src/v4/workspaceConnectionRegistry.js";

test("mounted caret projections follow endpoint and identity, and hide old file and owner during render", async () => {
  const dom = new JSDOM("<div id='root'></div>");
  const names = ["window", "document", "IS_REACT_ACT_ENVIRONMENT"];
  const prior = names.map(name => Object.getOwnPropertyDescriptor(globalThis, name));
  names.forEach(name => Object.defineProperty(globalThis, name, { configurable: true, value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : (dom.window as unknown as Record<string, unknown>)[name] }));
  const root = createRoot(dom.window.document.getElementById("root")!);
  const calls: Array<{ workspaceIdentity?: string; sessionId?: string }> = [];
  let sub = 0;
  const service = {
    async helloConversationV4() { return { kind: "hello", protocolVersion: V4_WIRE_PROTOCOL_VERSION, connectionId: "caret-test", clientMode: "desktop-continuous", deliveryProfile: "continuous", serverTime: Date.now(), capabilities: { nativeDialogs: false, localTerminal: false, binaryFrames: false, compression: "none" }, auth: {} }; },
    async initializeConversationV4() {},
    async subscribeSessionsIndexV4(input: { workspaceIdentity?: string }) { calls.push(input); return { ack: { subscriptionId: `index-${++sub}`, mode: "snapshot", logEpoch: "epoch" } }; },
    async subscribeConversationV4(input: { workspaceIdentity?: string; sessionId?: string }) { calls.push(input); return { ack: { subscriptionId: `conversation-${++sub}`, mode: "snapshot", logEpoch: "epoch" } }; },
    async unsubscribeSessionsIndexV4() {}, async unsubscribeConversationV4() {},
    onDynamicSessionsIndexFrame() { return () => ({ dispose() {} }); },
    onDynamicConversationFrame() { return () => ({ dispose() {} }); },
    onAgentRuntimeRestarted() { return { dispose() {} }; },
  } as unknown as NonNullable<Parameters<typeof useAgentPresence>[0]["agentService"]>;
  const scope = { workspaceKey: "project:a", workspacePath: "/same", workspaceIdentity: "project:a", endpointKey: "remote:a" };
  const index = acquireSessionsIndex(scope, service);
  const connection = acquireWorkspaceConnection({ workspacePath: "/same", workspaceIdentity: "project:a", remoteSessionId: "remote:a" }, service);
  connection.activateRemoteService();
  const lease = connection.layer.acquire("actor:a");
  let input: Parameters<typeof useAgentPresence>[0] = { agentService: service, workspacePath: "/same", workspaceIdentity: "project:a", remoteSessionId: "remote:a", filePath: "/same/file.ts" };
  const renders: Array<{ owner: string | undefined; file: string; actors: string[] }> = [];
  function Harness() { const result = useAgentPresence(input); renders.push({ owner: input.workspaceIdentity, file: input.filePath, actors: result.map(p => p.actorId) }); return null; }
  try {
    await act(async () => { await new Promise<void>(resolve => setImmediate(resolve)); });
    // Public stores receive typed projection fixtures, as other projection unit tests do. The real
    // registries, shared lease routing, hook, and focus derivation run without a native Host.
    const indexSub = `index-1`;
    index.handleFrame({ topic: "sessions-index/project:a", subscriptionId: indexSub, fromSeq: 0, toSeq: 1, sentAt: new Date().toISOString(), payload: { kind: "snapshot", snapshot: { protocolVersion: 1, workspaceId: "project:a", logEpoch: "epoch", sessions: [{ sessionId: "actor:a", workspaceId: "project:a", title: "A", phase: "running", sessionEnded: false, hasBackgroundWork: false, lastActivityAt: Date.now(), createdAt: 0 }] } } }, { deliveryKind: "initial" });
    const row = { rowId: 1, turnId: "turn", createdAt: Date.now(), createdAtSeq: 1, kind: "toolCall", toolCallId: "read:a", toolName: "Read", status: "running", input: { file_path: "file.ts", offset: 4 }, inputText: '{"file_path":"file.ts","offset":4}', startedAt: Date.now() } as ToolCallRow;
    const snapshot = { protocolVersion: 1, sessionId: "actor:a", logEpoch: "epoch", seq: 1, revision: 1, control: {}, availability: {}, inputRouting: {}, config: {}, usage: {}, queue: { items: [] }, pendingInteractions: [], pendingCommands: [], backgroundWorks: [], goal: null, plan: null, rows: { window: [row], firstRowId: 1, totalCount: 1 } } as unknown as ConversationSnapshot;
    lease.store.handleFrame({ topic: "conversation/actor:a", subscriptionId: lease.store.getState().subscriptionId!, fromSeq: 0, toSeq: 1, sentAt: new Date().toISOString(), payload: { kind: "snapshot", snapshot } }, { deliveryKind: "initial" });
    await act(async () => root.render(createElement(Harness)));
    assert.deepEqual(renders.at(-1)?.actors, ["actor:a"]);
    assert.ok(listLiveSessionsIndexes().some(s => s.workspaceIdentity === "project:a" && s.endpointKey === "remote:a"));
    assert.equal(calls.filter(c => c.sessionId === "actor:a").length, 1, "hook must reuse the task pane's remote conversation lease");
    renders.length = 0;
    input = { ...input, filePath: "/same/other.ts" };
    await act(async () => root.render(createElement(Harness)));
    assert.ok(renders.length > 0 && renders.every(r => r.actors.length === 0), "file switch must hide old caret on the first render");
    input = { ...input, filePath: "/same/file.ts" };
    await act(async () => root.render(createElement(Harness)));
    assert.deepEqual(renders.at(-1)?.actors, ["actor:a"]);
    renders.length = 0;
    input = { ...input, remoteSessionId: "remote:other" };
    await act(async () => root.render(createElement(Harness)));
    assert.ok(renders.length > 0 && renders.every(r => r.actors.length === 0), "same identity at another endpoint cannot reuse A's presence");
    assert.ok(listLiveSessionsIndexes().some(s => s.workspaceIdentity === "project:a" && s.endpointKey === "remote:other"));
    renders.length = 0;
    input = { ...input, workspaceIdentity: "project:b", remoteSessionId: "remote:b" };
    await act(async () => root.render(createElement(Harness)));
    assert.ok(renders.length > 0 && renders.every(r => r.actors.length === 0), "same path at another owner must never render A's presence");
    assert.ok(listLiveSessionsIndexes().some(s => s.workspaceIdentity === "project:b" && s.endpointKey === "remote:b"));
    assert.ok(calls.some(c => c.workspaceIdentity === "project:b"));
    assert.equal(calls.filter(c => c.sessionId === "actor:a").length, 1, "old actor must not be leased under new owner");
    input = { ...input, agentService: null };
    await act(async () => root.render(createElement(Harness)));
    assert.deepEqual(renders.at(-1)?.actors, []);
  } finally {
    await act(async () => root.unmount());
    lease.release(); connection.layer.dispose(); connection.release(); releaseSessionsIndex(scope, index);
    names.forEach((name, i) => { const old = prior[i]; if (old) Object.defineProperty(globalThis, name, old); else Reflect.deleteProperty(globalThis, name); });
    dom.window.close();
  }
});


test("caller pairs ready resolved service with live identity endpoint despite absent or stale preferred id", () => {
  const service = {} as NonNullable<Parameters<typeof useAgentPresence>[0]["agentService"]>;
  const state = { sessionsById: { "remote:live": { services: {} } }, sessionIdByWorkspaceIdentity: { "project:a": "remote:live" }, sessionIdByWorkspacePath: {} };
  for (const preferred of [undefined, "remote:stale"]) {
    const resolved = resolveWorkspaceRemoteSessionId({ workspacePath: "/same", workspaceIdentity: "project:a", ...(preferred ? { remoteSessionId: preferred } : {}) }, state);
    const target = agentPresenceConnectionTarget({ rpcReady: true, isRemoteTarget: true, remoteSessionId: resolved, services: { orvletAgentService: service } });
    assert.equal(target.agentService, service);
    assert.equal(target.remoteSessionId, "remote:live");
  }
  assert.equal(agentPresenceConnectionTarget({ rpcReady: false, isRemoteTarget: true, remoteSessionId: "remote:live", services: { orvletAgentService: service } }).agentService, null);
  assert.equal(agentPresenceConnectionTarget({ rpcReady: true, isRemoteTarget: true, remoteSessionId: null, services: { orvletAgentService: service } }).agentService, null);
  assert.deepEqual(agentPresenceConnectionTarget({ rpcReady: true, isRemoteTarget: false, remoteSessionId: null, services: { orvletAgentService: service } }), { agentService: service });
});
