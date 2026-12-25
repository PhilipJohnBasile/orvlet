// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

// Ledger row 1275 (specs/orvlet-engine-gguf-device-topology-v153-row-1275.md, "Recommend a layer map"):
// a real GGUF whose default all-Metal placement is over the Engine's memory budget. The budget is the
// Engine's own wired-memory limit setting (`orvletEngineWiredLimitBytes`), set between what the default
// placement and a half-CPU placement reserve, so the memory governor really refuses the default load.
// The model loads through a topology file, the built Engine sweeps the layer maps, the default
// placement is reported as refused, the recommendation is a non-empty CPU map whose output was not
// compared (there is no reference), and the canonical settings owner saves it; a restarted Engine
// places it from the preset and answers a chat request. Opt-in: it loads a real local model.
//   ORVLET_ENGINE_TEST_BINARY=<orvlet-engine> ORVLET_TOPOLOGY_TUNE_REAL_MODEL=<model.gguf> \
//     pnpm exec tsx --test packages/services/test/ggufTopologyTuneOverBudgetRealModel.test.ts
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, link, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { startOrvletEngineProcess, type OrvletEngineProcess } from "../../desktop/src/main/orvletEngineProcess.ts";
import { buildOrvletEngineOptions } from "@orvlet/shared/orvlet-engine-options";
import {
  captureTopologyTargetPreset, orvletEngineStatusSchema, orvletEngineTopologyTuneReceiptSchema,
} from "@orvlet/shared/orvlet-engine";
import { createSettingService } from "../src/setting/settingService.js";

const ENGINE = process.env.ORVLET_ENGINE_TEST_BINARY ?? "";
const MODEL = process.env.ORVLET_TOPOLOGY_TUNE_REAL_MODEL ?? "";
const EVIDENCE_OUT = process.env.ORVLET_TOPOLOGY_TUNE_OVER_BUDGET_EVIDENCE_OUT ?? "";
const skip = ENGINE && existsSync(ENGINE) && MODEL && existsSync(MODEL)
  ? false
  : "opt-in: needs ORVLET_ENGINE_TEST_BINARY and ORVLET_TOPOLOGY_TUNE_REAL_MODEL (a GGUF chat model)";
const ALIAS = "placed";
const TOKEN = "cd".repeat(32);
const MIN_WIRED_LIMIT = 256 * 1024 * 1024;

test("over the Metal budget: the default load is refused and a CPU map is recommended without a reference", { skip, timeout: 1_800_000 }, async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "orvlet-topology-over-budget-")));
  const previousHome = process.env.ORVLET_DESKTOP_HOME_DIR, previousPolicy = process.env.ORVLET_MANAGED_POLICY_FILE;
  process.env.ORVLET_DESKTOP_HOME_DIR = home;
  delete process.env.ORVLET_MANAGED_POLICY_FILE;
  const dataRoot = join(home, ".orvlet");
  const settingsFile = join(dataRoot, "v2", "setting.json");
  const evidence: Record<string, unknown> = {};
  const engineLines: string[] = []; // The Engine's stderr (llama.cpp buffer reports); no prompts or answers.
  let engine: OrvletEngineProcess | undefined;
  try {
    const folder = join(home, "library", "gguf");
    await mkdir(folder, { recursive: true });
    const linked = join(folder, basename(MODEL));
    await link(await realpath(MODEL), linked);
    await mkdir(join(dataRoot, "v2"), { recursive: true });
    const settings = createSettingService();
    const start = async () => startOrvletEngineProcess({
      executablePath: ENGINE, token: TOKEN,
      engineOptions: { ...buildOrvletEngineOptions(await settings.get() as never, dataRoot, home), idleUnloadSeconds: 0, promptReuse: false } as never,
      logger: { info: (line: string) => { engineLines.push(line); }, warn: (line: string) => { engineLines.push(line); } },
      startTimeoutMs: 60_000,
    });
    const status = async (e: OrvletEngineProcess) =>
      orvletEngineStatusSchema.parse(await e.request("status", undefined, { timeoutMs: 30_000 }));
    const loadAlias = async (e: OrvletEngineProcess) => {
      await e.request("load", { preset: ALIAS }, { timeoutMs: 600_000 });
      return status(e);
    };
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

    // 1. Without a limit: what the default placement and a half-CPU topology file reserve.
    await settings.update({ orvletModelLibraryFolders: [{ id: "gguf", path: folder }], orvletEnginePresets: [] } as never);
    engine = await start();
    const listed = (await engine.request("listModels", { refresh: true }, { timeoutMs: 300_000 })) as
      | { models?: Array<{ id: string }> } | Array<{ id: string }>;
    const target = (Array.isArray(listed) ? listed : (listed.models ?? [])).find((model) => model.id.endsWith(basename(MODEL)))?.id;
    assert.ok(target, "the GGUF is listed");
    // A short context keeps each turn's cache reservation small next to the weights.
    const original = { model: target, alias: ALIAS, temperature: 0.3, contextTokens: 2048 };
    // An explicit empty map is the default all-Metal placement even with a topology file beside the model.
    const allMetal = { model: target, alias: "all-metal", contextTokens: 2048, cpuLayerRanges: [] };
    await settings.update({ orvletEnginePresets: [original, allMetal] } as never);
    await engine.stop();
    engine = await start();
    const unfiled = await loadAlias(engine);
    const layerCount = unfiled.model!.layerCount!;
    const half = Math.floor(layerCount / 2);
    const reservedDefault = unfiled.memory.reservedBytes;
    await engine.request("unload", undefined, { timeoutMs: 120_000 });
    await writeFile(`${linked}.orvlet-topology.json`, JSON.stringify({ version: 1, cpuLayerRanges: [{ start: 0, end: half }] }));
    const filed = await loadAlias(engine);
    assert.equal(filed.model!.topologySource, "file");
    assert.equal(filed.model!.cpuLayers, half);
    const reservedHalf = filed.memory.reservedBytes;
    assert.ok(reservedHalf < reservedDefault, "a half-CPU placement reserves less Metal-side memory");
    evidence.steady = { layerCount, half, reservedDefault, reservedHalf,
      defaultMetal: unfiled.model!.metalWeightBytes, halfMetal: filed.model!.metalWeightBytes };
    await engine.stop();

    // 2. A GGUF load briefly holds more than its steady reservation (a transient lease while it loads),
    //    and each turn reserves its cache, so the limit is found by real loads and turns: from the sum of both steady reservations downwards, the
    //    first wired limit (whole MiB, at least the Engine's 256 MiB minimum) at which the memory
    //    governor refuses the default placement and still admits the half-CPU topology file and a turn on it.
    const top = reservedDefault + reservedHalf, bottom = Math.max(MIN_WIRED_LIMIT, reservedHalf);
    const probes: Array<{ wiredLimit: number; defaultRefusal: string | null; halfAdmitted: boolean | null }> = [];
    let wiredLimit = 0, refusal = "";
    for (let step = 0; step <= 16; step += 1) {
      const limit = Math.floor((top - ((top - bottom) * step) / 16) / 1_048_576) * 1_048_576;
      await settings.update({ orvletEngineWiredLimitBytes: limit } as never);
      engine = await start();
      let message: string | null = null;
      try {
        await engine.request("load", { preset: allMetal.alias }, { timeoutMs: 600_000 });
      } catch (error) { message = (error as Error).message; }
      let admitted: boolean | null = null;
      if (message !== null) {
        assert.equal((await status(engine)).memory.reservedBytes, 0, "a refused load holds no reservation");
        // Admitted means the half-CPU map loads and also runs a turn (its cache is reserved per turn).
        admitted = await loadAlias(engine).then(() => chat(engine!)).then((tokens) => tokens > 0, () => false);
      }
      probes.push({ wiredLimit: limit, defaultRefusal: message, halfAdmitted: admitted });
      if (message !== null && admitted) { wiredLimit = limit; refusal = message; break; }
      await engine.stop();
      if (admitted === false) break; // a lower limit cannot admit the half-CPU map either
    }
    evidence.probes = probes;
    assert.ok(wiredLimit, "a wired limit refuses the default placement and admits the half-CPU map; use a larger GGUF otherwise");
    assert.match(refusal, /memory|budget|free/iu, "the memory governor refused the default placement");
    evidence.calibration = { wiredLimit, refusal };
    const placedByFile = await status(engine!);
    assert.equal(placedByFile.model!.cpuLayers, half);
    assert.equal(placedByFile.model!.topologySource, "file");
    assert.equal(placedByFile.memory.budgetBytes, wiredLimit, "the Engine's budget is the wired limit");

    // 3. The real sweep over the control channel.
    const started = Date.now();
    const raw = await engine.request("tuneGGUFTopology", { id: randomUUID(), model: target, promptTokens: 128, maxTokens: 64, runs: 3 },
      { timeoutMs: 1_200_000 });
    const parsed = orvletEngineTopologyTuneReceiptSchema.safeParse(raw);
    assert.ok(parsed.success, `the receipt passes the shared schema: ${JSON.stringify(parsed.error?.issues)} ${JSON.stringify(raw).slice(0, 4000)}`);
    const receipt = parsed.data;
    evidence.sweep = {
      seconds: (Date.now() - started) / 1000, metalBudgetBytes: receipt.metalBudgetBytes, recommended: receipt.recommended,
      conditions: receipt.conditions, machine: receipt.machine, version: receipt.version,
      candidates: receipt.candidates.map((candidate) => ({
        map: candidate.cpuLayerRanges, cpuLayers: candidate.cpuLayers, metal: candidate.metalWeightBytes, host: candidate.hostWeightBytes,
        fits: candidate.fits, refused: candidate.refused ?? null, median: candidate.medianGenerationTokensPerSecond,
        matches: candidate.outputMatchesBaseline ?? null, rates: candidate.samples.map((sample) => sample.generationTokensPerSecond),
      })),
    };
    assert.equal(receipt.metalBudgetBytes, wiredLimit);
    assert.equal(receipt.candidates[0]!.cpuLayerRanges.length, 0);
    assert.ok(receipt.candidates[0]!.refused, "the default placement was refused, not measured");
    assert.equal(receipt.candidates[0]!.samples.length, 0);
    for (const candidate of receipt.candidates)
      assert.equal(candidate.outputMatchesBaseline, undefined, "without a reference no output is compared");
    const withheld = receipt.conditions?.recommendationWithheld ?? [];
    assert.deepEqual(withheld, [], `the recommendation was withheld (${withheld.join(", ")}); rerun under steady conditions`);
    const recommended = receipt.recommended;
    assert.ok(recommended && recommended.length > 0, "a non-empty CPU layer map is recommended");
    const winner = receipt.candidates.find((candidate) => JSON.stringify(candidate.cpuLayerRanges) === JSON.stringify(recommended))!;
    assert.equal(winner.fits, true);
    assert.equal(winner.samples.length, 3);
    const after = await status(engine);
    assert.equal(after.model?.topologySource, "file", "the sweep reloaded the model as it was");
    assert.equal(after.model?.cpuLayers, half);

    // 4. Apply through the canonical settings owner; a restarted Engine places the preset map.
    const expectedPreset = captureTopologyTargetPreset((await settings.get()).orvletEnginePresets!, target, ALIAS);
    const tuning = { device: receipt.device!, modelIdentity: receipt.modelIdentity!, cpuLayerRanges: recommended, measuredAt: receipt.createdAt };
    assert.deepEqual(await settings.applyOrvletEngineTopologyWinner!({ operationId: randomUUID(), model: target, alias: ALIAS,
      expectedPreset, change: { kind: "apply", cpuLayerRanges: recommended, tuning } }), { outcome: "applied" });
    const persisted = JSON.parse(await readFile(settingsFile, "utf8")) as { orvletEnginePresets: unknown[] };
    assert.deepEqual(persisted.orvletEnginePresets, [{ ...original, cpuLayerRanges: recommended, topologyTuning: tuning }, allMetal]);
    await engine.stop();
    engine = await start();
    const placed = await loadAlias(engine);
    assert.equal(placed.model!.topologySource, "preset");
    assert.equal(placed.model!.cpuLayers, winner.cpuLayers);
    assert.equal(placed.model!.metalWeightBytes, winner.metalWeightBytes);
    assert.ok(placed.memory.reservedBytes <= wiredLimit);
    evidence.applied = { cpuLayers: placed.model!.cpuLayers, metal: placed.model!.metalWeightBytes, host: placed.model!.hostWeightBytes,
      reserved: placed.memory.reservedBytes, completionTokens: await chat(engine) };
    assert.ok((evidence.applied as { completionTokens: number }).completionTokens > 0, "the placed model answers");
  } finally {
    await engine?.stop().catch(() => {});
    if (EVIDENCE_OUT) {
      await writeFile(EVIDENCE_OUT, `${JSON.stringify(evidence, null, 2)}\n`);
      // The Engine's own structured log (no prompts or answers) for the receipt.
      await cp(join(dataRoot, "engine", "logs"), `${EVIDENCE_OUT}.logs`, { recursive: true }).catch(() => {});
      await writeFile(`${EVIDENCE_OUT}.stderr.log`, `${engineLines.join("\n")}\n`);
    }
    if (previousHome === undefined) delete process.env.ORVLET_DESKTOP_HOME_DIR;
    else process.env.ORVLET_DESKTOP_HOME_DIR = previousHome;
    if (previousPolicy !== undefined) process.env.ORVLET_MANAGED_POLICY_FILE = previousPolicy;
    await rm(home, { recursive: true, force: true });
  }
});
