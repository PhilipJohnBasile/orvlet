// Signed envelope validation at the production loopback webhook boundary.
import assert from "node:assert/strict";
import { request } from "node:http";
import test, { type TestContext } from "node:test";
import type { OrvletAutomation, OrvletAutomationEventState } from "@orvlet/shared";
import {
  createMcpEventSecret,
  signMcpEventDelivery,
} from "../src/session/automationMcpEventDelivery.js";
import { startAutomationWebhookServer } from "../src/session/automationWebhookServer.js";

const NOW = Date.parse("2026-10-01T20:00:00Z");
const EVENT_NAME = "issue.created";

function event(eventId: string): Record<string, unknown> {
  return {
    eventId,
    name: EVENT_NAME,
    timestamp: "2026-09-30T12:34:56+00:00",
    data: { title: "A reported issue", nested: { tags: ["fixture"] } },
    cursor: `cursor-${eventId}`,
  };
}

async function receiver(t: TestContext) {
  const automation: OrvletAutomation = {
    automationId: "mcp-schema",
    title: "Triage",
    cronExpr: "",
    prompt: "Inspect the event.",
    mode: "build",
    workspaceKey: "/work",
    workspacePath: "/work",
    locationKind: "local",
    recurring: true,
    eventTrigger: {
      kind: "mcp-event",
      serverUrl: "http://127.0.0.1:8123/mcp",
      event: EVENT_NAME,
      arguments: {},
    },
    runCount: 0,
    enabled: true,
    lifecycleStatus: "active",
    dispatchStatus: "idle",
    dispatchAttempts: 0,
    createdAt: NOW,
    updatedAt: NOW,
  };
  const secret = createMcpEventSecret();
  let state: OrvletAutomationEventState = { mcpCursor: "baseline", seenEventIds: ["earlier"] };
  const writes: OrvletAutomationEventState[] = [];
  const fires: Array<{ context: string; summary: string }> = [];
  const controls: string[] = [];
  const server = await startAutomationWebhookServer({
    port: 0,
    lookup: () => null,
    lookupMcpEvent: (id) =>
      id === automation.automationId
        ? { automation, subscriptionId: "subscription-schema", secret, eventState: state, phase: "active", isCurrent: () => true, acceptVerification: () => true, validatePayload: () => true, serialize: (operation) => operation() }
        : null,
    async fire(_automation, fire) {
      fires.push(fire);
      return true;
    },
    async setEventState(id, next) {
      assert.equal(id, automation.automationId);
      state = next;
      writes.push(next);
    },
    onMcpControl: (id) => controls.push(id),
    now: () => NOW,
  });
  t.after(() => server.close());

  return {
    fires,
    writes,
    controls,
    state: () => state,
    async send(
      body: Record<string, unknown> | string,
      webhookId: string,
      headers: Record<string, string> = {},
    ) {
      const text = typeof body === "string" ? body : JSON.stringify(body);
      const timestamp = String(NOW / 1000);
      return await new Promise<{ status: number; body: Record<string, unknown> }>(
        (resolve, reject) => {
          const req = request(
            {
              hostname: "127.0.0.1",
              port: server.port,
              path: `/automations/${automation.automationId}/mcp-event`,
              method: "POST",
              headers: {
                "content-type": "application/json",
                "x-mcp-subscription-id": "subscription-schema",
                "webhook-id": webhookId,
                "webhook-timestamp": timestamp,
                "webhook-signature": signMcpEventDelivery(secret, webhookId, timestamp, text),
                ...headers,
              },
            },
            (response) => {
              let result = "";
              response.on("data", (chunk: Buffer) => {
                result += chunk.toString("utf8");
              });
              response.on("end", () =>
                resolve({
                  status: response.statusCode ?? 0,
                  body: JSON.parse(result) as Record<string, unknown>,
                }),
              );
              response.on("error", reject);
            },
          );
          req.on("error", reject);
          req.end(text);
        },
      );
    },
  };
}

test("malformed signed events change no state and corrected same-ID events can dispatch", async (t) => {
  const app = await receiver(t);
  const cases: Array<[string, Record<string, unknown>]> = [
    ["missing name", { name: undefined }],
    ["empty name", { name: "" }],
    ["non-string name", { name: 3 }],
    ["another subscribed event", { name: "issue.closed" }],
    ["missing occurrence timestamp", { timestamp: undefined }],
    ["null occurrence timestamp", { timestamp: null }],
    ["numeric occurrence timestamp", { timestamp: NOW }],
    ["invalid occurrence timestamp", { timestamp: "not-a-date" }],
    ["date without time", { timestamp: "2026-10-01" }],
    ["missing timezone", { timestamp: "2026-10-01T12:34:56" }],
    ["impossible day", { timestamp: "2026-02-30T12:34:56Z" }],
    ["non-leap February 29", { timestamp: "2026-02-29T12:34:56Z" }],
    ["invalid month", { timestamp: "2026-13-01T12:34:56Z" }],
    ["invalid time", { timestamp: "2026-10-01T25:34:56Z" }],
    ["invalid offset", { timestamp: "2026-10-01T12:34:56+24:00" }],
    ["missing data", { data: undefined }],
    ["null data", { data: null }],
    ["array data", { data: [] }],
    ["string data", { data: "request" }],
    ["numeric data", { data: 1 }],
    ["boolean data", { data: true }],
    ["object cursor", { cursor: {} }],
    ["array cursor", { cursor: [] }],
    ["numeric cursor", { cursor: 1 }],
    ["boolean cursor", { cursor: false }],
    ["oversized cursor", { cursor: "x".repeat(4097) }],
    ["null control type", { type: null }],
    ["empty control type", { type: "" }],
    ["numeric control type", { type: 1 }],
    ["array control type", { type: [] }],
    ["oversized control type", { type: "x".repeat(101) }],
  ];
  for (const [index, [label, override]] of cases.entries()) {
    await t.test(label, async () => {
      const id = `schema-${index}`;
      const before = structuredClone(app.state());
      const writes = app.writes.length;
      const fires = app.fires.length;
      const malformed = await app.send({ ...event(id), ...override }, id);
      assert.equal(malformed.status, 400, label);
      assert.equal(app.fires.length, fires, "malformed event never reaches dispatch");
      assert.equal(
        app.writes.length,
        writes,
        "malformed event writes no history, cursor or seen ID",
      );
      assert.deepEqual(app.state(), before);
      assert.equal(app.controls.length, 0, "malformed type never requests a renewal");

      const corrected = await app.send(event(id), id);
      assert.deepEqual(corrected, { status: 202, body: { started: true } });
      assert.equal(app.fires.length, fires + 1, "the rejected event ID remains eligible");
      assert.equal(app.writes.length, writes + 1);
      assert.equal(app.state().mcpCursor, `cursor-${id}`);
      assert.ok(app.state().seenEventIds?.includes(id));
      assert.deepEqual(await app.send(event(id), id), { status: 200, body: { duplicate: true } });
      assert.equal(app.fires.length, fires + 1);
      assert.equal(app.writes.length, writes + 1);
    });
  }
});

test("signature and subscription authentication precede JSON and envelope validation", async (t) => {
  const app = await receiver(t);
  const before = structuredClone(app.state());
  assert.equal(
    (await app.send("not json", "auth-1", { "webhook-signature": "v1,aW52YWxpZA==" })).status,
    401,
  );
  assert.equal(
    (
      await app.send({ eventId: "auth-2" }, "auth-2", {
        "x-mcp-subscription-id": "another-subscription",
      })
    ).status,
    401,
  );
  assert.equal((await app.send("not json", "auth-1")).status, 400);
  assert.equal((await app.send({ eventId: "auth-2" }, "auth-2")).status, 400);
  assert.deepEqual(app.state(), before);
  assert.equal(app.fires.length, 0);
  assert.equal(app.writes.length, 0);
});

test("old valid occurrence timestamps, timezone offsets and optional opaque cursors remain valid", async (t) => {
  const app = await receiver(t);
  const cases: Array<Record<string, unknown>> = [
    { timestamp: "2024-02-29T12:34:56Z", cursor: undefined },
    { timestamp: "2026-09-30T12:34:56.123456+05:30", cursor: null },
    { timestamp: "2026-09-30T12:34:56-04:00", cursor: "" },
    { timestamp: "2026-09-30T12:34:56.123Z", cursor: "x".repeat(4096) },
  ];
  for (const [index, overrides] of cases.entries()) {
    const id = `valid-${index}`;
    assert.deepEqual(await app.send({ ...event(id), data: {}, ...overrides }, id), {
      status: 202,
      body: { started: true },
    });
    assert.equal(app.fires.length, index + 1);
    assert.equal(app.state().mcpCursor, index === 3 ? "x".repeat(4096) : "baseline");
  }
});

test("documented control payloads bypass normal event fields and deduplicate without dispatch", async (t) => {
  const app = await receiver(t);
  const id = "control-1";
  const body = { eventId: id, type: "subscription.expiring", data: null };
  assert.deepEqual(await app.send(body, id), { status: 200, body: { control: true } });
  assert.equal(app.fires.length, 0);
  assert.deepEqual(app.controls, ["mcp-schema"]);
  assert.equal(app.writes.length, 1);
  assert.equal(app.state().mcpCursor, "baseline");
  assert.ok(app.state().seenEventIds?.includes(id));
  assert.deepEqual(await app.send(body, id), { status: 200, body: { duplicate: true } });
  assert.equal(app.fires.length, 0);
  assert.equal(app.controls.length, 1);
  assert.equal(app.writes.length, 1);
});
