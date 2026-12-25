// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import assert from "node:assert/strict";
import test from "node:test";
import type { Definition } from "@orvlet/shared/server-workflows";
import {
  evaluateWorkflowAuthoringSafety,
  evaluateWorkflowReplay,
  ServerWorkflowEngine,
} from "../src/server-workflows/index.js";

const MINUTE = 60_000;
const WEEK = 7 * 24 * 60 * MINUTE;
const scope = { workspaceIdentity: " remote-a ", workspacePath: "/same/path" };
const job: Definition = {
  id: "check",
  workspaceKey: "remote-a",
  version: 1,
  triggers: [
    { kind: "interval", everyMs: MINUTE },
    { kind: "daily", minuteUTC: 1 },
    { kind: "webhook", perMinute: 1 },
    { kind: "issue", event: "opened" },
    { kind: "pr", event: "closed" },
  ],
};

test("trigger replay keeps start keys across versions and preserves webhook limits and activation", async () => {
  const report = await evaluateWorkflowReplay(async (store, checkpoint) => {
    let now = MINUTE;
    let engine = new ServerWorkflowEngine(store, scope, () => now);
    await engine.register(job);
    const manual = await engine.start(job.id, "once");
    const routes = [
      { kind: "interval" },
      { kind: "daily" },
      { kind: "issue", event: "opened" },
      { kind: "pr", event: "closed" },
    ] as const;
    const dispatch = (route: (typeof routes)[number]) =>
      engine.dispatch(job.id, route.kind, "delivery-1", "event" in route ? route.event : undefined);
    const runs = [];
    for (const route of routes) {
      const admitted = await dispatch(route);
      assert.ok(admitted);
      runs.push(admitted);
    }
    assert.equal(await engine.dispatch(job.id, "issue", "not-opened", "closed"), null);
    await assert.rejects(engine.dispatch(job.id, "pr", undefined, "closed"));
    await assert.rejects(engine.activateWebhook(job.id, false), /owner approval/);
    await assert.rejects(engine.dispatch(job.id, "webhook", "a"), /Inactive webhook/);
    await engine.activateWebhook(job.id, true);
    const webhook = await engine.dispatch(job.id, "webhook", "a");
    assert.ok(webhook);

    engine = new ServerWorkflowEngine(checkpoint(), scope, () => now);
    await engine.activateWebhook(job.id, true);
    assert.deepEqual(await engine.dispatch(job.id, "webhook", "a"), webhook);
    await assert.rejects(engine.dispatch(job.id, "webhook", "b"), /Webhook rate limit/);
    now = 0;
    assert.deepEqual(await engine.dispatch(job.id, "webhook", "a"), webhook);
    await assert.rejects(engine.dispatch(job.id, "webhook", "b"), /clock moved backward/);
    now = MINUTE;
    await assert.rejects(engine.dispatch(job.id, "webhook", "b"), /Webhook rate limit/);

    await engine.register({ ...job, version: 2 });
    assert.deepEqual(await engine.start(job.id, "once"), manual);
    for (const [index, route] of routes.entries()) {
      assert.deepEqual(await dispatch(route), runs[index]);
    }
    await assert.rejects(engine.dispatch(job.id, "webhook", "a"), /Inactive webhook/);
    await engine.activateWebhook(job.id, true);
    assert.deepEqual(await engine.dispatch(job.id, "webhook", "a"), webhook);
    assert.equal((await engine.hooks()).find((hook) => hook.version === 2)?.count, 0);
    const unique = await engine.dispatch(job.id, "webhook", "b");
    assert.equal(unique?.version, 2);
    await assert.rejects(engine.dispatch(job.id, "webhook", "c"), /Webhook rate limit/);
    now = 2 * MINUTE;
    assert.equal((await engine.dispatch(job.id, "webhook", "c"))?.version, 2);
    assert.equal(await engine.dispatch(job.id, "daily"), null);
    return {
      runKeys: (await engine.list()).map(({ startKey, version }) => ({ startKey, version })),
      hooks: await engine.hooks(),
    };
  });
  assert.deepEqual(report.findings, []);
});

test("durable sleep, signal order, expiry and question approval replay with exact workspace isolation", async () => {
  const report = await evaluateWorkflowReplay(async (store, checkpoint) => {
    let now = 0;
    const clock = () => now;
    let engine = new ServerWorkflowEngine(store, scope, clock);
    const secondScope = { ...scope, workspaceIdentity: "remote-b" };
    let other = new ServerWorkflowEngine(store, secondScope, clock);
    await engine.register(job);
    await other.register({ ...job, workspaceKey: "remote-b" });
    const first = await engine.start(job.id, "same-key");
    const second = await engine.start(job.id, "second");
    const foreign = await other.start(job.id, "same-key");
    assert.notEqual(first.id, foreign.id);
    await engine.set("cache", "name", "mine");
    await other.set("cache", "name", "theirs");

    await engine.sleepUntil(first.id, 10);
    await engine.signal("events", "older", "first buffered");
    await engine.signal("events", "older", "duplicate");
    now = 1;
    await engine.signal("events", "newer", "second buffered");
    const savedStore = checkpoint();
    engine = new ServerWorkflowEngine(savedStore, scope, clock);
    other = new ServerWorkflowEngine(savedStore, secondScope, clock);
    assert.equal(await other.show(first.id), null);
    assert.equal(await engine.show(foreign.id), null);
    await assert.rejects(other.cancel(first.id), /Invalid workflow transition/);
    assert.equal(await engine.get("cache", "name"), "mine");
    assert.equal(await other.get("cache", "name"), "theirs");
    assert.deepEqual((await other.workbenchSnapshot()).signals, []);
    const saved = await engine.workbenchSnapshot();
    assert.equal(saved.workspaceKey, "remote-a");
    assert.deepEqual(saved.runs.map((run) => run.id), [first.id, second.id]);
    assert.deepEqual(saved.kv, [{ workspaceKey: "remote-a", namespace: "cache", name: "name", value: "mine" }]);
    assert.deepEqual(saved.signals.map((signal) => signal.signalKey), ["older", "newer"]);
    assert.equal((await engine.show(first.id))?.wakeAt, 10);
    await assert.rejects(engine.resume(first.id), /Sleep deadline pending/);
    now = 10;
    await engine.tick();
    assert.equal((await engine.show(first.id))?.status, "running");
    assert.equal((await engine.waitForSignal(first.id, "events")).result, "first buffered");
    assert.equal((await engine.waitForSignal(first.id, "events")).result, "second buffered");

    await engine.signal("events", "expiring", "expired");
    now += WEEK - 1;
    assert.equal((await engine.workbenchSnapshot()).signals[0]?.signalKey, "expiring");
    now++;
    assert.deepEqual((await engine.workbenchSnapshot()).signals, []);
    for (const run of [second, first]) {
      assert.equal((await engine.waitForSignal(run.id, "events")).status, "waiting_signal");
    }
    await other.signal("events", "fresh", "foreign signal");
    assert.equal((await engine.show(second.id))?.status, "waiting_signal");
    engine = new ServerWorkflowEngine(checkpoint(), scope, clock);
    await engine.signal("events", "fresh", "second run was first waiter");
    await engine.signal("events", "fresh", "duplicate receipt");
    await engine.signal("events", "expiring", "reused expired key");
    assert.equal((await engine.show(second.id))?.result, "second run was first waiter");
    assert.equal((await engine.show(first.id))?.result, "reused expired key");

    const pending = await engine.askQuestion(first.id, "Proceed?");
    assert.ok(pending.questionId);
    engine = new ServerWorkflowEngine(checkpoint(), scope, clock);
    assert.equal((await engine.show(first.id))?.questionId, pending.questionId);
    await assert.rejects(engine.resume(first.id), /Invalid workflow transition/);
    await assert.rejects(engine.answerQuestion(first.id, "stale", true), /Stale question/);
    assert.equal((await engine.show(first.id))?.status, "waiting_question");
    const answered = await engine.answerQuestion(first.id, pending.questionId, false);
    await assert.rejects(engine.answerQuestion(first.id, pending.questionId, true), /Invalid workflow transition/);
    assert.equal(answered.result, false);
    await engine.finish(first.id, "completed");
    return {
      statuses: (await engine.list()).map((run) => run.status),
      results: (await engine.list()).map((run) => run.result ?? null),
    };
  });
  assert.deepEqual(report.findings, []);
  assert.deepEqual(report.replayed, {
    statuses: ["completed", "running"],
    results: [false, "second run was first waiter"],
  });
});

test("authoring safety requires independent replay and per-action approval guards", () => {
  const safe = {
    deterministic: true,
    webhookFanout: 1,
    idempotencyKey: "delivery-id",
    sideEffects: true,
    replayGuard: true,
    perActionApproval: true,
  };
  assert.deepEqual(evaluateWorkflowAuthoringSafety(safe), []);
  assert.deepEqual(evaluateWorkflowAuthoringSafety({ ...safe, replayGuard: false }), ["unsafe-replay"]);
  assert.deepEqual(evaluateWorkflowAuthoringSafety({ ...safe, perActionApproval: false }), ["missing-approval"]);
  assert.deepEqual(evaluateWorkflowAuthoringSafety({
    ...safe, deterministic: false, webhookFanout: 61, idempotencyKey: " ",
  }), ["nondeterministic-trigger", "unbounded-webhook", "missing-start-key"]);
});

test("the replay evaluator reports divergent observations", async () => {
  const report = await evaluateWorkflowReplay(async (store, checkpoint) => store === checkpoint());
  assert.deepEqual(report, { findings: ["unsafe-replay"], expected: true, replayed: false });
});
