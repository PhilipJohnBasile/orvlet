// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ServerWorkflowEngine, ServerWorkflowStore } from "@orvlet/services/server-workflows";
import { ServerWorkflowTriggerHost } from "../src/host/serverWorkflowTriggerHost.js";

test("ticks admit latest schedule slots, wake durable sleeps and isolate identities sharing a path", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "workflow-host-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let now = 0;
  const store = new ServerWorkflowStore(join(dir, "state"));
  const open = (workspaceIdentity?: string) => new ServerWorkflowEngine(store, {
    workspacePath: "/same", workspaceIdentity,
  }, () => now);
  const engine = open(" A ");
  const foreign = open("B");
  const local = open(" ");
  for (const owner of [engine, foreign, local]) {
    await owner.register({ id: "job", workspaceKey: owner.workspace, version: 1,
      triggers: [{ kind: "interval", everyMs: 100 }, { kind: "daily", minuteUTC: 0 }] });
  }
  await engine.register({ id: "job", workspaceKey: "A", version: 2,
    triggers: [{ kind: "interval", everyMs: 200 }, { kind: "daily", minuteUTC: 1 }] });
  const sleeping = await engine.start("job", "sleep");
  await engine.sleepUntil(sleeping.id, 200);
  const otherSleep = await foreign.start("job", "sleep");
  await foreign.sleepUntil(otherSleep.id, 200);
  const host = new ServerWorkflowTriggerHost(open("A"), { workspacePath: "/same", workspaceIdentity: " A " });
  t.after(() => host.dispose());
  assert.throws(() => new ServerWorkflowTriggerHost(engine, { workspacePath: "/same" }), /mismatch/);
  await host.tickNow();
  assert.equal((await engine.show(sleeping.id))?.status, "sleeping");
  assert.equal((await engine.list()).length, 2);
  now = 200;
  const first = host.tickNow();
  assert.equal(host.tickNow(), first);
  await first;
  assert.equal((await engine.show(sleeping.id))?.status, "running");
  assert.equal((await foreign.show(otherSleep.id))?.status, "sleeping");
  assert.equal((await local.list()).length, 0);
  assert.equal((await foreign.list()).length, 1);
  assert.equal((await engine.list()).length, 3);
  now = 60_000;
  await host.tickNow();
  await host.tickNow();
  const runs = await engine.list();
  assert.equal(runs.length, 5);
  assert.ok(runs.every((run) => run.version === 2));
  assert.equal(runs.filter((run) => run.startKey.startsWith('["daily"')).length, 1);
});

test("start owns one timer, dispose drains active ticks and prevents leaked handles or further admission", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const schedule = t.mock.method(globalThis, "setTimeout");
  const cancel = t.mock.method(globalThis, "clearTimeout");
  let ticks = 0;
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const owner = {
    workspace: "A",
    tick: async () => { ticks++; await blocked; },
    workbenchSnapshot: async () => ({ workspaceKey: "A", definitions: [], runs: [], hooks: [], signals: [], kv: [] }),
    dispatch: async () => { throw Error("No definitions should be dispatched"); },
  };
  const host = new ServerWorkflowTriggerHost(owner, { workspacePath: "A", tickIntervalMs: 10 });
  host.start();
  host.start();
  assert.equal(ticks, 1);
  let disposed = false;
  const draining = host.dispose().then(() => { disposed = true; });
  await Promise.resolve();
  assert.equal(disposed, false);
  release();
  await draining;
  await Promise.resolve();
  t.mock.timers.runAll();
  assert.equal(ticks, 1);
  assert.throws(() => host.start(), /disposed/);
  await assert.rejects(host.tickNow(), /disposed/);

  const idle = new ServerWorkflowTriggerHost({ ...owner, tick: async () => { ticks++; } }, { workspacePath: "A", tickIntervalMs: 10 });
  idle.start();
  await idle.tickNow();
  await Promise.resolve();
  t.mock.timers.tick(10);
  await idle.tickNow();
  assert.equal(ticks, 3);
  for (let turn = 0; turn < 4; turn++) await Promise.resolve();
  assert.equal(schedule.mock.callCount(), 2);
  const pending = schedule.mock.calls.at(-1)!.result;
  await idle.dispose();
  assert.equal(cancel.mock.calls.at(-1)?.arguments[0], pending);
  await Promise.resolve();
  t.mock.timers.runAll();
  assert.equal(ticks, 3);
  await idle.dispose();
});
