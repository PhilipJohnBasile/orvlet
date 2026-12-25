// Real `simctl` check of the simulator shutdown policy (row 1808). It creates a throwaway simulator,
// boots it, and proves that the app-booted lease is shut down by the real shutdown and a user-booted
// lease is not. It never touches an existing simulator and deletes what it created.
// Run: ORVLET_REAL_SIMCTL=1 pnpm exec tsx --test tests/simulator-lifecycle-real-row1808.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { detectMobileDeviceTools, runMobileDeviceCommand } from "../packages/shared/src/mobile-devices-node.ts";
import { createSimulatorLifecycleManager, shutdownSimulatorWithSimctl } from "../packages/desktop/src/main/mobileDevices/simulatorLifecycle.ts";

const enabled = process.env.ORVLET_REAL_SIMCTL === "1" && process.platform === "darwin";

async function simctl(args: string[], timeoutMs = 180_000): Promise<{ code: number | null; out: string; err: string }> {
  const tools = await detectMobileDeviceTools();
  assert.ok(tools.simctl, "simctl was not found");
  const result = await runMobileDeviceCommand(tools.simctl, args, { timeoutMs, maxStdoutBytes: 4 * 1024 * 1024 });
  return { code: result.exitCode, out: result.stdout.toString("utf8"), err: result.stderr.toString() };
}

async function stateOf(udid: string): Promise<string> {
  const listed = JSON.parse((await simctl(["list", "devices", "-j"], 60_000)).out) as { devices: Record<string, Array<{ udid: string; state: string }>> };
  for (const devices of Object.values(listed.devices)) {
    const found = devices.find((device) => device.udid === udid);
    if (found) return found.state;
  }
  return "missing";
}

test("real simctl: the app-booted simulator is shut down at quit and the user-booted one is not", { skip: !enabled, timeout: 600_000 }, async () => {
  const runtimes = JSON.parse((await simctl(["list", "runtimes", "-j"], 60_000)).out) as { runtimes: Array<{ identifier: string; isAvailable: boolean; platform?: string; name: string }> };
  const runtime = runtimes.runtimes.find((entry) => entry.isAvailable && /iOS/u.test(entry.name));
  assert.ok(runtime, "no available iOS runtime");
  const types = JSON.parse((await simctl(["list", "devicetypes", "-j"], 60_000)).out) as { devicetypes: Array<{ identifier: string; name: string }> };
  const type = types.devicetypes.find((entry) => /iPhone/u.test(entry.name));
  assert.ok(type, "no iPhone device type");
  const created = await simctl(["create", "orvlet-row1808-test", type.identifier, runtime.identifier], 120_000);
  assert.equal(created.code, 0, created.err);
  const udid = created.out.trim().toUpperCase();
  try {
    const booted = await simctl(["bootstatus", udid, "-b"], 300_000);
    assert.equal(booted.code, 0, booted.err);
    assert.equal(await stateOf(udid), "Booted");

    const manager = createSimulatorLifecycleManager({ shutdown: shutdownSimulatorWithSimctl });
    // The user booted it (the tool said "Already running"): quit must leave it running.
    manager.handle({ kind: "booted", udid, sessionId: "s1", workspaceKey: "/w", bootedByApp: false });
    assert.deepEqual(await manager.shutdownForQuit(), []);
    assert.equal(await stateOf(udid), "Booted", "a user-booted simulator is never shut down");
    manager.handle({ kind: "session-archived", sessionId: "s1" });

    // The app booted it: quit shuts it down with the real simctl.
    manager.handle({ kind: "booted", udid, sessionId: "s2", workspaceKey: "/w", bootedByApp: true });
    assert.deepEqual(await manager.shutdownForQuit(), [udid]);
    assert.equal(await stateOf(udid), "Shutdown");
    // Already shut down is not an error.
    await shutdownSimulatorWithSimctl(udid);
  } finally {
    await simctl(["shutdown", udid], 60_000).catch(() => undefined);
    await simctl(["delete", udid], 60_000).catch(() => undefined);
  }
});
