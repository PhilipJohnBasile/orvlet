// MCP Events unsubscribe failures stay visible and retry on the next scheduler reconciliation.
import assert from "node:assert/strict";
import test from "node:test";
import {
  normalizeAutomationEventTrigger,
  type OrvletAutomation,
  type OrvletAutomationEventState,
} from "@orvlet/shared";
import { createMcpEventManager } from "../src/session/automationMcpEventManager.js";
import type { McpEventsClient } from "../src/session/automationMcpEventsClient.js";

function automationWithMcpTrigger(event = "issue.created"): OrvletAutomation {
  return {
    automationId: "mcp-unsubscribe-retry",
    title: "Triage",
    cronExpr: "",
    prompt: "Triage the issue.",
    workspaceKey: "/work",
    workspacePath: "/work",
    locationKind: "local",
    recurring: true,
    eventTrigger: normalizeAutomationEventTrigger({
      kind: "mcp-event",
      serverUrl: "http://127.0.0.1:8123/mcp",
      event,
      arguments: {},
    }),
    runCount: 0,
    enabled: true,
    lifecycleStatus: "active",
    dispatchStatus: "idle",
    dispatchAttempts: 0,
    createdAt: 1,
    updatedAt: 1,
  };
}

test("a failed MCP unsubscribe is recorded and retried on the next scheduler tick", async () => {
  let unsubscribeAttempts = 0;
  const client: McpEventsClient = {
    async listEvents() {
      return ["issue.created", "issue.closed"].map((name) => ({ name, delivery: ["webhook"], inputSchema: { type: "object" }, payloadSchema: { type: "object" } }));
    },
    async close() {},
    async subscribe() {
      return { id: "subscription-1", refreshBefore: null, cursor: null, truncated: false };
    },
    async unsubscribe() {
      unsubscribeAttempts += 1;
      if (unsubscribeAttempts === 1) throw new Error("temporary outage");
    },
  };
  const errors: Array<string | null> = [];
  const manager = createMcpEventManager({
    now: () => 1_000,
    async setEventState(_automationId: string, _state: OrvletAutomationEventState) {},
    async reportError(_automationId, message) {
      errors.push(message);
    },
    log() {},
    createClient: () => client,
  });

  try {
    const automation = automationWithMcpTrigger();
    await manager.sync([{ automation, eventState: {} }], 8124);
    await manager.sync([], 8124);

    assert.equal(unsubscribeAttempts, 1);
    assert.match(errors.at(-1) ?? "", /unsubscribe.*temporary outage/u);
    assert.equal(
      manager.lookup("mcp-unsubscribe-retry"),
      null,
      "a disabled subscription cannot accept late deliveries while cleanup is pending",
    );

    await manager.sync([], 8124);
    assert.equal(unsubscribeAttempts, 2, "the pending unsubscribe is retried at the next tick");
    assert.equal(errors.at(-1), null, "the recorded error clears after the retry succeeds");

    await manager.sync([], 8124);
    assert.equal(unsubscribeAttempts, 2, "a successful unsubscribe is not repeated");
  } finally {
    await manager.close();
  }
});

test("a replacement waits for the old subscription cleanup to succeed", async () => {
  let subscribeCalls = 0;
  let unsubscribeAttempts = 0;
  const client: McpEventsClient = {
    async listEvents() {
      return ["issue.created", "issue.closed"].map((name) => ({ name, delivery: ["webhook"], inputSchema: { type: "object" }, payloadSchema: { type: "object" } }));
    },
    async close() {},
    async subscribe() {
      subscribeCalls += 1;
      return {
        id: `subscription-${subscribeCalls}`,
        refreshBefore: null,
        cursor: null,
        truncated: false,
      };
    },
    async unsubscribe() {
      unsubscribeAttempts += 1;
      if (unsubscribeAttempts < 3) throw new Error("temporary outage");
    },
  };
  const errors: Array<string | null> = [];
  const manager = createMcpEventManager({
    now: () => 1_000,
    async setEventState(_automationId: string, _state: OrvletAutomationEventState) {},
    async reportError(_automationId, message) {
      errors.push(message);
    },
    log() {},
    createClient: () => client,
  });

  try {
    await manager.sync([{ automation: automationWithMcpTrigger(), eventState: {} }], 8124);
    await manager.sync(
      [{ automation: automationWithMcpTrigger("issue.closed"), eventState: {} }],
      8124,
    );

    assert.equal(unsubscribeAttempts, 1);
    assert.equal(
      subscribeCalls,
      1,
      "the new trigger is not installed while old cleanup is pending",
    );
    assert.equal(manager.lookup("mcp-unsubscribe-retry"), null, "the old callback stays inactive");

    await manager.sync(
      [{ automation: automationWithMcpTrigger("issue.assigned"), eventState: {} }],
      8124,
    );
    assert.equal(unsubscribeAttempts, 2, "only one pending handle is retried per scheduler tick");
    assert.equal(subscribeCalls, 1, "repeated edits do not accumulate replacement subscriptions");

    await manager.sync(
      [{ automation: automationWithMcpTrigger("issue.closed"), eventState: {} }],
      8124,
    );
    assert.equal(unsubscribeAttempts, 3);
    assert.equal(
      subscribeCalls,
      2,
      "the replacement is installed after the old unsubscribe succeeds",
    );
    assert.notEqual(manager.lookup("mcp-unsubscribe-retry"), null);
    assert.equal(errors.at(-1), null);
  } finally {
    await manager.close();
  }
});

test("a successful MCP subscription refresh clears an earlier refresh error", async () => {
  let clock = 1_000;
  let subscribeCalls = 0;
  const states = new Map<string, OrvletAutomationEventState>();
  const errors: Array<string | null> = [];
  const client: McpEventsClient = {
    async listEvents() {
      return ["issue.created", "issue.closed"].map((name) => ({ name, delivery: ["webhook"], inputSchema: { type: "object" }, payloadSchema: { type: "object" } }));
    },
    async close() {},
    async subscribe() {
      subscribeCalls += 1;
      if (subscribeCalls === 2) throw new Error("temporary refresh failure");
      return {
        id: "subscription-refresh",
        refreshBefore: subscribeCalls === 1 ? 1_000 : null,
        cursor: null,
        truncated: false,
      };
    },
    async unsubscribe() {},
  };
  const manager = createMcpEventManager({
    now: () => clock,
    async setEventState(automationId, state) {
      states.set(automationId, state);
    },
    async reportError(_automationId, message) {
      errors.push(message);
    },
    log() {},
    createClient: () => client,
  });

  try {
    const automation = automationWithMcpTrigger();
    await manager.sync([{ automation, eventState: {} }], 8124);
    clock += 30_000;
    await manager.sync([{ automation, eventState: states.get(automation.automationId)! }], 8124);
    assert.match(errors.at(-1) ?? "", /temporary refresh failure/u);

    await manager.sync([{ automation, eventState: states.get(automation.automationId)! }], 8124);
    assert.equal(subscribeCalls, 3, "the failed renewal is retried");
    assert.equal(errors.at(-1), null, "successful renewal clears its earlier error");
    assert.equal(states.get(automation.automationId)?.mcpSubscription?.refreshBefore, null);
  } finally {
    await manager.close();
  }
});
