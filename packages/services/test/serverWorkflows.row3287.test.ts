import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ServerWorkflowEngine,
  ServerWorkflowStore,
  evaluateWorkflowAuthoringSafety,
} from "../src/server-workflows/index";

test("trigger admission, durable waits and workspace isolation", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "workflow-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "state");
  let now = 0;
  const open = (workspaceIdentity: string) =>
    new ServerWorkflowEngine(
      new ServerWorkflowStore(file),
      { workspaceIdentity, workspacePath: "/same" },
      () => now,
    );
  let e = open(" A ");
  const base = { id: "job", workspaceKey: "A", version: 1 };
  const triggers = [
    { kind: "interval", everyMs: 100 },
    { kind: "daily", minuteUTC: 0 },
    { kind: "issue", event: "opened" },
    { kind: "pr", event: "closed" },
    { kind: "webhook", perMinute: 1 },
  ] as const;
  await e.register({ ...base, triggers: [...triggers] });
  const r = await e.start("job", "once");
  await e.register({ ...base, version: 2, triggers: [...triggers] });
  assert.deepEqual(await e.start("job", "once"), r);
  for (const [kind, event] of [
    ["interval", ""],
    ["daily", ""],
    ["issue", "opened"],
    ["pr", "closed"],
  ] as const) {
    const first = await e.dispatch("job", kind, "delivery", event);
    assert.ok(first);
    assert.deepEqual(await e.dispatch("job", kind, "delivery", event), first);
  }
  await assert.rejects(e.activateWebhook("job", false));
  await e.activateWebhook("job", true);
  const hook = await e.dispatch("job", "webhook", "a");
  assert.deepEqual(await e.dispatch("job", "webhook", "a"), hook);
  await assert.rejects(e.dispatch("job", "webhook", "b"));
  await e.sleepUntil(r.id, 10);
  e = open("A");
  await assert.rejects(e.resume(r.id));
  now = 10;
  await e.tick();
  assert.equal((await e.show(r.id))?.status, "running");
  await e.signal("chan", "1", 1);
  assert.equal((await e.waitForSignal(r.id, "chan")).result, 1);
  await e.signal("chan", "2", 2);
  now += 7 * 86400000;
  assert.equal((await e.waitForSignal(r.id, "chan")).status, "waiting_signal");
  await e.signal("chan", "3", 3);
  assert.equal((await e.show(r.id))?.result, 3);
  const q = await e.askQuestion(r.id, "Continue?");
  await assert.rejects(e.answerQuestion(r.id, "stale", false));
  assert.equal((await e.answerQuestion(r.id, q.questionId!, true)).result, true);
  await e.set("n", "item", 1);
  assert.equal(await open("B").get("n", "item"), undefined);
  assert.equal(await open("A").get("n", "item"), 1);
  await e.delete("n", "item");
  assert.deepEqual(await e.entries("n"), []);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal(
    evaluateWorkflowAuthoringSafety({
      deterministic: false,
      webhookFanout: Infinity,
      sideEffects: true,
      replayGuard: false,
      perActionApproval: false,
    }).length,
    5,
  );
});

test("signals retain receipt and waiter order across restart", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "workflow-signals-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const open = () =>
    new ServerWorkflowEngine(new ServerWorkflowStore(join(dir, "owner")), {
      workspacePath: "local",
    });
  let engine = open();
  await engine.register({ id: "job", workspaceKey: "local", version: 1, triggers: [] });
  const [a, b] = await Promise.all(["a", "b"].map((id) => engine.start("job", id)));
  await engine.waitForSignal(b!.id, "events");
  await engine.waitForSignal(a!.id, "events");
  engine = open();
  await engine.signal("events", "1", "first");
  await engine.signal("events", "1", "duplicate");
  assert.equal((await engine.show(b!.id))?.result, "first");
  assert.equal((await engine.show(a!.id))?.status, "waiting_signal");
  await engine.signal("events", "2", "second");
  assert.equal((await engine.show(a!.id))?.result, "second");
  await engine.signal("events", "3", "early");
  await engine.signal("events", "4", "later");
  engine = open();
  assert.equal((await engine.waitForSignal(a!.id, "events")).result, "early");
  assert.equal((await engine.waitForSignal(a!.id, "events")).result, "later");
});
