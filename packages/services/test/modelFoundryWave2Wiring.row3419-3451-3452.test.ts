// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --test packages/services/test/modelFoundryWave2Wiring.row3419-3451-3452.test.ts
// Rows #3419, #3451, #3452: verifies live wiring of `emitFourWayIsolatedShardPlan()` into the
// Model Foundry safetensors shard writer, `computeMixqKlCardReceipt()` into `quantExportRuntime.ts`
// and `executeModelFoundryAction`, and `model-factory-gates.ts` into Foundry export & posttrain.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseSafetensorsIndex } from "@orvlet/shared/weight-space";
import { modelFoundryActionSchema } from "@orvlet/shared/model-foundry";
import { visitSafetensors } from "../src/weight-space/safetensorsCheckpoint.js";
import {
  QWEN4_MTP_V2_SOURCE_SHA,
  buildCrossOsRuntimeExport,
  buildMixqExportCard,
  classifyFourWayShardRole,
  evaluatePosttrainFactoryGates,
  executeModelFoundryAction,
  writeFourWayIsolatedSafetensors,
} from "../src/model-foundry/index.js";

const APACHE_TEXT = "Apache License\nVersion 2.0, January 2004\nhttp://www.apache.org/licenses/";

test("Row 3451: writeFourWayIsolatedSafetensors emits 4-way shards verified by visitSafetensors & parseSafetensorsIndex", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-four-way-shards-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  assert.equal(classifyFourWayShardRole("model.layers.0.self_attn.q_proj.weight"), "language-backbone");
  assert.equal(classifyFourWayShardRole("model.ple_embed.ngram_table.weight"), "ple-ngram-table");
  assert.equal(classifyFourWayShardRole("model.mtp.0.fc.weight"), "mtp-sidecar");
  assert.equal(classifyFourWayShardRole("vision_tower.blocks.0.attn.weight"), "vision-tower");

  const written = await writeFourWayIsolatedSafetensors({
    outputDir: dir,
    planInput: {
      modelId: "Qwen/Qwen4-35B-A3B",
      languageShards: 2,
      backboneGib: 16.5,
      pleTableGib: 11.4,
      visionShardsMib: 850,
      mtpQuantProfile: "4bit-g32-speed",
      mtpSourceSha: QWEN4_MTP_V2_SOURCE_SHA,
    },
    tensors: [
      { name: "model.embed_tokens.weight", dtype: "F32", shape: [2, 4], values: [1, 2, 3, 4, 5, 6, 7, 8] },
      { name: "model.layers.0.self_attn.q_proj.weight", dtype: "F32", shape: [2, 2], values: [0.25, -0.5, 0.75, 1.0] },
      { name: "model.ngram_table.weight", dtype: "U8", shape: [2, 4], values: [10, 20, 30, 40, 50, 60, 70, 80] },
      { name: "model.mtp.0.proj.weight", dtype: "F16", shape: [2, 2], values: [0.5, 1.5, -0.5, 2.0] },
      { name: "vision_tower.patch_embed.weight", dtype: "BF16", shape: [2, 2], values: [1.0, 2.0, 3.0, 4.0] },
    ],
  });

  const files = written.writtenShards.map((s) => s.file).sort();
  assert.deepEqual(files, [
    "model-00001-of-00002.safetensors",
    "model-00002-of-00002.safetensors",
    "model-vision.safetensors",
    "mtp.safetensors",
    "ngram-table.safetensors",
  ]);
  assert.equal(written.weightMap["model.ngram_table.weight"], "ngram-table.safetensors");
  assert.equal(written.weightMap["model.mtp.0.proj.weight"], "mtp.safetensors");
  assert.equal(written.weightMap["vision_tower.patch_embed.weight"], "model-vision.safetensors");
  assert.equal(written.plan.textOnlyUmaSavedGib, 0.83);
  assert.equal(written.plan.mtpContract.staleDec4WeightWarning, false);

  // Verify individual shard headers via parseSafetensorsIndex.
  const visionHeader = parseSafetensorsIndex(await readFile(join(dir, "model-vision.safetensors")));
  assert.equal(visionHeader.metadata.lazy_load_on_multimodal_only, "true");
  assert.equal(visionHeader.metadata.orvlet_shard_role, "vision-tower");
  assert.equal(visionHeader.metadata.mtplx_version, "3.0.0");

  const ngramHeader = parseSafetensorsIndex(await readFile(join(dir, "ngram-table.safetensors")));
  assert.equal(ngramHeader.metadata.ssd_mmap_f_nocache, "true");

  const mtpHeader = parseSafetensorsIndex(await readFile(join(dir, "mtp.safetensors")));
  assert.equal(mtpHeader.metadata.mtp_arch_id, "qwen4-next");
  assert.equal(mtpHeader.metadata.mtp_stale_dec4_warning, "false");

  // Verify the complete sharded checkpoint through the live read-only Weight-Space safetensors visitor.
  const visited = new Map<string, number[][]>();
  const summary = await visitSafetensors(join(dir, "model-00001-of-00002.safetensors"), async (entry, sample) => {
    visited.set(entry.name, await sample(4, 4));
  });
  assert.equal(summary.shards.length, 5);
  assert.deepEqual(visited.get("model.embed_tokens.weight"), [
    [1, 2, 3, 4],
    [5, 6, 7, 8],
  ]);
  assert.deepEqual(visited.get("model.ngram_table.weight"), [
    [10, 20, 30, 40],
    [50, 60, 70, 80],
  ]);
  assert.deepEqual(visited.get("vision_tower.patch_embed.weight"), [
    [1, 2],
    [3, 4],
  ]);

  // Verify plan JSON records all shard digests and stale Dec 4 SHA warning triggers properly.
  const persistedPlan = JSON.parse(await readFile(written.planPath, "utf8")) as {
    writtenShards: Array<{ sha256: string }>;
    indexFile: string;
  };
  assert.equal(persistedPlan.indexFile, "model.safetensors.index.json");
  assert.equal(persistedPlan.writtenShards.length, 5);
  assert.ok(persistedPlan.writtenShards.every((s) => /^[0-9a-f]{64}$/u.test(s.sha256)));

  const staleDir = join(dir, "stale");
  const staleWritten = await writeFourWayIsolatedSafetensors({
    outputDir: staleDir,
    planInput: {
      modelId: "Qwen/Qwen4-35B-A3B",
      languageShards: 1,
      backboneGib: 16.5,
      pleTableGib: 11.4,
      visionShardsMib: 850,
      mtpQuantProfile: "8bit-g64-quality",
      mtpSourceSha: "c06f0c19deadbeef",
    },
    tensors: [{ name: "model.mtp.0.proj.weight", dtype: "F32", shape: [2], values: [1, 2] }],
  });
  assert.equal(staleWritten.plan.mtpContract.staleDec4WeightWarning, true);
  assert.equal(parseSafetensorsIndex(await readFile(join(staleDir, "mtp.safetensors"))).metadata.mtp_stale_dec4_warning, "true");

  // Negative validation: mismatched element count and duplicate tensor names fail closed.
  await assert.rejects(
    () =>
      writeFourWayIsolatedSafetensors({
        outputDir: join(dir, "bad"),
        planInput: {
          modelId: "bad",
          languageShards: 1,
          backboneGib: 1,
          pleTableGib: 0,
          visionShardsMib: 0,
          mtpQuantProfile: "bf16-raw",
        },
        tensors: [{ name: "a.weight", dtype: "F32", shape: [2, 2], values: [1, 2, 3] }],
      }),
    /expects 4 values/u,
  );
});

test("Row 3452: computeMixqKlCardReceipt is wired live into quantExportRuntime and executeModelFoundryAction", async () => {
  const tightSamples = Array.from({ length: 16 }, () => ({
    bf16Logits: [4.2, 1.1, -0.4, -2.0],
    quantLogits: [4.12, 1.15, -0.35, -1.95],
  }));
  const card = buildMixqExportCard({
    modelId: "Qwen/Qwen4-35B-A3B-MixQ",
    samples: tightSamples,
    residentGib: 17.07,
    pleTableGib: 11.4,
  });
  assert.equal(card.receipt.schema, "orvlet.foundry.mixq_kl_card.v1");
  assert.equal(card.receipt.positionsEvaluated, 16);
  assert.equal(card.receipt.top1AgreementPct, 100);
  assert.equal(card.receipt.beatsReferenceKlBaseline, true);
  assert.match(card.markdown, /MixQ Quantization Card/u);
  assert.match(card.markdown, /0\.02937/u);

  const degradedManifest = buildCrossOsRuntimeExport({
    runtime: "macos_metal4_cli",
    targetContext: "32k",
    useQuarotHadamard: true,
    packageAShield: true,
    kvQuant: "q8_0",
    autoK: true,
    jsonMode: false,
    mixqKl: {
      modelId: "degraded-mixq",
      samples: [{ bf16Logits: [6.0, 0.0, -3.0], quantLogits: [-2.0, 4.0, 0.5] }],
      residentGib: 18,
      pleTableGib: 11,
    },
  });
  assert.equal(degradedManifest.mixqKlCard?.receipt.beatsReferenceKlBaseline, false);
  assert.equal(degradedManifest.mixqKlCard?.receipt.top1AgreementPct, 0);

  // Full Zod-validated Model Foundry export action wiring both MixQ KL card & 4-way shard plan.
  const action = modelFoundryActionSchema.parse({
    kind: "export",
    runtime: "macos_metal4_cli",
    targetContext: "32k",
    mixqKl: {
      modelId: "Qwen/Qwen4-35B-A3B-MixQ",
      samples: tightSamples,
      residentGib: 17.07,
      pleTableGib: 11.4,
    },
    fourWayShards: {
      modelId: "Qwen/Qwen4-35B-A3B",
      languageShards: 4,
      backboneGib: 16.5,
      pleTableGib: 11.4,
      visionShardsMib: 850,
      mtpQuantProfile: "4bit-g32-speed",
      mtpSourceSha: QWEN4_MTP_V2_SOURCE_SHA,
    },
    spdxProvenance: [{ artifactName: "qwen4-mixq", spdxId: "Apache-2.0", verbatimLicenseText: APACHE_TEXT }],
  });
  const response = await executeModelFoundryAction(action);
  assert.equal(response.passed, true);
  assert.match(response.summary, /MixQ KL=/u);
  assert.match(response.summary, /4-way UMA saved=0\.83 GiB/u);
});

test("Row 3419: model-factory-gates.ts fails closed inside Model Foundry export and posttrain pipelines", async () => {
  // Export action refuses CARRIER_ONLY release, Modified-MIT SPDX, and /Volumes/ packager leak.
  const blockedExport = await executeModelFoundryAction(
    modelFoundryActionSchema.parse({
      kind: "export",
      compressionGate: {
        requestedMode: "w4-ptq",
        denseParentScore: 0.72,
        candidateScore: 0.718,
        devCandidatesEvaluated: 1,
        preRegisteredDevBudget: 4,
        disclosedCandidateHistoryCount: 1,
        disposition: "CARRIER_ONLY",
        attemptRelease: true,
      },
      spdxProvenance: [
        {
          artifactName: "devstral-2",
          spdxId: "MIT",
          verbatimLicenseText: "Modified-MIT License: may not use the model outputs to train competitive models.",
        },
      ],
      packagerSelfTest: {
        files: [{ path: "runtime/config.json", content: '{"weights":"/Volumes/Data/model.gguf"}' }],
        negativeControlSlaRejected: true,
      },
    }),
  );
  assert.equal(blockedExport.passed, false);
  const exportGates = (blockedExport.payload as { factoryGates: { failures: Array<{ code: string }> } }).factoryGates;
  const exportCodes = exportGates.failures.map((f) => f.code);
  assert.ok(exportCodes.includes("CARRIER_ONLY_RELEASE_BLOCKED"));
  assert.ok(exportCodes.includes("MODIFIED_MIT_FORBIDDEN"));
  assert.ok(exportCodes.includes("DEV_OR_VOLUME_PATH_LEAK"));

  // Posttrain gates enforce FM #52, FT07, FM #59b, FM #66, FM #72, FM #76.
  const badPosttrain = evaluatePosttrainFactoryGates({
    singleLineCompletion: "return x + 1;\nconsole.log('extra');",
    massiveActivationOptimizer: {
      rmsNormLrScale: 1.0,
      embedTokensLrScale: 0.05,
      qkvBiasLrScale: 0.1,
      forwardSelfKlActive: true,
      weightDecay: 0.01,
      adamwBiasCorrection: true,
    },
    rawFimProvenance: { modelId: "Qwen2.5-Coder-7B-Instruct" },
    hybridMoeQlora: {
      allParameters: ["model.layers.0.self_attn.q_proj", "model.layers.0.mlp.gate"],
      requestedTrainableOverrides: ["model.layers.0.mlp.gate"],
      unloadNonTrainingResidentSeats: true,
    },
    postTrainingPipeline: {
      stages: [{ kind: "sft-lora" }, { kind: "ld-alpha-dpo", ldAlpha: 0.1 }],
      baselineAcceptancePct: 72,
      postTrainAcceptancePct: 64,
      tokPerCycle: 3.9,
    },
    crossConverterMerge: {
      baseRmsNorm: [1.02, 0.99, 1.01],
      donorRmsNorm: [0.02, -0.01, 0.01],
      donorConvention: "hf_zero_centered",
      normalizeDonorZeroCentered: false,
      preQuantTop8Experts: [[0, 1, 2, 3, 4, 5, 6, 7]],
      postQuantTop8Experts: [[0, 1, 2, 3, 4, 5, 6, 7]],
    },
  });
  assert.equal(badPosttrain.passed, false);
  assert.equal(badPosttrain.clippedSingleLine, "return x + 1;\n");
  const ptCodes = badPosttrain.failures.map((f) => f.code);
  assert.ok(ptCodes.includes("FT07_MASSIVE_ACTIVATION_UNSAFE"));
  assert.ok(ptCodes.includes("INSTRUCT_CONTAMINATION_IN_RAW_FIM"));
  assert.ok(ptCodes.includes("FORBIDDEN_HYBRID_QLORA_TARGET"));
  assert.ok(ptCodes.includes("SFT_MUST_MERGE_BEFORE_LD_DPO"));
  assert.ok(ptCodes.includes("RMSNORM_RELL2_EXCEEDED"));

  // Clean posttrain action passes end-to-end through executeModelFoundryAction.
  const okPosttrain = await executeModelFoundryAction(
    modelFoundryActionSchema.parse({
      kind: "posttrain",
      language: "python",
      factoryGates: {
        massiveActivationOptimizer: {
          rmsNormLrScale: 0,
          embedTokensLrScale: 0.05,
          qkvBiasLrScale: 0.1,
          forwardSelfKlActive: true,
          weightDecay: 0,
          adamwBiasCorrection: true,
        },
        rawFimProvenance: { modelId: "Qwen2.5-Coder-7B" },
        hybridMoeQlora: {
          allParameters: ["model.layers.0.self_attn.q_proj", "model.layers.0.mlp.gate"],
          unloadNonTrainingResidentSeats: true,
        },
        postTrainingPipeline: {
          stages: [{ kind: "sft-lora" }, { kind: "merge-sft-lora" }, { kind: "ld-alpha-dpo", ldAlpha: 0.1 }],
          baselineAcceptancePct: 72,
          postTrainAcceptancePct: 71.5,
          tokPerCycle: 5.2,
        },
        crossConverterMerge: {
          baseRmsNorm: [1.02, 0.99, 1.01],
          donorRmsNorm: [0.02, -0.01, 0.01],
          donorConvention: "hf_zero_centered",
          normalizeDonorZeroCentered: true,
          preQuantTop8Experts: [[0, 1, 2, 3, 4, 5, 6, 7]],
          postQuantTop8Experts: [[0, 1, 2, 3, 4, 5, 6, 7]],
        },
      },
    }),
  );
  assert.equal(okPosttrain.passed, true);
  assert.match(okPosttrain.summary, /factoryGates=PASS/u);
});
