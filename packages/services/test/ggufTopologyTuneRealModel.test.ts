// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

// Ledger row 1275 (specs/orvlet-engine-gguf-device-topology-v153-row-1275.md, "Recommend a layer map"):
// the built Engine binary measures CPU/Metal layer maps of a real GGUF over its control channel, the
// receipt passes the shared schema, the canonical settings owner saves the recommended map with its
// device/model binding, a restarted Engine loads it ahead of a topology file, a stale binding falls
// back to the default placement, Restore previous puts the preset back and the topology file applies
// again. Opt-in: it loads a real local model.
//   ORVLET_ENGINE_TEST_BINARY=<orvlet-engine> ORVLET_TOPOLOGY_TUNE_REAL_MODEL=<model.gguf> \
//     pnpm exec tsx --test packages/services/test/ggufTopologyTuneRealModel.test.ts
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { link, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { startOrvletEngineProcess, type OrvletEngineProcess } from "../../desktop/src/main/orvletEngineProcess.ts";
import { buildOrvletEngineOptions } from "@orvlet/shared/orvlet-engine-options";
import {
  captureTopologyTargetPreset, orvletEngineStatusSchema, orvletEngineTopologyTuneReceiptSchema,
  type OrvletEngineTopologyTuneReceipt,
} from "@orvlet/shared/orvlet-engine";
import { createSettingService } from "../src/setting/settingService.js";

const ENGINE = process.env.ORVLET_ENGINE_TEST_BINARY ?? "";
const MODEL = process.env.ORVLET_TOPOLOGY_TUNE_REAL_MODEL ?? "";
const EVIDENCE_OUT = process.env.ORVLET_TOPOLOGY_TUNE_REAL_EVIDENCE_OUT ?? "";
const skip = ENGINE && existsSync(ENGINE) && MODEL && existsSync(MODEL)
  ? false
  : "opt-in: needs ORVLET_ENGINE_TEST_BINARY and ORVLET_TOPOLOGY_TUNE_REAL_MODEL (a GGUF chat model)";
const ALIAS = "placed";
const TOKEN = "ef".repeat(32);

test("the built Engine recommends a measured layer map; Apply, restart, stale fallback and Restore previous", { skip, timeout: 1_800_000 }, async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "orvlet-topology-tune-real-")));
  const previousHome = process.env.ORVLET_DESKTOP_HOME_DIR, previousPolicy = process.env.ORVLET_MANAGED_POLICY_FILE;
  process.env.ORVLET_DESKTOP_HOME_DIR = home;
  delete process.env.ORVLET_MANAGED_POLICY_FILE;
  const dataRoot = join(home, ".orvlet");
  const settingsFile = join(dataRoot, "v2", "setting.json");
  const evidence: Record<string, unknown> = {};
  let engine: OrvletEngineProcess | undefined;
  try {
    // A hard link keeps the real model file without copying it; the topology file sits beside it.
    const folder = join(home, "library", "gguf");
    await mkdir(folder, { recursive: true });
    const linked = join(folder, basename(MODEL));
    await link(await realpath(MODEL), linked);
    await writeFile(`${linked}.orvlet-topology.json`, JSON.stringify({ version: 1, cpuLayerRanges: [{ start: 1, end: 2 }] }));
    await mkdir(join(dataRoot, "v2"), { recursive: true });
    const settings = createSettingService();
    const optionsFrom = async () => ({
      ...buildOrvletEngineOptions(await settings.get() as never, dataRoot, home),
      idleUnloadSeconds: 0, promptReuse: false,
    });
    const start = async () => startOrvletEngineProcess({
      executablePath: ENGINE, token: TOKEN, engineOptions: await optionsFrom() as never,
      logger: { info() {}, warn() {} }, startTimeoutMs: 60_000,
    });
    const status = async (e: OrvletEngineProcess) =>
      orvletEngineStatusSchema.parse(await e.request("status", undefined, { timeoutMs: 30_000 }));
    const loadAlias = async (e: OrvletEngineProcess) => {
      await e.request("load", { preset: ALIAS }, { timeoutMs: 600_000 });
      return (await status(e)).model!;
    };
    const reconfigure = async (e: OrvletEngineProcess) => {
      const outcome = (await e.request("configure", { options: await optionsFrom() }, { timeoutMs: 120_000 })) as { state?: string; configureRequestId?: string };
      assert.equal(outcome.state, "completed", "configure applied the saved presets");
      if (outcome.configureRequestId) await e.request("ackConfigureOutcome", { configureRequestId: outcome.configureRequestId }, { timeoutMs: 5_000 });
    };
    const writePresets = (presets: unknown[]) =>
      settings.update({ orvletModelLibraryFolders: [{ id: "gguf", path: folder }], orvletEnginePresets: presets } as never);
    const chat = async (e: OrvletEngineProcess) => {
      const response = await fetch(`http://127.0.0.1:${e.port}/v1/chat/completions`, {
        method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({ model: ALIAS, max_tokens: 32, temperature: 0,
          messages: [{ role: "user", content: "Name three primary colors." }] }),
      });
      const json = await response.json() as { usage?: { completion_tokens?: number } };
      assert.equal(response.status, 200, JSON.stringify(json));
      return json.usage?.completion_tokens ?? 0;
    };

    // 1. Discover the model; the user's preset has an unrelated field Apply and Restore must keep.
    await writePresets([]);
    engine = await start();
    const listed = (await engine.request("listModels", { refresh: true }, { timeoutMs: 300_000 })) as
      | { models?: Array<{ id: string; format?: string }> } | Array<{ id: string; format?: string }>;
    const target = (Array.isArray(listed) ? listed : (listed.models ?? [])).find((model) => model.id.endsWith(basename(MODEL)))?.id;
    assert.ok(target, "the GGUF is listed");
    const original = { model: target, alias: ALIAS, temperature: 0.3 };
    await writePresets([original]);
    await reconfigure(engine);
    const filed = await loadAlias(engine);
    assert.equal(filed.cpuLayers, 1, "the topology file's block 1 is on CPU");
    assert.equal(filed.topologySource, "file");
    evidence.fileLoad = { cpuLayers: filed.cpuLayers, metal: filed.metalWeightBytes, host: filed.hostWeightBytes, layerCount: filed.layerCount };

    // 2. Two real sweeps over the control channel, three runs per map: under a Metal cap just below the
    //    default placement, then with the Engine's own budget.
    const sweep = async (metalBudgetBytes?: number) => {
      const started = Date.now();
      const raw = await engine!.request("tuneGGUFTopology", { id: randomUUID(), model: target, promptTokens: 128, maxTokens: 64,
        runs: 3, ...(metalBudgetBytes ? { metalBudgetBytes } : {}) }, { timeoutMs: 1_200_000 });
      const parsed = orvletEngineTopologyTuneReceiptSchema.safeParse(raw);
      assert.ok(parsed.success, `the receipt passes the shared schema: ${JSON.stringify(parsed.error?.issues)} ${JSON.stringify(raw).slice(0, 4000)}`);
      const receipt = parsed.data;
      return { receipt, seconds: (Date.now() - started) / 1000 };
    };
    const defaultMetal = (await (async () => {
      await engine!.request("load", { model: target, contextTokens: 4096 }, { timeoutMs: 600_000 });
      return (await status(engine!)).model!.metalWeightBytes!;
    })());
    await loadAlias(engine);
    const capped = await sweep(defaultMetal - 1);
    const open = await sweep();
    for (const { receipt } of [capped, open]) {
      assert.equal(receipt.candidates[0]!.cpuLayerRanges.length, 0);
      assert.ok(receipt.candidates.length >= 3);
      for (const candidate of receipt.candidates) {
        assert.equal(candidate.refused, undefined);
        assert.equal(candidate.samples.length, 3, "three measured runs per map");
        assert.equal(typeof candidate.outputMatchesBaseline, "boolean");
      }
      assert.ok(receipt.receiptPath && receipt.receiptPath.startsWith(join(dataRoot, "engine")), "the receipt is saved locally");
      assert.equal((await stat(receipt.receiptPath)).mode & 0o777, 0o600);
      const saved = await readFile(receipt.receiptPath, "utf8");
      assert.ok(!saved.includes("Topology trial") && !saved.includes("outputDigest"), "no prompt, answer or digest is stored");
    }
    assert.equal(capped.receipt.candidates[0]!.fits, false);
    if (capped.receipt.recommended === null)
      assert.ok(capped.receipt.candidates.slice(1).every((candidate) => candidate.outputMatchesBaseline === false),
        "nothing is recommended only when every fitting map changed the output");
    const after = await status(engine);
    assert.equal(after.model?.topologySource, "file", "the sweep reloaded the preset's own placement");
    assert.equal(after.model?.cpuLayers, 1);
    const withheld = open.receipt.conditions?.recommendationWithheld ?? [];
    assert.deepEqual(withheld, [], `the recommendation was withheld (${withheld.join(", ")}); rerun under steady conditions`);
    const recommended = open.receipt.recommended;
    assert.ok(recommended, "the default placement fits the Engine's budget, so a map is recommended");
    const winner = open.receipt.candidates.find((candidate) => JSON.stringify(candidate.cpuLayerRanges) === JSON.stringify(recommended))!;
    evidence.sweeps = { capped: summary(capped.receipt, capped.seconds), open: summary(open.receipt, open.seconds) };

    // 3. Apply through the canonical settings owner: the map and its binding, nothing else changes.
    const expectedPreset = captureTopologyTargetPreset((await settings.get()).orvletEnginePresets!, target, ALIAS);
    const tuning = { device: open.receipt.device!, modelIdentity: open.receipt.modelIdentity!, cpuLayerRanges: recommended,
      measuredAt: open.receipt.createdAt };
    assert.deepEqual(await settings.applyOrvletEngineTopologyWinner!({ operationId: randomUUID(), model: target, alias: ALIAS,
      expectedPreset, change: { kind: "apply", cpuLayerRanges: recommended, tuning } }), { outcome: "applied" });
    const persisted = JSON.parse(await readFile(settingsFile, "utf8")) as { orvletEnginePresets: Array<Record<string, unknown>> };
    assert.deepEqual(persisted.orvletEnginePresets, [{ ...original, cpuLayerRanges: recommended, topologyTuning: tuning }]);

    // 4. Restart: the new process receives the preset in hello; the preset map wins over the file.
    await engine.stop();
    engine = await start();
    const placed = await loadAlias(engine);
    assert.equal(placed.cpuLayers, winner.cpuLayers, "the recommended map is placed, not the topology file's block");
    assert.equal(placed.metalWeightBytes, winner.metalWeightBytes);
    assert.equal(placed.topologySource ?? null, recommended.length > 0 ? "preset" : null);
    assert.equal(placed.topologyTuningStale ?? null, null);
    evidence.applied = { cpuLayers: placed.cpuLayers, metal: placed.metalWeightBytes, host: placed.hostWeightBytes,
      source: placed.topologySource ?? null, completionTokens: await chat(engine) };

    // 5. A binding from another Mac is not used: default placement, and the preset is not rewritten.
    await writePresets([{ ...original, cpuLayerRanges: [{ start: 0, end: 3 }],
      topologyTuning: { ...tuning, device: "Another Apple chip / 17179869184", cpuLayerRanges: [{ start: 0, end: 3 }] } }]);
    await engine.request("unload", undefined, { timeoutMs: 120_000 });
    await reconfigure(engine);
    const stale = await loadAlias(engine);
    assert.equal(stale.cpuLayers, 0); assert.equal(stale.topologyTuningStale, "device"); assert.equal(stale.topologySource ?? null, null);
    evidence.stale = { cpuLayers: stale.cpuLayers, stale: stale.topologyTuningStale };

    // 6. Restore previous: the preset as it was before Apply; the topology file applies again.
    await writePresets([{ ...original, cpuLayerRanges: recommended, topologyTuning: tuning }]);
    const applied = captureTopologyTargetPreset((await settings.get()).orvletEnginePresets!, target, ALIAS);
    assert.deepEqual(await settings.applyOrvletEngineTopologyWinner!({ operationId: randomUUID(), model: target, alias: ALIAS,
      expectedPreset: applied, change: { kind: "restore", preset: expectedPreset } }), { outcome: "applied" });
    assert.deepEqual((JSON.parse(await readFile(settingsFile, "utf8")) as { orvletEnginePresets: unknown[] }).orvletEnginePresets, [original]);
    await engine.request("unload", undefined, { timeoutMs: 120_000 });
    await reconfigure(engine);
    const restored = await loadAlias(engine);
    assert.equal(restored.cpuLayers, 1); assert.equal(restored.topologySource, "file");
    evidence.restored = { cpuLayers: restored.cpuLayers, source: restored.topologySource, completionTokens: await chat(engine) };
  } finally {
    await engine?.stop().catch(() => {});
    if (EVIDENCE_OUT) await writeFile(EVIDENCE_OUT, `${JSON.stringify(evidence, null, 2)}\n`);
    if (previousHome === undefined) delete process.env.ORVLET_DESKTOP_HOME_DIR;
    else process.env.ORVLET_DESKTOP_HOME_DIR = previousHome;
    if (previousPolicy !== undefined) process.env.ORVLET_MANAGED_POLICY_FILE = previousPolicy;
    await rm(home, { recursive: true, force: true });
  }
});

function summary(receipt: OrvletEngineTopologyTuneReceipt, seconds: number) {
  return {
    seconds, metalBudgetBytes: receipt.metalBudgetBytes, recommended: receipt.recommended, layerCount: receipt.layerCount,
    conditions: receipt.conditions, machine: receipt.machine, version: receipt.version,
    candidates: receipt.candidates.map((candidate) => ({
      map: candidate.cpuLayerRanges, cpuLayers: candidate.cpuLayers, metal: candidate.metalWeightBytes, host: candidate.hostWeightBytes,
      fits: candidate.fits, median: candidate.medianGenerationTokensPerSecond, matches: candidate.outputMatchesBaseline,
      rates: candidate.samples.map((sample) => sample.generationTokensPerSecond),
      sampleMatches: candidate.samples.map((sample) => sample.matchesBaseline),
    })),
  };
}
