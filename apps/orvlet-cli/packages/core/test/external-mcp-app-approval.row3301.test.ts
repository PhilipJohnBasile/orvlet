// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import assert from "node:assert/strict";
import test from "node:test";
import { InMemorySessionEventStore, type ExternalAgentPort, type PermissionBrokerPort, type SessionId } from "@orvlet/contracts";
import { AgentRuntime } from "../src/runtime/agent-runtime.js";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";
import { externalAgentToolOutcome } from "../src/runtime/methods/external-agent-tool-mapping.js";
import { requestExternalAppApproval, type ExternalAppAction } from "../src/runtime/methods/external-mcp-app-approval.js";

test("only completed owner-bound results offer an external app and preserve the structured result", () => {
  const externalApp = {
    externalAppId: "acp_" + "3".repeat(32), serverName: "charts", toolName: "show",
    appResourceUri: "ui://charts/main", appStructuredContentJson: '{"points":3}',
  };
  const row = {
    id: "tool-a", kind: "other" as const, status: "completed" as const, title: "Result", content: [], locations: [],
    meta: { externalApp, orvletMcpApp: externalApp },
  };
  assert.equal(externalAgentToolOutcome(row, "Peer").display, undefined);
  assert.equal(externalAgentToolOutcome({ ...row, status: "failed", externalApp }, "Peer").display, undefined);
  assert.deepEqual(externalAgentToolOutcome({ ...row, externalApp }, "Peer").display, { kind: "mcp_tool", ...externalApp });
});

test("external app approval asks once even under Full access and fails closed after an owner or policy change", async (t) => {
  const owner = {} as ExternalAppAction["owner"];
  const events: Array<Record<string, unknown>> = [];
  const controller = new AbortController();
  let plan = false;
  let restricted = false;
  const fake = {
    externalAgent: { mcpApps: owner, title: "Peer", agentId: "peer", binding: () => ({ executionRole: restricted ? "read-only" : undefined }) },
    externalAgentBindingGeneration: 1,
    getMode: () => "yolo",
    getPlanEnabled: () => plan,
    rootTraceContext: { traceId: "trace" }, sessionId: "task",
    createEvent: (_type: unknown, payload: unknown) => payload,
    appendEvent: async (event: Record<string, unknown>) => { events.push(event); },
  };
  const action: ExternalAppAction = { owner, serverName: "charts", toolName: "refresh", arguments: { n: 4 }, signal: controller.signal };
  const request = t.mock.fn<PermissionBrokerPort["requestPermission"]>(async () => ({ decision: "allow", resolvedAt: new Date() }));
  const ask = (broker: PermissionBrokerPort = { requestPermission: request }) =>
    requestExternalAppApproval(fake as unknown as AgentRuntimeInternal, broker, action);
  assert.equal(await ask(), true);
  assert.equal(request.mock.callCount(), 1);
  assert.equal(events[0]?.optionsPolicy, "no-always-allow");
  assert.deepEqual(events[0]?.input, { agent: "peer", server: "charts", tool: "refresh", arguments: { n: 4 } });
  assert.equal(events[1]?.decision, "allow");
  assert.equal(await ask({ unattended: true, requestPermission: request }), false);
  plan = true;
  assert.equal(await ask(), false);
  plan = false;
  restricted = true;
  assert.equal(await ask(), false);
  restricted = false;
  assert.equal(request.mock.callCount(), 1);
  assert.equal(await ask({ requestPermission: async () => ({ decision: "allow", reviewerApproval: {} as never, resolvedAt: new Date() }) }), false);
  assert.equal(await ask({ requestPermission: async () => { throw Error("no interaction"); } }), false);
  assert.equal(await ask({ requestPermission: async () => {
    fake.externalAgentBindingGeneration++;
    return { decision: "allow", resolvedAt: new Date() };
  } }), false);
  assert.equal(events.at(-1)?.decision, "deny");
  controller.abort();
  assert.equal(await ask(), false);
});

test("external app approval enforces shutdown, branchGeneration, subagent_child, and localOnly fences", async (t) => {
  const owner = {} as ExternalAppAction["owner"];
  const events: Array<{ type: unknown; payload: Record<string, unknown> }> = [];
  let shutdownController = new AbortController();
  let mode = "yolo";
  const fake = {
    externalAgent: { mcpApps: owner, title: "Peer", agentId: "peer", binding: () => ({}) },
    externalAgentBindingGeneration: 1,
    branchGeneration: 0,
    shuttingDown: false,
    get shutdownSignal() { return shutdownController.signal; },
    config: { taskType: "interactive" as string | undefined, phoneControl: undefined as { localOnly?: boolean } | undefined },
    getMode: () => mode,
    getPlanEnabled: () => false,
    rootTraceContext: { traceId: "trace" },
    sessionId: "task",
    createEvent: (type: unknown, payload: Record<string, unknown>) => ({ type, payload }),
    appendEvent: async (event: { type: unknown; payload: Record<string, unknown> }) => { events.push(event); },
  };
  const makeAction = () => ({
    owner, serverName: "charts", toolName: "refresh", arguments: { n: 1 }, signal: new AbortController().signal,
  });
  const allowBroker = t.mock.fn<PermissionBrokerPort["requestPermission"]>(async (_req, opts) => {
    assert.equal(opts?.signal?.aborted, false);
    return { decision: "allow", resolvedAt: new Date() };
  });
  const ask = (broker: PermissionBrokerPort = { requestPermission: allowBroker }) =>
    requestExternalAppApproval(fake as unknown as AgentRuntimeInternal, broker, makeAction());

  // Positive baseline on an active interactive task.
  assert.equal(await ask(), true);
  assert.equal(allowBroker.mock.callCount(), 1);
  assert.equal(events.length, 2);
  assert.equal(events[1]?.payload.decision, "allow");

  // Refused pre-checks: subagent_child, phoneControl.localOnly, mode="plan", shuttingDown=true.
  events.length = 0;
  fake.config.taskType = "subagent_child";
  assert.equal(await ask(), false);
  fake.config.taskType = "interactive";

  fake.config.phoneControl = { localOnly: true };
  assert.equal(await ask(), false);
  fake.config.phoneControl = undefined;

  mode = "plan";
  assert.equal(await ask(), false);
  mode = "yolo";

  fake.shuttingDown = true;
  assert.equal(await ask(), false);
  fake.shuttingDown = false;
  assert.equal(allowBroker.mock.callCount(), 1, "refused pre-checks must not call the broker");
  assert.equal(events.length, 0, "refused pre-checks must not emit permission events");

  // Mid-approval branchGeneration bump (rewind/clear) denies and still resolves the prompt.
  events.length = 0;
  assert.equal(await ask({
    requestPermission: async () => {
      fake.branchGeneration += 1;
      return { decision: "allow", resolvedAt: new Date() };
    },
  }), false);
  assert.equal(events.length, 2);
  assert.equal(events[1]?.payload.decision, "deny");

  // Mid-approval localOnly activation denies and still resolves the prompt.
  events.length = 0;
  assert.equal(await ask({
    requestPermission: async () => {
      fake.config.phoneControl = { localOnly: true };
      return { decision: "allow", resolvedAt: new Date() };
    },
  }), false);
  fake.config.phoneControl = undefined;
  assert.equal(events.length, 2);
  assert.equal(events[1]?.payload.decision, "deny");

  // Mid-approval runtime shutdown aborts the broker signal, denies even on allow, and skips final appendEvent.
  events.length = 0;
  const seenSignal = Promise.withResolvers<AbortSignal | undefined>();
  const releaseBroker = Promise.withResolvers<void>();
  const pending = ask({
    requestPermission: async (_req, opts) => {
      seenSignal.resolve(opts?.signal);
      await releaseBroker.promise;
      return { decision: "allow", resolvedAt: new Date() };
    },
  });
  const brokerSignal = await seenSignal.promise;
  assert.ok(brokerSignal);
  assert.equal(brokerSignal.aborted, false);
  fake.shuttingDown = true;
  shutdownController.abort();
  assert.equal(brokerSignal.aborted, true, "shutdownSignal must abort in-flight broker requests");
  releaseBroker.resolve();
  assert.equal(await pending, false);
  assert.equal(events.length, 1, "final PermissionResolved appendEvent is skipped when shutting down");
});

test("real AgentRuntime.beginShutdown aborts pending external app approval and refuses subsequent ones", async (t) => {
  const owner = {} as ExternalAppAction["owner"];
  const externalAgent = {
    agentId: "peer", title: "Peer", mcpApps: owner,
    binding: () => ({ version: 1 as const, agentId: "peer", title: "Peer", useWorktree: false }),
    prepareWorkingDirectory: async () => ({ cwd: ".", createdWorktree: false }),
    runTurn: async () => ({ stopReason: "end_turn" as const }),
    close: async () => {},
  } as unknown as ExternalAgentPort;
  const asked = Promise.withResolvers<AbortSignal | undefined>();
  const release = Promise.withResolvers<void>();
  let calls = 0;
  const broker: PermissionBrokerPort = {
    requestPermission: async (_req, opts) => {
      calls += 1;
      if (calls === 1) return { decision: "allow", resolvedAt: new Date() };
      asked.resolve(opts?.signal);
      await release.promise;
      return { decision: "allow", resolvedAt: new Date() };
    },
  };
  const runtime = new AgentRuntime("ext-app-shutdown" as SessionId, { mcp: { enabled: false }, mode: "yolo" } as never, {
    eventStore: new InMemorySessionEventStore(),
    permissionBroker: broker,
    externalAgent,
    modelFactory: () => { throw new Error("No model request needed"); },
  });
  t.after(() => runtime.beginShutdown());
  const action = () => ({
    owner, serverName: "charts", toolName: "refresh", arguments: {}, signal: new AbortController().signal,
  });
  // Positive path before shutdown.
  assert.equal(await runtime.approveExternalAppAction(action()), true);
  // Pending approval aborts when beginShutdown() fires.
  const inflight = runtime.approveExternalAppAction(action());
  const signal = await asked.promise;
  assert.equal(signal?.aborted, false);
  runtime.beginShutdown();
  assert.equal(signal?.aborted, true);
  release.resolve();
  assert.equal(await inflight, false);
  // Subsequent approval refuses without calling broker.
  assert.equal(await runtime.approveExternalAppAction(action()), false);
  assert.equal(calls, 2);
});
