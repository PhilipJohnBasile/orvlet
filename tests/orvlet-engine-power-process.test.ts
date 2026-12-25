// The desktop control channel applies persisted power options and observes native policy.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startOrvletEngineProcess } from "../packages/desktop/src/main/orvletEngineProcess.ts";
import { buildOrvletEngineOptions } from "../packages/shared/src/orvlet-engine-options.ts";
import { orvletEnginePowerSchema } from "../packages/shared/src/orvlet-engine.ts";
import { orvletEngineMonitorSnapshotSchema } from "../packages/shared/src/orvlet-engine-monitor.ts";
import { freshEngineBinary } from "./support/engineBinary.ts";

const binary = process.env.ORVLET_ENGINE_TEST_BINARY ?? join(process.cwd(), "packages/desktop/native/orvlet-engine/.build/release/orvlet-engine");
const available = (await freshEngineBinary(binary)) !== null;
test("saved Quiet and Performance modes reach the native engine and monitor", { skip: !available && "no fresh native engine" }, async () => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-power-process-"));
  const engine = await startOrvletEngineProcess({ executablePath: binary, token: "ab".repeat(32),
    engineOptions: buildOrvletEngineOptions({ orvletEnginePowerMode: "quiet" }, home, home),
    logger: { info() {}, warn() {} }, startTimeoutMs: 20_000 });
  const events: string[] = [];
  const unsubscribe = engine.onPower?.((power) => events.push(power.mode));
  try {
    const quiet = orvletEnginePowerSchema.parse(await engine.request("power"));
    assert.equal(quiet.mode, "quiet");
    assert.ok(quiet.dutyCycle <= 0.5);
    assert.equal(quiet.backgroundPaused, true);
    await engine.request("configure", { options: buildOrvletEngineOptions({ orvletEnginePowerMode: "performance" }, home, home) });
    const performance = orvletEnginePowerSchema.parse(await engine.request("power"));
    assert.equal(performance.mode, "performance");
    assert.equal(performance.dutyCycle, 1);
    assert.equal(performance.backgroundPaused, false);
    const monitor = orvletEngineMonitorSnapshotSchema.parse(await engine.request("monitor"));
    assert.equal(monitor.power?.mode, "performance");
    assert.ok(events.includes("performance"), "validated native power events reach Main");
  } finally { unsubscribe?.(); await engine.stop(); await rm(home, { recursive: true, force: true }); }
});
