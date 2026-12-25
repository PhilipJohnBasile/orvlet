// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import assert from "node:assert/strict";
import test from "node:test";
import type { ExternalAgentTurnHandlers, ExternalAgentUpdate } from "@orvlet/contracts";
import type { AcpAgentConnection } from "../src/external-agent/acp-connection.js";
import { AcpExternalAgent } from "../src/external-agent/acp-external-agent.js";
import { AcpMcpAppOwner, AcpMcpAppSession } from "../src/external-agent/acp-mcp-app-owner.js";
import { mapSessionUpdate } from "../src/external-agent/acp-update-mapper.js";
import { computeExternalMcpAppOriginKey } from "../src/external-agent/mcpAppsForwarding.js";

const serverName = "charts";
const uri = "ui://charts/main";
const extra = "ui://charts/details";
const declaration = { ui: { resourceUri: uri, server: serverName, tool: "show" } };
function peer() {
  const calls: { method: string; args: Record<string, unknown> }[] = [];
  const tools = [
    { name: "show", _meta: { ui: { visibility: ["model"] } } },
    { name: "refresh", _meta: { ui: { visibility: ["app"] } } },
    { name: "ambiguous", _meta: { ui: { visibility: ["app", "invalid"] } } },
  ];
  const connection = {
    isAlive: true, capabilities: {}, newSession: async () => "native-a",
    close: async () => { connection.isAlive = false; },
    prompt: async ({ handlers }: { handlers: ExternalAgentTurnHandlers }) => {
      const rows = new Map();
      mapSessionUpdate({
        sessionUpdate: "tool_call", toolCallId: "row-1", title: "Show chart", kind: "other",
        _meta: { ...declaration, externalAppId: "forged" }, status: "in_progress",
      }, rows, handlers, "Peer");
      mapSessionUpdate({
        sessionUpdate: "tool_call_update", toolCallId: "row-1", status: "completed",
        rawOutput: { structuredContent: { points: 3 } },
      }, rows, handlers, "Peer");
      return { stopReason: "end_turn" };
    },
    async request(method: string, input: unknown) {
      const args = input as Record<string, unknown>;
      calls.push({ method, args });
      if (method === "_mcpApp/readResource") return { contents: [
        { uri: args.uri, mimeType: "text/html;profile=mcp-app", text: "<p>chart</p>" },
      ] };
      if (method === "_mcpApp/listTools") return { tools };
      if (method === "_mcpApp/callTool") return { content: [{ type: "text", text: "updated" }] };
      throw Error("Unexpected request");
    },
  };
  return { connection, calls, tools };
}

test("the live ACP prompt issues the owner handle after completion and releases it on close", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1 });
  const { connection, calls, tools } = peer();
  const startConnection = t.mock.fn(async () => connection as unknown as AcpAgentConnection);
  const agent = new AcpExternalAgent({
    binding: { version: 1, agentId: "charts-peer", title: "Peer", useWorktree: false },
    workspacePath: "/workspace", clientVersion: "test", directoryExists: async () => true,
    resolveLaunch: async () => ({ command: "unused", args: [], env: {}, installHint: "Unused" }), startConnection,
  });
  t.after(() => agent.close());
  const updates: ExternalAgentUpdate[] = [];
  assert.equal(Boolean(agent.mcpApps), false);
  await agent.runTurn({
    cwd: "/workspace", prompt: [{ type: "text", text: "Chart" }], signal: new AbortController().signal,
    handlers: { onUpdate: (update) => updates.push(update), onNotice: () => {}, requestPermission: async () => "cancelled" },
  });
  assert.equal(calls.length, 0);
  const rows = updates.filter((entry) => entry.type === "tool_call");
  assert.equal(rows[0]?.toolCall.externalApp, undefined);
  const app = rows[1]?.toolCall.externalApp;
  assert.ok(app);
  assert.match(app.externalAppId, /^acp_[a-f0-9]{32}$/u);
  assert.equal(app.appStructuredContentJson, '{"points":3}');
  const owner = agent.mcpApps;
  assert.ok(owner);
  const read = { externalAppId: app.externalAppId, serverName, uri };
  const action = { externalAppId: app.externalAppId, serverName, toolName: "refresh", arguments: { points: 4 } };
  const allow = t.mock.fn(async () => true);
  await assert.rejects(owner.readResource({ ...read, serverName: "other" }));
  await assert.rejects(owner.readResource({ ...read, uri: extra }));
  await assert.rejects(owner.callTool(action, allow));
  assert.equal(calls.length, 0);
  assert.equal((await owner.readResource(read)).html, "<p>chart</p>");
  assert.equal((await owner.readResource({ ...read, uri: extra })).uri, extra);
  await assert.rejects(owner.readResource({ ...read, uri: "file:///private" }));
  for (const toolName of ["show", "ambiguous", "unknown"]) {
    assert.equal((await owner.callTool({ ...action, toolName }, allow)).isError, true);
  }
  assert.equal(allow.mock.callCount(), 0);
  assert.equal((await owner.callTool(action, async () => {
    t.mock.timers.tick(1_800_001);
    assert.equal(connection.isAlive, true);
    assert.equal(agent.mcpApps, owner);
    return false;
  })).isError, true);
  assert.equal(connection.isAlive, true, "a pending approval keeps its provider handle alive");
  assert.equal(calls.filter((call) => call.method === "_mcpApp/callTool").length, 0);
  assert.equal((await owner.callTool(action, allow)).content[0]?.text, "updated");
  tools.push(tools[1]!);
  assert.equal((await owner.callTool(action, allow)).isError, true);
  assert.equal(allow.mock.callCount(), 1);
  assert.ok(calls.every((call) => call.args.sessionId === "native-a" && call.args.serverName === serverName));
  assert.deepEqual(calls.find((call) => call.method === "_mcpApp/callTool")?.args,
    { sessionId: "native-a", serverName, toolName: "refresh", arguments: { points: 4 } });
  await agent.close();
  assert.equal(Boolean(agent.mcpApps), false);
  await assert.rejects(owner.readResource(read));
  assert.equal(startConnection.mock.callCount(), 1);
});

test("a wire title cannot supply server authority and disconnect during approval prevents a late call", async () => {
  const { connection, calls } = peer();
  const owner = new AcpMcpAppOwner(connection, "native-a", "/workspace", "peer", () => true);
  const bind = (meta: Record<string, unknown>) => {
    const update = owner.bind({ type: "tool_call", toolCall: {
      id: "duplicate-id", title: "charts · show", status: "completed", kind: "other", content: [], locations: [], meta,
    } });
    return update.type === "tool_call" ? update.toolCall.externalApp : undefined;
  };
  assert.equal(bind({ ui: { resourceUri: uri } }), undefined);
  assert.equal(bind({ orvletMcpApp: declaration }), undefined);
  const first = bind(declaration)!;
  assert.notEqual(first.externalAppId, bind(declaration)?.externalAppId);
  await owner.readResource({ externalAppId: first.externalAppId, serverName, uri });
  const pending = Promise.withResolvers<boolean>();
  const asked = Promise.withResolvers<AbortSignal>();
  const operation = owner.callTool({
    externalAppId: first.externalAppId, serverName, toolName: "refresh", arguments: {},
  }, async (signal) => { asked.resolve(signal); return pending.promise; });
  const signal = await asked.promise;
  owner.dispose();
  assert.equal(signal.aborted, true);
  pending.resolve(true);
  await assert.rejects(operation);
  assert.ok(!calls.some((entry) => entry.method === "_mcpApp/callTool"));
});

test("AcpMcpAppSession resets on (connection, sessionId) drift and rollbackSession resets even when connection is dead", async (t) => {
  // 1. Direct AcpMcpAppSession drift tests (positive reuse + refused drift across sessionId and connection).
  const peerA = peer();
  const peerB = peer();
  const session = new AcpMcpAppSession(() => true, (op) => op);
  const noop: ExternalAgentTurnHandlers = { onUpdate: () => {}, onNotice: () => {}, requestPermission: async () => "cancelled" };
  const seenA1: ExternalAgentUpdate[] = [];
  const hA1 = session.handlers({ ...noop, onUpdate: (u) => seenA1.push(u) }, peerA.connection, "native-a", "/workspace", "peer", "remote:a");
  const ownerA = session.owner;
  assert.ok(ownerA);
  // Same (connection, sessionId, workspaceKey, agentId) reuses the exact owner.
  session.handlers(noop, peerA.connection, "native-a", "/workspace", "peer", "remote:a");
  assert.equal(session.owner, ownerA);
  hA1.onUpdate({
    type: "tool_call",
    toolCall: { id: "tc-1", title: "Show", status: "completed", kind: "other", content: [], locations: [], meta: declaration },
  });
  const appA = seenA1[0]?.type === "tool_call" ? seenA1[0].toolCall.externalApp : undefined;
  assert.ok(appA);
  await ownerA.readResource({ externalAppId: appA.externalAppId, serverName, uri });
  const pendingA = Promise.withResolvers<boolean>();
  const askedA = Promise.withResolvers<AbortSignal>();
  const callA = ownerA.callTool({ externalAppId: appA.externalAppId, serverName, toolName: "refresh", arguments: {} }, async (sig) => {
    askedA.resolve(sig);
    return pendingA.promise;
  });
  const signalA = await askedA.promise;
  assert.equal(signalA.aborted, false);

  // Session ID drift on same connection disposes ownerA and creates a fresh ownerB.
  const seenB: ExternalAgentUpdate[] = [];
  const hB = session.handlers({ ...noop, onUpdate: (u) => seenB.push(u) }, peerA.connection, "native-b", "/workspace", "peer", "remote:a");
  assert.equal(signalA.aborted, true, "sessionId drift must dispose prior owner and abort pending approval");
  pendingA.resolve(true);
  await assert.rejects(callA);
  assert.ok(!peerA.calls.some((c) => c.method === "_mcpApp/callTool"));
  const ownerB = session.owner;
  assert.ok(ownerB && ownerB !== ownerA);
  await assert.rejects(ownerA.readResource({ externalAppId: appA.externalAppId, serverName, uri }));
  hB.onUpdate({
    type: "tool_call",
    toolCall: { id: "tc-2", title: "Show", status: "completed", kind: "other", content: [], locations: [], meta: declaration },
  });
  const appB = seenB[0]?.type === "tool_call" ? seenB[0].toolCall.externalApp : undefined;
  assert.ok(appB);
  assert.equal((await ownerB.readResource({ externalAppId: appB.externalAppId, serverName, uri })).html, "<p>chart</p>");
  assert.equal(peerA.calls.at(-1)?.args.sessionId, "native-b");

  // Connection drift with the same sessionId disposes ownerB and binds ownerC to peerB.
  const seenC: ExternalAgentUpdate[] = [];
  const hC = session.handlers({ ...noop, onUpdate: (u) => seenC.push(u) }, peerB.connection, "native-b", "/workspace", "peer", "remote:a");
  const ownerC = session.owner;
  assert.ok(ownerC && ownerC !== ownerB);
  await assert.rejects(ownerB.readResource({ externalAppId: appB.externalAppId, serverName, uri }));
  hC.onUpdate({
    type: "tool_call",
    toolCall: { id: "tc-3", title: "Show", status: "completed", kind: "other", content: [], locations: [], meta: declaration },
  });
  const appC = seenC[0]?.type === "tool_call" ? seenC[0].toolCall.externalApp : undefined;
  assert.ok(appC);
  assert.equal((await ownerC.readResource({ externalAppId: appC.externalAppId, serverName, uri })).html, "<p>chart</p>");
  assert.equal(peerB.calls.length, 1);

  // 2. AcpExternalAgent.rollbackSession resets appSession on the !connection.isAlive path and recovers cleanly on the next turn.
  const firstPeer = peer();
  const secondPeer = peer();
  secondPeer.connection.newSession = async () => "native-b";
  let launches = 0;
  const startConnection = t.mock.fn(async () => {
    launches += 1;
    return (launches === 1 ? firstPeer.connection : secondPeer.connection) as unknown as AcpAgentConnection;
  });
  const agent = new AcpExternalAgent({
    binding: { version: 1, agentId: "charts-peer", title: "Peer", useWorktree: false },
    workspacePath: "/workspace", clientVersion: "test", directoryExists: async () => true,
    resolveLaunch: async () => ({ command: "unused", args: [], env: {}, installHint: "Unused" }), startConnection,
  });
  t.after(() => agent.close());
  const updates1: ExternalAgentUpdate[] = [];
  await agent.runTurn({
    cwd: "/workspace", prompt: [{ type: "text", text: "Turn 1" }], signal: new AbortController().signal,
    handlers: { onUpdate: (u) => updates1.push(u), onNotice: () => {}, requestPermission: async () => "cancelled" },
  });
  const owner1 = agent.mcpApps;
  const row1 = updates1.find((u) => u.type === "tool_call" && u.toolCall.externalApp);
  const app1 = row1?.type === "tool_call" ? row1.toolCall.externalApp : undefined;
  assert.ok(owner1 && app1);
  await owner1.readResource({ externalAppId: app1.externalAppId, serverName, uri });
  const pending1 = Promise.withResolvers<boolean>();
  const asked1 = Promise.withResolvers<AbortSignal>();
  const call1 = owner1.callTool({ externalAppId: app1.externalAppId, serverName, toolName: "refresh", arguments: {} }, async (sig) => {
    asked1.resolve(sig);
    return pending1.promise;
  });
  const sig1 = await asked1.promise;
  // Simulate dead connection without onExit before rollbackSession().
  firstPeer.connection.isAlive = false;
  const rolled = await agent.rollbackSession();
  assert.equal(rolled.native, false);
  const afterRollback: unknown = agent.mcpApps;
  assert.equal(afterRollback, undefined, "dead-connection rollback must clear stale owner reference immediately");
  assert.equal(sig1.aborted, true, "dead-connection rollback must abort prior owner's lifetime signal");
  pending1.resolve(true);
  await assert.rejects(call1);
  await assert.rejects(owner1.readResource({ externalAppId: app1.externalAppId, serverName, uri }));
  assert.ok(!firstPeer.calls.some((c) => c.method === "_mcpApp/callTool"));

  // Next turn starts fresh connection/session with a working owner.
  const updates2: ExternalAgentUpdate[] = [];
  await agent.runTurn({
    cwd: "/workspace", prompt: [{ type: "text", text: "Turn 2" }], signal: new AbortController().signal,
    handlers: { onUpdate: (u) => updates2.push(u), onNotice: () => {}, requestPermission: async () => "cancelled" },
  });
  const owner2 = agent.mcpApps;
  const row2 = updates2.find((u) => u.type === "tool_call" && u.toolCall.externalApp);
  const app2 = row2?.type === "tool_call" ? row2.toolCall.externalApp : undefined;
  assert.ok(owner2 && owner2 !== owner1 && app2);
  assert.equal((await owner2.readResource({ externalAppId: app2.externalAppId, serverName, uri })).html, "<p>chart</p>");
  assert.equal(secondPeer.calls.at(-1)?.args.sessionId, "native-b");
});

test("AcpExternalAgent propagates workspaceIdentity into AcpMcpAppOwner without path conflation", async (t) => {
  const runFor = async (workspaceIdentity?: string) => {
    const p = peer();
    const agent = new AcpExternalAgent({
      binding: { version: 1, agentId: "charts-peer", title: "Peer", useWorktree: false },
      workspacePath: "/shared/repo",
      ...(workspaceIdentity !== undefined ? { workspaceIdentity } : {}),
      clientVersion: "test",
      directoryExists: async () => true,
      resolveLaunch: async () => ({ command: "unused", args: [], env: {}, installHint: "Unused" }),
      startConnection: async () => p.connection as unknown as AcpAgentConnection,
    });
    t.after(() => agent.close());
    const updates: ExternalAgentUpdate[] = [];
    await agent.runTurn({
      cwd: "/shared/repo", prompt: [{ type: "text", text: "Chart" }], signal: new AbortController().signal,
      handlers: { onUpdate: (u) => updates.push(u), onNotice: () => {}, requestPermission: async () => "cancelled" },
    });
    const row = updates.find((u) => u.type === "tool_call" && u.toolCall.externalApp);
    const app = row?.type === "tool_call" ? row.toolCall.externalApp : undefined;
    assert.ok(app);
    const owner = agent.mcpApps;
    assert.ok(owner instanceof AcpMcpAppOwner);
    return { owner, app };
  };

  const remoteA = await runFor("  remote:ssh:host-a:/shared/repo  ");
  const remoteB = await runFor("remote:ssh:host-b:/shared/repo");
  const blankId = await runFor("   ");

  assert.equal(remoteA.owner.workspaceKey, "remote:ssh:host-a:/shared/repo");
  assert.equal(remoteB.owner.workspaceKey, "remote:ssh:host-b:/shared/repo");
  assert.equal(blankId.owner.workspaceKey, "/shared/repo");

  const keyA = remoteA.owner.originKeyFor(remoteA.app.externalAppId);
  const keyB = remoteB.owner.originKeyFor(remoteB.app.externalAppId);
  const keyLocal = blankId.owner.originKeyFor(blankId.app.externalAppId);
  assert.equal(keyA, computeExternalMcpAppOriginKey({
    workspacePath: "/shared/repo", workspaceIdentity: "remote:ssh:host-a:/shared/repo",
    externalAgentId: "charts-peer", serverName, resourceUri: uri,
  }));
  assert.equal(keyB, computeExternalMcpAppOriginKey({
    workspacePath: "/shared/repo", workspaceIdentity: "remote:ssh:host-b:/shared/repo",
    externalAgentId: "charts-peer", serverName, resourceUri: uri,
  }));
  assert.equal(keyLocal, computeExternalMcpAppOriginKey({
    workspacePath: "/shared/repo", externalAgentId: "charts-peer", serverName, resourceUri: uri,
  }));
  assert.notEqual(keyA, keyB);
  assert.notEqual(keyA, keyLocal);
  assert.notEqual(keyB, keyLocal);

  // Positive read & approved call still succeed with workspaceIdentity threaded.
  assert.equal((await remoteA.owner.readResource({ externalAppId: remoteA.app.externalAppId, serverName, uri })).html, "<p>chart</p>");
  assert.equal((await remoteA.owner.callTool({
    externalAppId: remoteA.app.externalAppId, serverName, toolName: "refresh", arguments: { points: 5 },
  }, async () => true)).content[0]?.text, "updated");
});
