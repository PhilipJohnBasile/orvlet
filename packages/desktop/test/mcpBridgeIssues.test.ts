// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --test packages/desktop/test/mcpBridgeIssues.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  handleIssueBridgeMethod,
  type McpBridgeIssueApproval,
} from "../src/main/mcpBridge/mcpBridgeIssues.js";
import { McpBridgeRequestError } from "../src/main/mcpBridge/mcpBridgeServer.js";

test("Main issue bridge relays reads immediately and gates writes behind native approval", async () => {
  const relayed: Array<{ windowId: number; method: string; params: unknown }> = [];
  const approvals: McpBridgeIssueApproval[] = [];
  let allow = true;

  const deps = {
    relay: {
      windows: () => [7],
      ask: async (windowId: number, method: string, params: unknown) => {
        relayed.push({ windowId, method, params });
        return { ok: true as const, result: { ok: true } };
      },
    },
    workspaces: async () => [
      { windowId: 7, workspace: { name: "Orvlet", workspace: "/work/orvlet", remote: false, noProject: false } },
    ],
    confirmIssue: async (_windowId: number, request: McpBridgeIssueApproval) => {
      approvals.push(request);
      return allow;
    },
    log: () => undefined,
  };
  const client = { name: "Claude", version: "1.0" };
  const signal = new AbortController().signal;

  // Read operations skip approval.
  await handleIssueBridgeMethod(deps, "issues.list", { projectId: "/work/orvlet" }, client, signal);
  await handleIssueBridgeMethod(deps, "issues.read", { url: "https://github.com/acme/app/issues/1" }, client, signal);
  await handleIssueBridgeMethod(deps, "issues.listThread", { threadId: "t1" }, client, signal);
  assert.equal(approvals.length, 0);
  assert.equal(relayed.length, 3);

  // External write calls always prompt and strip `viaAgent` before relaying.
  await handleIssueBridgeMethod(
    deps,
    "issues.create",
    { projectId: "/work/orvlet", title: "Bug report", viaAgent: true },
    client,
    signal,
  );
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0]!.externalMutation, true);
  assert.equal("viaAgent" in (relayed.at(-1)!.params as Record<string, unknown>), false);

  // Declined approval refuses without relaying to the window.
  allow = false;
  const beforeCount = relayed.length;
  await assert.rejects(
    handleIssueBridgeMethod(
      deps,
      "issues.comment",
      { url: "https://github.com/acme/app/issues/1", body: "Hi", viaAgent: true },
      client,
      signal,
    ),
    (err: unknown) => err instanceof McpBridgeRequestError && err.error.code === "refused",
  );
  assert.equal(relayed.length, beforeCount);
});
