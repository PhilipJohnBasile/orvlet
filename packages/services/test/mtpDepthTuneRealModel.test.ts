// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

// Ledger row 505 (specs/orvlet-engine-mtp-depth-autotuning-v153-row-1115.md): the real Engine tunes a
// GGUF's own MTP depth on this Mac, the canonical settings owner saves only the measured winner with
// its device/model binding, a restarted Engine loads with it, a stale binding falls back to ordinary
// decoding, and a model without MTP layers is refused. Opt-in: it loads real local models.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { link, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { startOrvletEngineProcess, type OrvletEngineProcess } from "../../desktop/src/main/orvletEngineProcess.ts";
import { buildOrvletEngineOptions } from "@orvlet/shared/orvlet-engine-options";
import { captureMtpTargetPreset } from "@orvlet/shared/orvlet-engine";
import { orvletEngineMtpTuneReceiptSchema } from "@orvlet/shared/orvlet-engine-runtime";
import { createSettingService } from "../src/setting/settingService.js";

const ENGINE = process.env.ORVLET_ENGINE_TEST_BINARY ?? "";
const TARGET = process.env.ORVLET_MTP_TUNE_REAL_TARGET ?? "";
const PLAIN = process.env.ORVLET_MTP_TUNE_REAL_PLAIN ?? "";
const RECEIPT_OUT = process.env.ORVLET_MTP_TUNE_REAL_RECEIPT_OUT ?? "";
// 64 output tokens by default: at 128 ordinary decoding usually won on this Mac, which left the saved
// non-null depth path unobserved. REQUIRE_MTP_WINNER=1 makes a plain-decoding winner a failure, so a
// receipt run proves a non-null depth surviving Apply and restart.
const MAX_TOKENS = Number(process.env.ORVLET_MTP_TUNE_REAL_MAX_TOKENS ?? 64);
const REQUIRE_MTP_WINNER = process.env.ORVLET_MTP_TUNE_REAL_REQUIRE_MTP_WINNER === "1";
const skip = ENGINE && existsSync(ENGINE) && TARGET && existsSync(TARGET) && PLAIN && existsSync(PLAIN)
  ? false
  : "opt-in: needs ORVLET_ENGINE_TEST_BINARY, ORVLET_MTP_TUNE_REAL_TARGET (an MTP GGUF) and ORVLET_MTP_TUNE_REAL_PLAIN (a GGUF without MTP layers)";
const ALIAS = "tuned";
const HEX = /^[0-9a-f]{64}$/u;

type Verification = { roundCount: number; draftTokenCount: number; targetModelCallCount: number };
type Receipt = {
  object: string; model: string; bestDepth: number | null; createdAt: string; receiptPath?: string;
  device?: string; modelIdentity?: string; format?: string;
  settings: { promptTokens: number; maxTokens: number; runs: number };
  /** Thermal/power conditions (row 1115); a withheld recommendation makes the UI refuse Apply. */
  conditions?: { recommendationWithheld?: string[]; minimumDutyCycle?: number; powerModes?: string[] };
  trialOrder?: number[][];
  candidates: Array<{ depth: number | null; medianGenerationTokensPerSecond: number; outputMatchesBaseline?: boolean;
    samples: Array<{ outputTokens: number; generationTokensPerSecond: number; durationMs: number;
      verification?: Verification; matchesBaseline?: boolean }> }>;
};
type Loaded = { id: string; alias?: string | null; mtpDepth?: number | null; mtpRequestedDepth?: number | null;
  mtpUnavailable?: string | null; mtpTuningStale?: string | null };
type Status = { model?: Loaded | null };

test("a real Engine tunes MTP depth, the settings owner saves the bound winner and a restart uses it", { skip, timeout: 1_800_000 }, async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "orvlet-mtp-tune-real-")));
  const previousHome = process.env.ORVLET_DESKTOP_HOME_DIR, previousPolicy = process.env.ORVLET_MANAGED_POLICY_FILE;
  process.env.ORVLET_DESKTOP_HOME_DIR = home;
  delete process.env.ORVLET_MANAGED_POLICY_FILE;
  const dataRoot = join(home, ".orvlet");
  const settingsFile = join(dataRoot, "v2", "setting.json");
  const evidence: Record<string, unknown> = {};
  let engine: OrvletEngineProcess | undefined;
  try {
    // Hard links keep the real model files without copying them; each model has its own library folder.
    const library = async (id: string, file: string) => {
      const folder = join(home, "library", id);
      await mkdir(folder, { recursive: true });
      await link(await realpath(file), join(folder, basename(file)));
      return { id, path: folder };
    };
    const folders = [await library("mtp", TARGET), await library("plain", PLAIN)];
    await mkdir(join(dataRoot, "v2"), { recursive: true });
    const settings = createSettingService();
    const optionsFrom = async () => ({
      ...buildOrvletEngineOptions(await settings.get() as never, dataRoot, home),
      idleUnloadSeconds: 0, promptReuse: false,
    });
    const start = async () => startOrvletEngineProcess({
      executablePath: ENGINE, token: randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", ""),
      engineOptions: await optionsFrom() as never, logger: { info() {}, warn() {} }, startTimeoutMs: 60_000,
    });
    const status = async (e: OrvletEngineProcess) => (await e.request("status", undefined, { timeoutMs: 30_000 })) as Status;
    const loadAlias = async (e: OrvletEngineProcess) =>
      (await e.request("load", { preset: ALIAS }, { timeoutMs: 600_000 })) as Status;
    const reconfigure = async (e: OrvletEngineProcess) => {
      const outcome = (await e.request("configure", { options: await optionsFrom() }, { timeoutMs: 120_000 })) as { state?: string; configureRequestId?: string };
      assert.equal(outcome.state, "completed", "configure applied the saved presets");
      if (outcome.configureRequestId) await e.request("ackConfigureOutcome", { configureRequestId: outcome.configureRequestId }, { timeoutMs: 5_000 });
    };
    const writePresets = async (presets: unknown[]) => {
      await settings.update({ orvletModelLibraryFolders: folders, orvletEnginePresets: presets } as never);
    };

    // 1. Discover both real models through the library folders.
    await writePresets([]);
    engine = await start();
    const listed = (await engine.request("listModels", { refresh: true }, { timeoutMs: 300_000 })) as
      | { models?: Array<{ id: string; kind?: string }> } | Array<{ id: string; kind?: string }>;
    const models = (Array.isArray(listed) ? listed : (listed.models ?? [])).filter((model) => model.kind !== "embedding");
    const target = models.find((model) => model.id.includes(basename(TARGET, ".gguf")))?.id;
    const plain = models.find((model) => model.id.includes(basename(PLAIN, ".gguf")))?.id;
    assert.ok(target && plain, `both models are listed: ${models.map((model) => model.id).join(", ")}`);
    evidence.models = { target, plain };

    // 2. The user's preset requests MTP depth 1 with an unrelated field that Apply must preserve.
    await writePresets([{ model: target, alias: ALIAS, mtpDepth: 1, temperature: 0.3 }, { model: plain, seed: 7 }]);
    await reconfigure(engine);
    const loaded = (await loadAlias(engine)).model ?? (await status(engine)).model;
    assert.equal(loaded?.mtpDepth, 1, "the GGUF's own MTP layers are active at the preset depth");
    assert.equal(loaded?.mtpUnavailable ?? null, null);

    // 3. Tune: ordinary decoding plus the exact depths 1-2 (the default sweep since row 1114; depth 3
    //    needs includeInexactDepths), measured on this Mac.
    const sweep = randomUUID();
    const started = Date.now();
    const receipt = (await engine.request("tuneMTPDepth", { id: sweep, model: target, promptTokens: 128, maxTokens: MAX_TOKENS, runs: 3 },
      { timeoutMs: 1_200_000 })) as Receipt;
    evidence.tuneSeconds = (Date.now() - started) / 1000;
    evidence.receipt = receipt;
    assert.equal(receipt.object, "orvlet.mtp-depth-autotune");
    assert.deepEqual(receipt.candidates.map((candidate) => candidate.depth), [null, 1, 2]);
    assert.deepEqual(receipt.trialOrder, [[0, 1, 2], [1, 2, 0], [2, 0, 1]], "the deterministic candidate rotation");
    for (const candidate of receipt.candidates) {
      assert.equal(candidate.samples.length, 3);
      assert.ok(candidate.medianGenerationTokensPerSecond > 0);
      assert.equal(typeof candidate.outputMatchesBaseline, "boolean", "each candidate's output was compared with ordinary decoding");
      for (const sample of candidate.samples) {
        assert.ok(sample.durationMs > 0 && sample.outputTokens > 1);
        if (candidate.depth === null) assert.equal(sample.verification, undefined);
        else assert.ok(sample.verification && sample.verification.roundCount > 0 && sample.verification.draftTokenCount > 0
          && sample.verification.targetModelCallCount > 0, "every MTP sample completed real verification rounds");
      }
    }
    assert.equal(receipt.candidates[0]!.outputMatchesBaseline, true);
    const eligible = receipt.candidates.filter((candidate) => candidate.outputMatchesBaseline !== false);
    const fastest = Math.max(...eligible.map((candidate) => candidate.medianGenerationTokensPerSecond));
    const winner = receipt.candidates.find((candidate) => candidate.depth === receipt.bestDepth);
    assert.ok(winner && winner.outputMatchesBaseline !== false, "the winner is a measured, correct candidate");
    if (REQUIRE_MTP_WINNER) assert.notEqual(receipt.bestDepth, null, "an MTP depth won this sweep (rerun if plain decoding won)");
    assert.equal(winner.medianGenerationTokensPerSecond, fastest, "the winner is the fastest correct candidate");
    assert.equal(receipt.format, "gguf");
    assert.ok(receipt.device && HEX.test(receipt.modelIdentity ?? ""), "the receipt binds the device and model content");
    assert.ok(receipt.receiptPath && receipt.receiptPath.startsWith(join(dataRoot, "engine")), "the receipt is saved locally");
    assert.equal((await stat(receipt.receiptPath)).mode & 0o777, 0o600);
    const saved = await readFile(receipt.receiptPath, "utf8");
    assert.ok(!saved.includes("MTP trial") && !saved.includes("outputDigest"), "no prompt, answer or digest is stored");
    if (RECEIPT_OUT) await writeFile(RECEIPT_OUT, saved);

    // A sweep measured while throttled or on changed power is not applied by the UI; report it instead.
    const withheld = receipt.conditions?.recommendationWithheld ?? [];
    assert.deepEqual(withheld, [], `the sweep's recommendation was withheld (${withheld.join(", ")}); rerun under steady conditions`);
    assert.equal(orvletEngineMtpTuneReceiptSchema.safeParse(receipt).success, true, "the real receipt passes the shared schema");

    // 3b. A real withheld recommendation (row 1115): Orvlet's quiet power mode makes the Engine pace
    //     decoding at half duty, so the sweep is "throttled" and the settings owner itself refuses it.
    await settings.update({ orvletEnginePowerMode: "quiet" } as never);
    await reconfigure(engine);
    await loadAlias(engine);
    const quiet = (await engine.request("tuneMTPDepth", { id: randomUUID(), model: target, promptTokens: 64, maxTokens: 32, runs: 2 },
      { timeoutMs: 1_200_000 })) as Receipt;
    evidence.quietReceipt = quiet;
    assert.ok(quiet.conditions?.recommendationWithheld?.includes("throttled"), "the quiet-mode sweep's recommendation is withheld");
    assert.equal(quiet.conditions?.minimumDutyCycle, 0.5);
    assert.deepEqual(quiet.conditions?.powerModes, ["quiet"]);
    assert.equal(orvletEngineMtpTuneReceiptSchema.safeParse(quiet).success, true);
    const settingsBeforeQuiet = await readFile(settingsFile, "utf8");
    const quietOutcome = await settings.applyOrvletEngineMtpWinner!({ operationId: randomUUID(), model: target, alias: ALIAS,
      bestDepth: quiet.bestDepth, expectedPreset: captureMtpTargetPreset((await settings.get()).orvletEnginePresets!, target, ALIAS),
      tuning: { device: quiet.device!, modelIdentity: quiet.modelIdentity!, depth: quiet.bestDepth, measuredAt: quiet.createdAt },
      receipt: quiet as never });
    assert.deepEqual(quietOutcome, { outcome: "withheld" });
    assert.equal(await readFile(settingsFile, "utf8"), settingsBeforeQuiet, "a withheld winner changes no setting");
    evidence.quietOutcome = quietOutcome;
    await settings.update({ orvletEnginePowerMode: "balanced" } as never);
    await reconfigure(engine);

    // 4. Apply through the canonical settings owner: only the measured winner and its binding are saved.
    const before = await settings.get();
    const expectedPreset = captureMtpTargetPreset(before.orvletEnginePresets!, target, ALIAS);
    const tuning = { device: receipt.device!, modelIdentity: receipt.modelIdentity!, depth: receipt.bestDepth, measuredAt: receipt.createdAt };
    await assert.rejects(settings.applyOrvletEngineMtpWinner!({ operationId: randomUUID(), model: target, alias: ALIAS,
      bestDepth: receipt.bestDepth === 2 ? 1 : 2, expectedPreset, tuning, receipt: receipt as never }),
      "a depth other than the bound winner is refused");
    assert.deepEqual(await settings.applyOrvletEngineMtpWinner!({ operationId: randomUUID(), model: target, alias: ALIAS,
      bestDepth: receipt.bestDepth, expectedPreset, tuning, receipt: receipt as never }), { outcome: "applied" });
    const persisted = JSON.parse(await readFile(settingsFile, "utf8")) as { orvletEnginePresets: Array<Record<string, unknown>> };
    const savedPreset = persisted.orvletEnginePresets.find((preset) => preset.model === target && preset.alias === ALIAS)!;
    assert.deepEqual(savedPreset, { model: target, alias: ALIAS, temperature: 0.3, mtpTuning: tuning,
      ...(receipt.bestDepth === null ? {} : { mtpDepth: receipt.bestDepth }) });
    assert.deepEqual(persisted.orvletEnginePresets.find((preset) => preset.model === plain), { model: plain, seed: 7 });
    evidence.savedPreset = savedPreset;

    // 5. Restart: a new Engine process receives the saved presets in hello and loads the tuned depth.
    await engine.stop();
    engine = await start();
    const restarted = (await loadAlias(engine)).model ?? (await status(engine)).model;
    assert.equal(restarted?.mtpDepth ?? null, receipt.bestDepth, "the restarted Engine uses the tuned depth");
    assert.equal(restarted?.mtpTuningStale ?? null, null);
    evidence.restarted = restarted;

    // 6. A binding from another Mac, then from other model files, is not used: ordinary decoding.
    const rebind = async (change: Partial<typeof tuning>, depth: number) => {
      await writePresets([{ ...savedPreset, mtpDepth: depth, mtpTuning: { ...tuning, depth, ...change } }, { model: plain, seed: 7 }]);
      await engine!.request("unload", undefined, { timeoutMs: 120_000 });
      await reconfigure(engine!);
      return (await loadAlias(engine!)).model ?? (await status(engine!)).model;
    };
    const otherDevice = await rebind({ device: "Another Apple chip / 17179869184" }, 2);
    assert.equal(otherDevice?.mtpTuningStale, "device");
    assert.equal(otherDevice?.mtpDepth ?? null, null);
    assert.equal(otherDevice?.mtpRequestedDepth, 2);
    const otherModel = await rebind({ modelIdentity: "0".repeat(64) }, 2);
    assert.equal(otherModel?.mtpTuningStale, "model");
    assert.equal(otherModel?.mtpDepth ?? null, null);
    const presetsAfterStale = (JSON.parse(await readFile(settingsFile, "utf8")) as { orvletEnginePresets: unknown[] }).orvletEnginePresets;
    assert.equal((presetsAfterStale[0] as { mtpDepth?: number }).mtpDepth, 2, "a stale binding never rewrites the preset");
    evidence.stale = { device: otherDevice, model: otherModel };

    // 7. A GGUF without MTP layers loads with ordinary decoding and cannot be tuned; nothing is saved.
    await writePresets([{ model: plain, alias: ALIAS, mtpDepth: 1 }]);
    await engine.request("unload", undefined, { timeoutMs: 120_000 });
    await reconfigure(engine);
    const plainLoaded = (await loadAlias(engine)).model ?? (await status(engine)).model;
    assert.equal(plainLoaded?.mtpDepth ?? null, null);
    assert.ok(plainLoaded?.mtpUnavailable, "the load reports why MTP is unavailable");
    const receiptsBefore = await readdir(join(dataRoot, "engine", "benchmarks"));
    await assert.rejects(engine.request("tuneMTPDepth", { id: randomUUID(), model: plain, runs: 2 }, { timeoutMs: 120_000 }),
      /MTP/u, "a model without MTP layers is refused");
    assert.deepEqual(await readdir(join(dataRoot, "engine", "benchmarks")), receiptsBefore, "a refused sweep saves no receipt");
    evidence.fallback = plainLoaded;
  } finally {
    await engine?.stop().catch(() => {});
    if (process.env.ORVLET_MTP_TUNE_REAL_EVIDENCE_OUT) {
      await writeFile(process.env.ORVLET_MTP_TUNE_REAL_EVIDENCE_OUT, `${JSON.stringify(evidence, null, 2)}\n`);
    }
    if (previousHome === undefined) delete process.env.ORVLET_DESKTOP_HOME_DIR;
    else process.env.ORVLET_DESKTOP_HOME_DIR = previousHome;
    if (previousPolicy !== undefined) process.env.ORVLET_MANAGED_POLICY_FILE = previousPolicy;
    await rm(home, { recursive: true, force: true });
  }
});
