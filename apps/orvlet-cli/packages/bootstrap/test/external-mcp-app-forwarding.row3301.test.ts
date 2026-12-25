// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import assert from "node:assert/strict";
import test from "node:test";
import { InMemorySessionEventStore, type ExternalAgentPort, type SessionId } from "@orvlet/contracts";
import { AgentRuntime } from "@orvlet/core";
import type { OrvletProtocolAgentServerContext } from "../src/orvlet-protocol/server-types.js";
import { callMcpAppTool, readMcpAppCallResult, readMcpAppResource } from "../src/orvlet-protocol/mcp-apps/mcp-app-operations.js";

const sessionId = "task";
const serverName = "charts";
const uri = "ui://charts/main";
const externalAppId = "acp_" + "2".repeat(32);
const request = { sessionId, serverName, externalAppId };
const read = { ...request, uri };
const call = { ...request, toolName: "refresh", arguments: { count: 5 } };

test("typed external app RPC stays on the active task and never falls back to a native server", async (t) => {
  const native = t.mock.fn(async () => ({ contents: [{ uri, mimeType: "text/html;profile=mcp-app", text: "native" }] }));
  const prepare = t.mock.fn(async () => {});
  const execute = t.mock.fn(async () => ({ content: [] }));
  const decision = Promise.withResolvers<boolean>();
  const approve = t.mock.fn(async (action: { owner: unknown; signal: AbortSignal }) => {
    assert.equal(action.owner, owner);
    assert.equal(action.signal.aborted, false);
    return decision.promise;
  });
  const owner: NonNullable<ExternalAgentPort["mcpApps"]> = {
    async readResource(input) {
      assert.deepEqual(input, { externalAppId, serverName, uri });
      return { uri, mimeType: "text/html;profile=mcp-app", html: "external", meta: {} };
    },
    async callTool(input, ask) {
      assert.deepEqual(input, { externalAppId, serverName, toolName: "refresh", arguments: call.arguments });
      const allowed = await ask(new AbortController().signal);
      return { content: [{ type: "text", text: allowed ? "updated" : "declined" }], isError: !allowed };
    },
  };
  const app = {
    externalAgent: {} as { mcpApps?: typeof owner }, readMcpAppResource: native,
    runtime: { prepareMcpAppServers: prepare, executeMcpAppToolCall: execute, approveExternalAppAction: approve },
  };
  const context = { sessions: new Map([[sessionId, { app }]]), deps: {} } as unknown as OrvletProtocolAgentServerContext;
  await assert.rejects(readMcpAppResource(context, read));
  await assert.rejects(callMcpAppTool(context, call));
  app.externalAgent.mcpApps = owner;
  await assert.rejects(readMcpAppResource(context, { ...read, externalAppId: "forged" }));
  await assert.rejects(readMcpAppResource(context, { ...read, sessionId: "other" }));
  await assert.rejects(callMcpAppTool(context, { ...call, agent: "forged" }));
  assert.equal((await readMcpAppResource(context, read)).html, "external");
  const { callId } = await callMcpAppTool(context, call);
  assert.equal(approve.mock.callCount(), 1);
  const poll = (session = sessionId) => readMcpAppCallResult(context, { sessionId: session, callId });
  assert.equal(poll("other").status, "unknown");
  assert.equal(poll().status, "pending");
  decision.resolve(true);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(poll(), { status: "done", result: { content: [{ type: "text", text: "updated" }] } });
  assert.equal(poll().status, "unknown");
  assert.equal(native.mock.callCount() + prepare.mock.callCount() + execute.mock.callCount(), 0);
  assert.equal((await readMcpAppResource(context, { sessionId, serverName, uri })).html, "native");
  assert.equal(native.mock.callCount(), 1);
  assert.equal(prepare.mock.callCount(), 1);
});

test("readMcpAppResource and callMcpAppTool reject when runtime is shutting down and propagate shutdownSignal", async (t) => {
  const native = t.mock.fn(async () => ({ contents: [{ uri, mimeType: "text/html;profile=mcp-app", text: "native" }] }));
  const prepare = t.mock.fn(async () => {});
  const execute = t.mock.fn(async () => ({ content: [{ type: "text", text: "native-ran" }] }));
  const readOwner = t.mock.fn<NonNullable<ExternalAgentPort["mcpApps"]>["readResource"]>(async () => ({
    uri, mimeType: "text/html;profile=mcp-app", html: "external", meta: {},
  }));
  let releaseApproval: ((value: boolean) => void) | undefined;
  let capturedSignal: AbortSignal | undefined;
  const approve = t.mock.fn(async (action: { signal: AbortSignal }) => {
    capturedSignal = action.signal;
    return await new Promise<boolean>((resolve) => { releaseApproval = resolve; });
  });
  let releaseToolAsk: (() => void) | undefined;
  let holdBeforeAsk = false;
  const callOwner = t.mock.fn<NonNullable<ExternalAgentPort["mcpApps"]>["callTool"]>(async (_input, ask) => {
    if (holdBeforeAsk) await new Promise<void>((resolve) => { releaseToolAsk = resolve; });
    const allowed = await ask(new AbortController().signal);
    return { content: [{ type: "text", text: allowed ? "ok" : "denied" }], isError: !allowed };
  });
  const owner: NonNullable<ExternalAgentPort["mcpApps"]> = { readResource: readOwner, callTool: callOwner };
  let shutdownController = new AbortController();
  const runtime = {
    shuttingDown: false,
    get shutdownSignal() { return shutdownController.signal; },
    prepareMcpAppServers: prepare,
    executeMcpAppToolCall: execute,
    approveExternalAppAction: approve,
  };
  const app = { externalAgent: { mcpApps: owner }, readMcpAppResource: native, runtime };
  const context = { sessions: new Map([[sessionId, { app }]]), deps: {} } as unknown as OrvletProtocolAgentServerContext;

  // Refused when shuttingDown is true before entry (both external and native).
  runtime.shuttingDown = true;
  await assert.rejects(readMcpAppResource(context, read), /shutting down/i);
  await assert.rejects(readMcpAppResource(context, { sessionId, serverName, uri }), /shutting down/i);
  await assert.rejects(callMcpAppTool(context, call), /shutting down/i);
  await assert.rejects(callMcpAppTool(context, { sessionId, serverName, toolName: "refresh", arguments: {} }), /shutting down/i);
  assert.equal(readOwner.mock.callCount() + callOwner.mock.callCount() + native.mock.callCount() + prepare.mock.callCount() + execute.mock.callCount(), 0);

  // Refused when shutdown begins while owner.readResource is in flight.
  runtime.shuttingDown = false;
  const releaseRead = Promise.withResolvers<void>();
  app.externalAgent.mcpApps = {
    readResource: async () => {
      await releaseRead.promise;
      return { uri, mimeType: "text/html;profile=mcp-app", html: "late", meta: {} };
    },
    callTool: callOwner,
  };
  const midRead = readMcpAppResource(context, read);
  runtime.shuttingDown = true;
  releaseRead.resolve();
  await assert.rejects(midRead, /has closed/i);

  // Mid-call shutdown: shutdownSignal aborts the approval signal passed to approveExternalAppAction.
  runtime.shuttingDown = false;
  app.externalAgent.mcpApps = owner;
  const started = await callMcpAppTool(context, call);
  assert.equal(approve.mock.callCount(), 1);
  assert.equal(capturedSignal?.aborted, false);
  runtime.shuttingDown = true;
  shutdownController.abort();
  assert.equal(capturedSignal?.aborted, true, "shutdownSignal must abort external app approval signal");
  releaseApproval?.(false);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(readMcpAppCallResult(context, { sessionId, callId: started.callId }).status, "done");

  // Mid-call shutdown before ask() callback fires skips approveExternalAppAction entirely.
  runtime.shuttingDown = false;
  shutdownController = new AbortController();
  holdBeforeAsk = true;
  const started2 = await callMcpAppTool(context, call);
  runtime.shuttingDown = true;
  releaseToolAsk?.();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(approve.mock.callCount(), 1, "shutting down before approval callback must not invoke approveExternalAppAction");
  const res2 = readMcpAppCallResult(context, { sessionId, callId: started2.callId });
  assert.equal(res2.status, "done");
  if (res2.status === "done") assert.equal(res2.result.isError, true);

  // Real AgentRuntime instance: beginShutdown() rejects readMcpAppResource and callMcpAppTool.
  const realRuntime = new AgentRuntime("real-shutdown-op" as SessionId, { mcp: { enabled: false } } as never, {
    eventStore: new InMemorySessionEventStore(),
    modelFactory: () => { throw new Error("No model request needed"); },
  });
  t.after(() => realRuntime.beginShutdown());
  const realReadOwner = t.mock.fn(owner.readResource);
  const realCallOwner = t.mock.fn(owner.callTool);
  const realContext = {
    sessions: new Map([[sessionId, {
      app: {
        externalAgent: { mcpApps: { readResource: realReadOwner, callTool: realCallOwner } },
        readMcpAppResource: native,
        runtime: realRuntime,
      },
    }]]),
    deps: {},
  } as unknown as OrvletProtocolAgentServerContext;
  // Positive read before shutdown on real AgentRuntime.
  assert.equal((await readMcpAppResource(realContext, read)).html, "external");
  assert.equal(realReadOwner.mock.callCount(), 1);
  // Refused after beginShutdown() on real AgentRuntime.
  realRuntime.beginShutdown();
  await assert.rejects(readMcpAppResource(realContext, read), /shutting down/i);
  await assert.rejects(callMcpAppTool(realContext, call), /shutting down/i);
  assert.equal(realReadOwner.mock.callCount(), 1);
  assert.equal(realCallOwner.mock.callCount(), 0);
});
