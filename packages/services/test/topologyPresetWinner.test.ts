// The canonical settings owner's GGUF layer map Apply and Restore previous (row 1275).
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createSettingService } from "../src/setting/settingService.js";
import { captureTopologyTargetPreset } from "@orvlet/shared/orvlet-engine";

const id = "00000000-0000-4000-8000-000000000011";
const ranges = [{ start: 0, end: 3 }];
const tuning = { device: "Apple M5 Max / 1", modelIdentity: "b".repeat(64), cpuLayerRanges: ranges, measuredAt: "2026-10-11" };
async function fixture(t: test.TestContext) {
  const root = process.env.ORVLET_CONTROL_FIXTURE_DIR || tmpdir();
  await mkdir(root, { recursive: true });
  const home = await mkdtemp(join(root, "orvlet-topology-preset-"));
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
    orvletEnginePresets: [{ model: "qwen.gguf", temperature: 0.2 }, { model: "other", seed: 1 }],
    preservedFixtureKey: { keep: true } }));
  const service = createSettingService(), other = createSettingService();
  const before = captureTopologyTargetPreset((await service.get()).orvletEnginePresets!, "qwen.gguf");
  const command = { operationId: id, model: "qwen.gguf", expectedPreset: before,
    change: { kind: "apply" as const, cpuLayerRanges: ranges, tuning } };
  return { home, file, service, other, before, command };
}

test("Apply writes the map and binding to the target only, and Restore previous puts the preset back", async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await f.service.applyOrvletEngineTopologyWinner!(f.command), { outcome: "applied" });
  const saved = await f.service.get();
  const target = captureTopologyTargetPreset(saved.orvletEnginePresets!, "qwen.gguf")!;
  assert.deepEqual(target.cpuLayerRanges, ranges);
  assert.deepEqual(target.topologyTuning, tuning);
  assert.equal(target.temperature, 0.2);
  assert.equal(saved.orvletEnginePresets!.find((preset) => preset.model === "other")!.seed, 1);
  assert.deepEqual(JSON.parse(await readFile(f.file, "utf8")).preservedFixtureKey, { keep: true });
  assert.deepEqual(await f.service.applyOrvletEngineTopologyWinner!({ ...f.command, operationId: "00000000-0000-4000-8000-000000000012",
    expectedPreset: target, change: { kind: "restore", preset: f.before } }), { outcome: "applied" });
  assert.deepEqual(captureTopologyTargetPreset((await f.service.get()).orvletEnginePresets!, "qwen.gguf"), f.before);
});

test("Apply and Restore refuse a target edited after the snapshot", async (t) => {
  const f = await fixture(t), latest = await f.other.get();
  await f.other.update({ orvletEnginePresets: latest.orvletEnginePresets!.map((preset) =>
    preset.model === "qwen.gguf" ? { ...preset, temperature: 0.7 } : preset) });
  assert.deepEqual(await f.service.applyOrvletEngineTopologyWinner!(f.command), { outcome: "conflict" });
  const target = captureTopologyTargetPreset((await f.service.get()).orvletEnginePresets!, "qwen.gguf")!;
  assert.equal(target.temperature, 0.7); assert.equal(target.cpuLayerRanges, undefined);
  assert.deepEqual(await f.service.applyOrvletEngineTopologyWinner!({ ...f.command,
    change: { kind: "restore", preset: null } }), { outcome: "conflict" });
});

test("managed presets and malformed commands are refused", async (t) => {
  const f = await fixture(t), policy = join(f.home, "managed.json");
  await assert.rejects(f.service.applyOrvletEngineTopologyWinner!({ ...f.command,
    change: { ...f.command.change, cpuLayerRanges: [{ start: 0, end: 7 }] } }), /different layer map/u);
  await assert.rejects(f.service.applyOrvletEngineTopologyWinner!({ ...f.command, model: "wrong" }));
  await assert.rejects(f.service.cancelOrvletEngineTopologyWinner!("not-a-uuid"));
  await writeFile(policy, JSON.stringify({ orvletEnginePresets: [{ model: "qwen.gguf", seed: 5 }] }));
  process.env.ORVLET_MANAGED_POLICY_FILE = policy;
  assert.deepEqual(await f.service.applyOrvletEngineTopologyWinner!(f.command), { outcome: "managed" });
  assert.equal(JSON.parse(await readFile(f.file, "utf8")).orvletEnginePresets[0].cpuLayerRanges, undefined);
});
