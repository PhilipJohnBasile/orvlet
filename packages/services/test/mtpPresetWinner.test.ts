import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { acquireFileLock } from "@orvlet/shared/node";
import { createSettingService } from "../src/setting/settingService.js";
import { captureMtpTargetPreset } from "@orvlet/shared/orvlet-engine";

const id = "00000000-0000-4000-8000-000000000001";
type Reading = { powerMode: "balanced" | "quiet"; dutyCycle: number; thermalState: number; lowPowerMode: boolean;
  powerSource: "ac" | "battery" };
const steady: Reading = { powerMode: "balanced", dutyCycle: 1, thermalState: 0, lowPowerMode: false, powerSource: "ac" };
const verification = { roundCount: 4, draftTokenCount: 8, acceptedDraftTokenCount: 6, rejectedDraftTokenCount: 2,
  targetModelCallCount: 4, draftModelCallCount: 0, targetVerifiedTokenCount: 8, emittedTokenCount: 32 };
/** A self-consistent Engine receipt (the schema recomputes its winner and conditions summary). */
function measuredReceipt(reading: Reading = steady, options: { conditions?: boolean } = {}) {
  const sample = (rate: number, mtp: boolean) => ({ outputTokens: 32, generationTokensPerSecond: rate, durationMs: 500,
    promptTokens: 64, matchesBaseline: true, ...(mtp ? { verification } : {}),
    ...(options.conditions === false ? {} : { conditions: { start: steady, end: reading } }) });
  const reasons = [
    ...(reading.powerMode !== steady.powerMode || reading.powerSource !== steady.powerSource ? ["power-changed"] : []),
    ...(reading.thermalState === 2 ? ["thermal-serious"] : []), ...(reading.thermalState >= 3 ? ["thermal-critical"] : []),
    ...(reading.dutyCycle < 1 ? ["throttled"] : []),
  ].sort();
  return {
    object: "orvlet.mtp-depth-autotune" as const, version: "test", createdAt: "2026-10-11T08:00:00Z",
    model: "target", alias: "fast", loadedAt: 1,
    machine: { chip: "Apple M5 Max", memoryBytes: 137_438_953_472, osVersion: "27.0" },
    settings: { promptTokens: 64, maxTokens: 32, runs: 2 },
    candidates: [
      { depth: null, samples: [sample(40, false), sample(42, false)], medianGenerationTokensPerSecond: 41, outputMatchesBaseline: true },
      { depth: 1, samples: [sample(50, true), sample(52, true)], medianGenerationTokensPerSecond: 51, outputMatchesBaseline: true },
    ],
    bestDepth: 1, device: "Apple M5 Max / 137438953472", modelIdentity: "0f".repeat(32), format: "gguf" as const,
    ...(options.conditions === false ? {} : { conditions: { start: steady, end: reading,
      worstThermalState: Math.max(steady.thermalState, reading.thermalState),
      minimumDutyCycle: Math.min(steady.dutyCycle, reading.dutyCycle), lowPowerModeObserved: false,
      powerSources: [...new Set([steady.powerSource, reading.powerSource])],
      powerModes: [...new Set([steady.powerMode, reading.powerMode])], recommendationWithheld: reasons } }),
  };
}
async function fixture(t: test.TestContext) {
  const root = process.env.ORVLET_CONTROL_FIXTURE_DIR || tmpdir();
  await mkdir(root, { recursive: true });
  const home = await mkdtemp(join(root, "orvlet-mtp-preset-"));
  const previousHome = process.env.ORVLET_DESKTOP_HOME_DIR, previousPolicy = process.env.ORVLET_MANAGED_POLICY_FILE;
  process.env.ORVLET_DESKTOP_HOME_DIR = home;
  delete process.env.ORVLET_MANAGED_POLICY_FILE;
  t.after(() => {
    if (previousHome === undefined) delete process.env.ORVLET_DESKTOP_HOME_DIR;
    else process.env.ORVLET_DESKTOP_HOME_DIR = previousHome;
    if (previousPolicy === undefined) delete process.env.ORVLET_MANAGED_POLICY_FILE;
    else process.env.ORVLET_MANAGED_POLICY_FILE = previousPolicy;
  });
  const directory = join(home, ".orvlet", "v2"), file = join(directory, "setting.json");
  await mkdir(directory, { recursive: true });
  await writeFile(file, JSON.stringify({ messageStreamShowReasoningMigrationInitialized: true,
    orvletEnginePresets: [{ model: "target", alias: "fast", temperature: 0.2 }, { model: "other", seed: 1 }],
    preservedFixtureKey: { keep: true } }));
  const service = createSettingService(), other = createSettingService();
  const expectedPreset = captureMtpTargetPreset((await service.get()).orvletEnginePresets!, "target", "fast");
  const command = { operationId: id, model: "target", alias: "fast", bestDepth: 1, expectedPreset, receipt: measuredReceipt() };
  return { home, file, service, other, command };
}

test("the canonical settings owner preserves another preset edited after the UI snapshot", async (t) => {
  const f = await fixture(t);
  const latest = await f.other.get();
  await f.other.update({ orvletEnginePresets: latest.orvletEnginePresets!.map((preset) =>
    preset.model === "other" ? { ...preset, seed: 42 } : preset) });
  assert.deepEqual(await f.service.applyOrvletEngineMtpWinner!(f.command), { outcome: "applied" });
  const saved = await f.service.get();
  assert.equal(saved.orvletEnginePresets!.find((preset) => preset.model === "other")!.seed, 42);
  assert.equal(saved.orvletEnginePresets!.find((preset) => preset.model === "target")!.mtpDepth, 1);
  assert.equal(saved.orvletEnginePresets!.find((preset) => preset.model === "target")!.temperature, 0.2);
  assert.deepEqual(JSON.parse(await readFile(f.file, "utf8")).preservedFixtureKey, { keep: true });
});
test("the canonical settings owner refuses a same-target edit without changing it", async (t) => {
  const f = await fixture(t), latest = await f.other.get();
  await f.other.update({ orvletEnginePresets: latest.orvletEnginePresets!.map((preset) =>
    preset.model === "target" ? { ...preset, temperature: 0.7 } : preset) });
  assert.deepEqual(await f.service.applyOrvletEngineMtpWinner!(f.command), { outcome: "conflict" });
  const target = (await f.service.get()).orvletEnginePresets!.find((preset) => preset.model === "target")!;
  assert.equal(target.temperature, 0.7); assert.equal(target.mtpDepth, undefined);
});
test("the canonical settings owner refuses managed presets and validates identity/depth commands", async (t) => {
  const f = await fixture(t), policy = join(f.home, "managed.json");
  await assert.rejects(f.service.applyOrvletEngineMtpWinner!({ ...f.command, bestDepth: 4 }));
  await assert.rejects(f.service.applyOrvletEngineMtpWinner!({ ...f.command, model: "wrong-target" }));
  await assert.rejects(f.service.cancelOrvletEngineMtpWinner!("not-a-uuid"));
  await writeFile(policy, JSON.stringify({ orvletEnginePresets: [{ model: "target", alias: "fast", seed: 5 }] }));
  process.env.ORVLET_MANAGED_POLICY_FILE = policy;
  assert.deepEqual(await f.service.applyOrvletEngineMtpWinner!(f.command), { outcome: "managed" });
  assert.equal(JSON.parse(await readFile(f.file, "utf8")).orvletEnginePresets[0].mtpDepth, undefined);
});
test("an exact pending Apply UUID can be cancelled behind the existing file lock", async (t) => {
  const f = await fixture(t);
  const release = await acquireFileLock(f.file, [25, 50, 100], 100, 8000);
  let pending: Promise<unknown> | undefined;
  try {
    pending = f.service.applyOrvletEngineMtpWinner!(f.command);
    await assert.rejects(f.service.applyOrvletEngineMtpWinner!(f.command), /already pending/u);
    assert.equal(await f.service.cancelOrvletEngineMtpWinner!(id), true);
  } finally { await release(); }
  assert.deepEqual(await pending, { outcome: "cancelled" });
  assert.equal(await f.service.cancelOrvletEngineMtpWinner!(id), false);
  assert.equal((await f.service.get()).orvletEnginePresets![0]!.mtpDepth, undefined);
  assert.deepEqual(await f.service.applyOrvletEngineMtpWinner!({ ...f.command,
    operationId: "00000000-0000-4000-8000-000000000002" }), { outcome: "applied" });
});

test("the settings owner itself refuses a winner measured under withheld conditions (row 1115)", async (t) => {
  const f = await fixture(t);
  const before = await readFile(f.file, "utf8");
  for (const reading of [{ ...steady, powerMode: "quiet" as const, dutyCycle: 0.5 }, { ...steady, thermalState: 2 },
    { ...steady, thermalState: 3 }, { ...steady, powerSource: "battery" as const }]) {
    const receipt = measuredReceipt(reading);
    assert.ok(receipt.conditions!.recommendationWithheld.length > 0);
    assert.deepEqual(await f.service.applyOrvletEngineMtpWinner!({ ...f.command, receipt }), { outcome: "withheld" });
  }
  assert.equal(await readFile(f.file, "utf8"), before, "a withheld winner writes nothing");
  await assert.rejects(f.service.applyOrvletEngineMtpWinner!({ ...f.command, receipt: measuredReceipt(steady, { conditions: false }) }),
    /does not record its measurement conditions/u);
  const hidden = measuredReceipt({ ...steady, dutyCycle: 0.5 });
  hidden.conditions!.recommendationWithheld = [];
  await assert.rejects(f.service.applyOrvletEngineMtpWinner!({ ...f.command, receipt: hidden }),
    "a receipt whose summary hides a throttled sample is rejected");
  assert.equal(await readFile(f.file, "utf8"), before);
});
test("the settings owner saves only the receipt's own winner, model and binding (row 1115)", async (t) => {
  const f = await fixture(t);
  const binding = { device: "Apple M5 Max / 137438953472", modelIdentity: "0f".repeat(32), depth: 1, measuredAt: "2026-10-11T08:00:00Z" };
  await assert.rejects(f.service.applyOrvletEngineMtpWinner!({ ...f.command, bestDepth: null }), /measured winner/u);
  await assert.rejects(f.service.applyOrvletEngineMtpWinner!({ ...f.command, receipt: { ...f.command.receipt, model: "other" } }),
    /another model/u);
  await assert.rejects(f.service.applyOrvletEngineMtpWinner!({ ...f.command, tuning: { ...binding, device: "Another Mac / 1" } }),
    /does not match the MTP receipt/u);
  assert.deepEqual(await f.service.applyOrvletEngineMtpWinner!({ ...f.command, tuning: binding }), { outcome: "applied" });
  const target = (await f.service.get()).orvletEnginePresets!.find((preset) => preset.model === "target")!;
  assert.equal(target.mtpDepth, 1); assert.deepEqual(target.mtpTuning, binding);
});
