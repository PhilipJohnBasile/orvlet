// iOS Simulator ownership and auto-shutdown (specs/browser-pane-refresh-2026-10.md, row 1808).
// Run: pnpm exec tsx --test tests/simulator-lifecycle-row1808.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  SIMULATOR_DETACH_SHUTDOWN_MS,
  applySimulatorLifecycle,
  detectSimulatorBoot,
  nextIdleShutdownAt,
  parseSimulatorLifecycleEvent,
  simulatorForSession,
  simulatorsToShutdown,
  type SimulatorLease,
  type SimulatorLifecycleEvent,
} from "../packages/shared/src/simulator-lifecycle.ts";
import { createSimulatorLifecycleManager } from "../packages/desktop/src/main/mobileDevices/simulatorLifecycle.ts";
import { simulatorBootEventForToolCall } from "../packages/ui/src/lib/simulatorLifecycleReporter.ts";

const A = "11111111-2222-3333-4444-555555555555";
const B = "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE";
const MIN = 60_000;

function fold(events: SimulatorLifecycleEvent[]): SimulatorLease[] {
  return events.reduce<SimulatorLease[]>((leases, event) => applySimulatorLifecycle(leases, event), []);
}

test("each simulator belongs to the session that booted it and switches with that session", () => {
  const leases = fold([
    { kind: "booted", udid: A, sessionId: "s1", workspaceKey: "/w", bootedByApp: true },
    { kind: "booted", udid: B, sessionId: "s2", workspaceKey: "/w", bootedByApp: true },
    // s2 boots A again later: it is already running, so s1 keeps it.
    { kind: "booted", udid: A, sessionId: "s2", workspaceKey: "/w", bootedByApp: false },
  ]);
  assert.equal(simulatorForSession(leases, "s1")?.udid, A);
  assert.equal(simulatorForSession(leases, "s2")?.udid, B);
  assert.equal(simulatorForSession(leases, "s3"), undefined);
  assert.equal(leases.find((lease) => lease.udid === A)?.bootedByApp, true, "a later boot never turns ownership or provenance over");
});

test("shutdown policy: quit and archive take only app-booted simulators; user-booted ones are never shut down", () => {
  const leases = fold([
    { kind: "booted", udid: A, sessionId: "s1", workspaceKey: "/w", bootedByApp: true },
    { kind: "booted", udid: B, sessionId: "s1", workspaceKey: "/w", bootedByApp: false },
  ]);
  assert.deepEqual(simulatorsToShutdown(leases, { kind: "quit" }), [A]);
  assert.deepEqual(simulatorsToShutdown(leases, { kind: "archive", sessionId: "s1" }), [A]);
  assert.deepEqual(simulatorsToShutdown(leases, { kind: "archive", sessionId: "other" }), []);
  assert.deepEqual(simulatorsToShutdown(leases, { kind: "idle", now: 10 ** 12 }), [], "nothing detached, nothing idle");
  const detached = applySimulatorLifecycle(applySimulatorLifecycle(leases, { kind: "detached", udid: A, sessionId: "s1", at: 1_000 }), { kind: "detached", udid: B, sessionId: "s1", at: 1_000 });
  assert.deepEqual(simulatorsToShutdown(detached, { kind: "idle", now: 1_000 + SIMULATOR_DETACH_SHUTDOWN_MS - 1 }), []);
  assert.deepEqual(simulatorsToShutdown(detached, { kind: "idle", now: 1_000 + 10 * MIN }), [A], "10 minutes after detach, and only the one the app booted");
  assert.equal(nextIdleShutdownAt(detached), 1_000 + 10 * MIN);
  const reattached = applySimulatorLifecycle(detached, { kind: "attached", udid: A, sessionId: "s1" });
  assert.deepEqual(simulatorsToShutdown(reattached, { kind: "idle", now: 10 ** 12 }), []);
  assert.equal(nextIdleShutdownAt(reattached), undefined);
  // Only the owning session can detach or attach.
  const foreign = applySimulatorLifecycle(leases, { kind: "detached", udid: A, sessionId: "s9", at: 5 });
  assert.equal(foreign.find((lease) => lease.udid === A)?.detachedAt, undefined);
});

test("the boot tool result tells whether the app started the device", () => {
  const base = { toolName: "IosSimulator", status: "success", input: { action: "boot", device: A } };
  assert.deepEqual(detectSimulatorBoot({ ...base, outputText: `Booted: iPhone 18 Pro.\nDevice: iPhone 18 Pro (${A})` }), { udid: A, name: "iPhone 18 Pro", bootedByApp: true });
  assert.deepEqual(detectSimulatorBoot({ ...base, outputText: `Already running: iPhone 18 Pro.\nDevice: iPhone 18 Pro (${A})` }), { udid: A, name: "iPhone 18 Pro", bootedByApp: false });
  assert.equal(detectSimulatorBoot({ ...base, status: "error", outputText: `Booted: x\nDevice: x (${A})` }), undefined);
  assert.equal(detectSimulatorBoot({ ...base, input: { action: "launch" }, outputText: `Device: x (${A})` }), undefined);
  assert.equal(detectSimulatorBoot({ ...base, toolName: "AndroidEmulator", outputText: `Booted: x\nDevice: x (${A})` }), undefined);
  assert.equal(detectSimulatorBoot({ ...base, outputText: "Booted: x" }), undefined);
  // Only a call that just ended claims a device: history from an earlier run owns nothing.
  const now = 1_000_000;
  const call = { ...base, outputText: `Booted: x.\nDevice: x (${A})` };
  assert.equal(simulatorBootEventForToolCall({ ...call, endedAt: now - 5_000 }, { sessionId: "s1", workspaceKey: "/w" }, now)?.kind, "booted");
  assert.equal(simulatorBootEventForToolCall({ ...call, endedAt: now - 3_600_000 }, { sessionId: "s1", workspaceKey: "/w" }, now), undefined);
  assert.equal(simulatorBootEventForToolCall(call, { sessionId: "s1", workspaceKey: "/w" }, now), undefined);
});

test("events from a renderer are validated and normalized", () => {
  assert.deepEqual(parseSimulatorLifecycleEvent({ kind: "attached", udid: A.toLowerCase(), sessionId: "s1" }), { kind: "attached", udid: A, sessionId: "s1" });
  for (const bad of [null, "x", {}, { kind: "booted", udid: "nope", sessionId: "s", workspaceKey: "/w", bootedByApp: true }, { kind: "detached", udid: A, sessionId: "s" }, { kind: "session-archived" }, { kind: "booted", udid: A, sessionId: "s", workspaceKey: "/w", bootedByApp: "yes" }, { kind: "attached", udid: A, sessionId: "x".repeat(600) }]) {
    assert.equal(parseSimulatorLifecycleEvent(bad), undefined, JSON.stringify(bad));
  }
});

test("Main shuts down app-booted simulators on quit, on archive and 10 minutes after detach, never user-booted ones", async () => {
  let clock = 0;
  const timers: Array<{ at: number; run: () => void; id: number }> = [];
  let nextTimer = 1;
  const shutdowns: string[] = [];
  const manager = createSimulatorLifecycleManager({
    shutdown: async (udid) => void shutdowns.push(udid),
    now: () => clock,
    setTimer: (run, ms) => { const id = nextTimer++; timers.push({ at: clock + ms, run, id }); return id; },
    clearTimer: (id) => { const index = timers.findIndex((timer) => timer.id === id); if (index >= 0) timers.splice(index, 1); },
  });
  const advance = async (ms: number) => {
    clock += ms;
    for (const due of timers.filter((timer) => timer.at <= clock).sort((x, y) => x.at - y.at)) {
      timers.splice(timers.indexOf(due), 1);
      due.run();
    }
    await manager.idle();
  };
  const C = "CCCCCCCC-1111-2222-3333-444444444444";
  assert.equal(manager.handle({ kind: "booted", udid: A, sessionId: "s1", workspaceKey: "/w", bootedByApp: true }), true);
  manager.handle({ kind: "booted", udid: B, sessionId: "s1", workspaceKey: "/w", bootedByApp: false });
  manager.handle({ kind: "booted", udid: C, sessionId: "s2", workspaceKey: "/w", bootedByApp: true });
  assert.equal(manager.handle({ kind: "bogus" }), false);

  // Detach: nothing happens before 10 minutes, then A (app-booted) goes and B (user-booted) stays.
  manager.handle({ kind: "detached", udid: A, sessionId: "s1", at: clock });
  manager.handle({ kind: "detached", udid: B, sessionId: "s1", at: clock });
  await advance(9 * MIN);
  assert.deepEqual(shutdowns, []);
  await advance(MIN + 1);
  assert.deepEqual(shutdowns, [A]);
  assert.deepEqual(manager.leases().map((lease) => lease.udid).sort(), [B, C].sort(), "a shut-down device is forgotten");

  // Re-attaching cancels the pending shutdown.
  manager.handle({ kind: "detached", udid: C, sessionId: "s2", at: clock });
  await advance(5 * MIN);
  manager.handle({ kind: "attached", udid: C, sessionId: "s2" });
  await advance(30 * MIN);
  assert.deepEqual(shutdowns, [A]);
  assert.equal(timers.length, 0, "no timer is left running");

  // Archive shuts down that session's app-booted simulator only.
  manager.handle({ kind: "session-archived", sessionId: "s1" });
  await manager.idle();
  assert.deepEqual(shutdowns, [A], "s1's remaining simulator was user-booted");
  manager.handle({ kind: "session-archived", sessionId: "s2" });
  await manager.idle();
  assert.deepEqual(shutdowns, [A, C]);

  // Quit shuts down whatever the app still owns.
  manager.handle({ kind: "booted", udid: A, sessionId: "s3", workspaceKey: "/w", bootedByApp: true });
  assert.deepEqual(await manager.shutdownForQuit(), [A]);
  assert.deepEqual(shutdowns, [A, C, A]);
  manager.dispose();
});

test("a failing shutdown is reported and does not stop the others", async () => {
  const warnings: string[] = [];
  const done: string[] = [];
  const manager = createSimulatorLifecycleManager({
    shutdown: async (udid) => { if (udid === A) throw new Error("boom"); done.push(udid); },
    logger: { info: () => undefined, warn: (message) => warnings.push(message) },
  });
  manager.handle({ kind: "booted", udid: A, sessionId: "s", workspaceKey: "/w", bootedByApp: true });
  manager.handle({ kind: "booted", udid: B, sessionId: "s", workspaceKey: "/w", bootedByApp: true });
  assert.deepEqual(await manager.shutdownForQuit(), [B]);
  assert.deepEqual(done, [B]);
  assert.deepEqual(warnings, ["[simulator] shutting down a simulator failed (quit)"]);
});
