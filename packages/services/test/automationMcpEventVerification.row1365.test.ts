// specs/mcp-events-current-compatibility.md: callback verification and pending generation admission.
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { OrvletAutomation, OrvletAutomationEventState } from "@orvlet/shared";
import { createMcpEventManager } from "../src/session/automationMcpEventManager.js";
import { signMcpEventDelivery } from "../src/session/automationMcpEventDelivery.js";
import { startAutomationWebhookServer } from "../src/session/automationWebhookServer.js";
import type { McpEventsClient, McpEventsDelivery, McpEventsSubscription } from "../src/session/automationMcpEventsClient.js";

const descriptor = { name: "issue.created", delivery: ["webhook"], inputSchema: { type: "object", properties: { repo: { type: "string" } }, required: ["repo"] }, payloadSchema: { type: "object", properties: { count: { type: "integer" } }, required: ["count"], additionalProperties: false } };
const result = { id: "subscription-current", refreshBefore: null, cursor: "baseline", truncated: false };
const deferred = () => { let resolve!: () => void; const promise = new Promise<void>((done) => { resolve = done; }); return { promise, resolve }; };
const event = (id: string, data: unknown = { count: 1 }) => ({ eventId: id, name: "issue.created", timestamp: "2020-02-29T00:00:00Z", data, cursor: `cursor-${id}` });

async function fixture(t: TestContext, subscribe?: (delivery: McpEventsDelivery) => Promise<McpEventsSubscription>, onFire?: () => Promise<void>) {
  const automation = { automationId: "verification", workspacePath: "/work", enabled: true, eventTrigger: { kind: "mcp-event", serverUrl: "http://127.0.0.1:8123/mcp", event: "issue.created", arguments: { repo: "app" } } } as OrvletAutomation;
  let delivery!: McpEventsDelivery;
  let state: OrvletAutomationEventState = {};
  const writes: OrvletAutomationEventState[] = [];
  const errors: Array<string | null> = [];
  let fires = 0, unsubscribes = 0, closes = 0, subscribes = 0;
  let clock = Date.now();
  const client: McpEventsClient = {
    listEvents: async () => [descriptor],
    subscribe: async (input) => { delivery = input; subscribes += 1; return subscribe ? subscribe(input) : result; },
    unsubscribe: async () => { unsubscribes += 1; },
    close: async () => { closes += 1; },
  };
  const manager = createMcpEventManager({
    now: () => clock, createClient: () => client, log() {},
    setEventState: async (_id, next) => { state = next; writes.push(next); },
    reportError: async (_id, message) => { errors.push(message); },
  });
  const server = await startAutomationWebhookServer({
    port: 0, lookup: () => null, lookupMcpEvent: (id) => manager.lookup(id), now: () => clock,
    fire: async () => { fires += 1; await onFire?.(); return true; }, onMcpControl: (id) => manager.renew(id),
    setEventState: async (id, next) => { state = next; writes.push(next); manager.noteEventState(id, next); },
  });
  t.after(async () => { await manager.close(); await server.close(); });
  return {
    manager, automation, writes, errors,
    delivery: () => delivery, state: () => state,
    counts: () => ({ fires, unsubscribes, closes, subscribes }),
    advance: () => { clock += 30_000; },
    sync: () => manager.sync([{ automation, eventState: state }], server.port),
    pause: () => manager.sync([], server.port),
    async send(body: unknown, id: string, override: { secret?: string; subscriptionId?: string } = {}) {
      const bytes = JSON.stringify(body), timestamp = String(Math.floor(clock / 1000));
      const response = await fetch(delivery.deliveryUrl, {
        method: "POST", body: bytes,
        headers: { "content-type": "application/json", "webhook-id": id, "webhook-timestamp": timestamp,
          "webhook-signature": signMcpEventDelivery(override.secret ?? delivery.secret, id, timestamp, bytes),
          "x-mcp-subscription-id": override.subscriptionId ?? result.id },
      });
      return { status: response.status, body: await response.json() };
    },
  };
}

test("verification is echoed before subscribe completes, repeated echoes have no event side effects", async (t) => {
  const started = deferred(), release = deferred();
  const f = await fixture(t, async () => { started.resolve(); await release.promise; return result; });
  const syncing = f.sync(); await started.promise;
  assert.equal(f.manager.lookup("verification")!.phase, "pending");
  const challenge = { type: "verification", challenge: "exact challenge +/=" };
  for (let i = 0; i < 2; i++) assert.deepEqual(await f.send(challenge, "msg-verification"), { status: 200, body: { challenge: challenge.challenge } });
  assert.equal((await f.send(event("early"), "early")).status, 425);
  assert.deepEqual(f.state(), {}); assert.equal(f.writes.length, 0); assert.equal(f.counts().fires, 0);
  release.resolve(); await syncing;
  assert.equal(f.manager.lookup("verification")!.phase, "active");
  assert.equal((await f.send(event("early"), "early")).status, 202);
  assert.equal((await f.send(event("early"), "early")).status, 200);
  assert.deepEqual(f.state().seenEventIds, ["early"]);
  assert.equal(f.counts().fires, 1);
});

test("cached verification may be omitted, payloadSchema still gates delivery and same-ID correction", async (t) => {
  const f = await fixture(t); await f.sync();
  const writes = f.writes.length;
  assert.equal((await f.send(event("schema", { count: "1" }), "schema")).status, 400);
  assert.equal(f.writes.length, writes); assert.equal(f.counts().fires, 0);
  assert.equal((await f.send(event("schema"), "schema")).status, 202);
  assert.equal(f.counts().fires, 1);
});

test("authenticated verification rejects malformed challenges and unrelated subscription IDs", async (t) => {
  const f = await fixture(t); await f.sync();
  const before = f.writes.length;
  for (const challenge of [undefined, "", 3, null, [], "x".repeat(4097)])
    assert.equal((await f.send({ type: "verification", challenge }, "verify-bad")).status, 400);
  assert.equal((await f.send({ type: "verification", challenge: "ok" }, "verify-wrong", { subscriptionId: "another" })).status, 401);
  assert.equal((await f.send({ type: "verification", challenge: "ok" }, "verify-signature", { secret: "whsec_wrong" })).status, 401);
  assert.equal(f.writes.length, before); assert.equal(f.counts().fires, 0);
});

test("unsupported controls cannot dispatch, mutate, or ask for renewal", async (t) => {
  const f = await fixture(t); await f.sync();
  const before = f.writes.length;
  for (const type of ["gap", "terminated", "unknown", "", 42, null])
    assert.equal((await f.send({ type, eventId: "control", cursor: "skip", error: { code: 1, message: "stopped" } }, "control")).status, 400);
  f.advance(); await f.sync();
  assert.equal(f.writes.length, before); assert.equal(f.counts().subscribes, 1); assert.equal(f.counts().fires, 0);
});

test("provisional verification ID must agree with subscribe response; mismatch cleans up", async (t) => {
  const started = deferred(), release = deferred();
  const f = await fixture(t, async () => { started.resolve(); await release.promise; return { ...result, id: "different" }; });
  const syncing = f.sync(); await started.promise;
  assert.equal((await f.send({ type: "verification", challenge: "ok" }, "verify")).status, 200);
  release.resolve(); await syncing;
  assert.equal(f.manager.lookup("verification"), null); assert.equal(f.writes.length, 0);
  assert.equal(f.counts().unsubscribes, 1); assert.equal(f.counts().closes, 1);
  assert.match(f.errors.at(-1)!, /disagrees/u);
});

for (const mode of ["pause", "shutdown", "failure"] as const) {
  test(`${mode} fences an opening generation and cleans a late subscribe`, async (t) => {
    const started = deferred(), release = deferred();
    const f = await fixture(t, async () => { started.resolve(); await release.promise; if (mode === "failure") throw new Error("uncertain server result"); return result; });
    const syncing = f.sync(); await started.promise;
    let cleanup: Promise<void> | undefined;
    if (mode === "pause") cleanup = f.pause();
    if (mode === "shutdown") { f.manager.stopAccepting(); cleanup = f.manager.close(); }
    if (mode !== "failure") {
      assert.equal((await f.send({ type: "verification", challenge: "late" }, "late-verify")).status, 401);
      assert.equal((await f.send(event("late"), "late")).status, 401);
    }
    release.resolve(); await syncing; await cleanup;
    assert.equal(f.manager.lookup("verification"), null);
    assert.equal(f.writes.length, 0); assert.equal(f.counts().fires, 0);
    assert.equal(f.counts().unsubscribes, 1);
  });
}

test("invalid configured arguments prevent subscribe and close the local client", async (t) => {
  const f = await fixture(t);
  if (f.automation.eventTrigger?.kind === "mcp-event") f.automation.eventTrigger.arguments = { repo: 3 };
  await f.sync();
  assert.equal(f.counts().subscribes, 0); assert.equal(f.counts().closes, 1);
  assert.equal(f.manager.lookup("verification"), null); assert.equal(f.writes.length, 0);
  assert.match(f.errors.at(-1)!, /input schema/u);
});

test("renewal keeps active deliveries and their cursor/seen IDs while verifying", async (t) => {
  const started = deferred(), release = deferred();
  let calls = 0;
  const f = await fixture(t, async () => { if (++calls === 2) { started.resolve(); await release.promise; } return { ...result, cursor: "old-response-cursor" }; });
  await f.sync(); f.manager.renew("verification"); f.advance();
  const syncing = f.sync(); await started.promise;
  assert.equal((await f.send(event("during-renewal"), "during-renewal")).status, 202);
  assert.equal((await f.send({ type: "verification", challenge: "renew" }, "renew-verify")).status, 200);
  release.resolve(); await syncing;
  assert.deepEqual(f.state().seenEventIds, ["during-renewal"]);
  assert.equal(f.state().mcpCursor, "cursor-during-renewal"); assert.equal(f.counts().fires, 1);
});

for (const operation of ["renew", "shutdown"] as const) {
  test(`${operation} drains an admitted HTTP delivery through its state commit`, async (t) => {
    const admitted = deferred(), release = deferred(), renewing = deferred();
    let calls = 0;
    const f = await fixture(t, async () => { if (++calls === 2) renewing.resolve(); return result; }, async () => { admitted.resolve(); await release.promise; });
    await f.sync();
    const delivering = f.send(event("admitted"), "admitted"); await admitted.promise;
    let finishing: Promise<void>;
    if (operation === "renew") {
      f.manager.renew("verification"); f.advance(); finishing = f.sync(); await renewing.promise;
    } else { f.manager.stopAccepting(); finishing = f.manager.close(); }
    let completed = false; void finishing.then(() => { completed = true; });
    await Promise.resolve(); assert.equal(completed, false);
    release.resolve(); assert.equal((await delivering).status, 202); await finishing;
    assert.deepEqual(f.state().seenEventIds, ["admitted"]);
    assert.equal(f.state().mcpCursor, "cursor-admitted");
  });
}

test("concurrent retries of one event are serialized and start only once", async (t) => {
  const admitted = deferred(), release = deferred();
  const f = await fixture(t, undefined, async () => { admitted.resolve(); await release.promise; });
  await f.sync();
  const first = f.send(event("same"), "same"); await admitted.promise;
  const second = f.send(event("same"), "same");
  release.resolve();
  assert.deepEqual((await Promise.all([first, second])).map((response) => response.status), [202, 200]);
  assert.equal(f.counts().fires, 1); assert.deepEqual(f.state().seenEventIds, ["same"]);
});
