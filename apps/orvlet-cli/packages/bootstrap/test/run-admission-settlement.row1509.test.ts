// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/run-admission-settlement.row1509.test.ts
// specs/role-budget-administration.md, "Run admission": a reserved run settles with the tokens the
// provider reported for the run's own requests (input, cached input and output), not with the task's
// context-growth figure. Found by the row 1509 Electron run: a member turn whose model reported
// 10,756 tokens settled at 9.
import assert from "node:assert/strict";
import test from "node:test";
import { createRunAdmissionHook } from "../src/orvlet-protocol/run-admission-port.ts";

const WORKSPACE = { workspacePath: "/tmp/project", workspaceKey: "/tmp/project" };

function harness(usage: { totalTokens: number; unknownRequests: number } | "throws") {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const queries: Array<{ sessionID: string; since: number }> = [];
  const context = {
    deps: {
      env: { ORVLET_HOST_RUN_ADMISSION: "1" },
      sessionStore: {
        // The task figure counts only context growth; settlement must not use it.
        queryTaskUsage: async () => ({ totalTokens: 9 }),
        queryModelUsageSince: async (input: { sessionID: string; since: number }) => {
          queries.push(input);
          if (usage === "throws") throw new Error("store closed");
          return { ...usage, costUsd: null, unknownCostRequests: 0, historyComplete: true };
        },
      },
    },
    sessions: new Map([["task-1", { workspace: WORKSPACE, memoryEnabled: false }]]),
    requestClient: async (method: string, params: Record<string, unknown>) => {
      calls.push({ method, params });
      return method.endsWith("admitRun") ? { verdict: "allow", reservationId: "r-1" } : { ok: true };
    },
    logger: { warn: () => {} },
  };
  const hook = createRunAdmissionHook(context as never);
  const admit = () =>
    hook({ commandId: "cmd-1", type: "sendText", sessionId: "task-1", payload: { text: "hi", runPrincipal: { personId: "p-alex" } } } as never);
  return { admit, calls, queries };
}

async function settled(calls: Array<{ method: string; params: Record<string, unknown> }>) {
  for (let i = 0; i < 50 && !calls.some((call) => call.method.endsWith("settleRun")); i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  return calls.find((call) => call.method.endsWith("settleRun"))?.params;
}

test("a completed run settles with the provider-reported tokens of requests since the run started", async () => {
  const { admit, calls, queries } = harness({ totalTokens: 10_756, unknownRequests: 0 });
  const before = Date.now();
  const decision = await admit();
  assert.equal(decision?.verdict, "allow");
  if (decision?.verdict !== "allow" || !decision.lease) throw new Error("expected a lease");
  decision.lease.finish("completed");
  const params = await settled(calls);
  assert.equal(params?.actualTokens, 10_756);
  assert.equal(params?.reservationId, "r-1");
  assert.equal(queries[0]?.sessionID, "task-1");
  assert.ok(queries[0]!.since >= before && queries[0]!.since <= Date.now(), "the window starts at admission");
});

test("a request without reported usage, or an unreadable store, settles as unreported", async () => {
  for (const usage of [{ totalTokens: 500, unknownRequests: 1 }, "throws"] as const) {
    const { admit, calls } = harness(usage);
    const decision = await admit();
    if (decision?.verdict !== "allow" || !decision.lease) throw new Error("expected a lease");
    decision.lease.finish("completed");
    const params = await settled(calls);
    assert.ok(params, "the settlement is still sent");
    assert.equal("actualTokens" in params, false);
  }
});

test("a run that never started settles without reading usage", async () => {
  const { admit, calls, queries } = harness({ totalTokens: 1, unknownRequests: 0 });
  const decision = await admit();
  if (decision?.verdict !== "allow" || !decision.lease) throw new Error("expected a lease");
  decision.lease.finish("notStarted");
  const params = await settled(calls);
  assert.equal(params?.outcome, "notStarted");
  assert.equal("actualTokens" in params!, false);
  assert.equal(queries.length, 0);
});
