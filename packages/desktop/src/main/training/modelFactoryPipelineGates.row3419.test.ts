// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --test packages/desktop/src/main/training/modelFactoryPipelineGates.row3419.test.ts
// Row #3419: verifies `model-factory-gates.ts` fail-closed admission inside Desktop Main
// quantization (`runMlxQuantizeJob`, `runMlxRecipeQuantizeJob`) and native merge (`runNativeLoraMergeJob`).
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { OrvletEngineModel } from "@orvlet/shared/orvlet-engine";
import { presetHyperparameters, trainingHyperparametersSchema, type TrainingJob } from "@orvlet/shared/train-and-export";
import type { ExportContext } from "./trainingExports.js";
import { runMlxQuantizeJob, runNativeLoraMergeJob } from "./trainingExports.js";
import { runMlxRecipeQuantizeJob } from "./trainingRecipeQuantize.js";
import { admitPackagerReleaseGate } from "./modelFactoryPipelineGates.js";

const APACHE_TEXT = "Apache License\nVersion 2.0, January 2004\nhttp://www.apache.org/licenses/";

function makeContext(root: string): {
  context: ExportContext;
  getSpawns: () => number;
  getLastOutcome: () => { error?: string; outputPath?: string; summary?: string } | undefined;
} {
  let spawns = 0;
  let lastOutcome: { error?: string; outputPath?: string; summary?: string } | undefined;
  const context: ExportContext = {
    runner: {
      runStep: async (_jobId: string, _step: string, _cmd: string, args: readonly string[]) => {
        spawns += 1;
        const outIdx = args.indexOf("--output");
        const outDir = outIdx !== -1 ? args[outIdx + 1] : args[0] === "lora-merge" ? args[3] : undefined;
        if (outDir) await mkdir(outDir, { recursive: true });
        return { code: 0, signal: null, lines: ['{"foldedModules":4,"changedCodes":128,"adapterRank":8}'] };
      },
    } as unknown as ExportContext["runner"],
    workerScript: join(root, "worker.py"),
    converterScript: undefined,
    engineExecutable: "/usr/local/bin/orvlet-engine",
    now: () => 1_700_000_000_000,
    jobDirectory: (id) => join(root, "jobs", id),
    finish: (_id, outcome) => {
      lastOutcome = outcome;
    },
  };
  return { context, getSpawns: () => spawns, getLastOutcome: () => lastOutcome };
}

function makeJob(id: string): TrainingJob {
  const hp = trainingHyperparametersSchema.parse(presetHyperparameters("quick"));
  return {
    id,
    kind: "quantize",
    name: id,
    state: "running",
    createdAt: 1,
    updatedAt: 1,
    attempt: 1,
    baseModel: "base-qwen",
    adapterId: "adapter-1",
    hyperparameters: hp,
    iterations: hp.iterations,
  };
}

function makeBaseModel(root: string): OrvletEngineModel {
  return {
    id: "base-qwen",
    name: "Base Qwen",
    path: join(root, "base-model"),
    format: "mlx",
    sizeBytes: 1024,
  } as OrvletEngineModel;
}

test("Row 3419: runMlxQuantizeJob & runMlxRecipeQuantizeJob fail closed before spawning engine on FM #54 and FM #75", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-mfg-quant-"));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  const base = makeBaseModel(root);
  const recipePath = join(root, "recipe.json");
  await writeFile(recipePath, JSON.stringify({ bits: 4, group_size: 32 }));

  // FM #54 CARRIER_ONLY release attempt refused before spawning orvlet-engine.
  const carrier = makeContext(root);
  await runMlxQuantizeJob(carrier.context, makeJob("q-carrier"), {
    base,
    outputDirectory: join(root, "out-carrier"),
    bits: 4,
    groupSize: 32,
    factoryGates: {
      compressionGate: {
        requestedMode: "w4-ptq",
        denseParentScore: 0.72,
        candidateScore: 0.719,
        devCandidatesEvaluated: 1,
        preRegisteredDevBudget: 4,
        disclosedCandidateHistoryCount: 1,
        disposition: "CARRIER_ONLY",
        attemptRelease: true,
      },
    },
  });
  assert.equal(carrier.getSpawns(), 0);
  assert.match(carrier.getLastOutcome()?.error ?? "", /CARRIER_ONLY_RELEASE_BLOCKED/u);

  // FM #75 Qwen Community Clause 2 license refused in recipe quantize before spawning orvlet-engine.
  const qwenClause2 = makeContext(root);
  await runMlxRecipeQuantizeJob(qwenClause2.context, makeJob("q-spdx"), {
    base,
    outputDirectory: join(root, "out-spdx"),
    recipePath,
    factoryGates: {
      spdxProvenance: [
        {
          artifactName: "qwen-restricted",
          spdxId: "Apache-2.0",
          verbatimLicenseText: "Qwen Community License 1.0 (Clause 2: 100 million monthly active users).",
        },
      ],
    },
  });
  assert.equal(qwenClause2.getSpawns(), 0);
  assert.match(qwenClause2.getLastOutcome()?.error ?? "", /QWEN_COMMUNITY_CLAUSE2_FORBIDDEN/u);

  // Passing FM #54 + FM #75 admits quantization and invokes orvlet-engine.
  const passing = makeContext(root);
  await runMlxQuantizeJob(passing.context, makeJob("q-pass"), {
    base,
    outputDirectory: join(root, "out-pass"),
    bits: 4,
    groupSize: 32,
    factoryGates: {
      compressionGate: {
        requestedMode: "w4-ptq",
        denseParentScore: 0.72,
        candidateScore: 0.719,
        devCandidatesEvaluated: 1,
        preRegisteredDevBudget: 4,
        disclosedCandidateHistoryCount: 1,
        disposition: "RELEASE_CANDIDATE",
      },
      spdxProvenance: [{ artifactName: "base-qwen", spdxId: "Apache-2.0", verbatimLicenseText: APACHE_TEXT }],
    },
  });
  assert.equal(passing.getSpawns(), 1);
  assert.equal(passing.getLastOutcome()?.error, undefined);
  assert.equal(passing.getLastOutcome()?.outputPath, join(root, "out-pass"));
});

test("Row 3419: runNativeLoraMergeJob fails closed on FM #66 RMSNorm/overlap & FM #76 SFT-merge/SpecOPD before spawning engine", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-mfg-merge-"));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  const base = makeBaseModel(root);

  // FM #66 unnormalized HF zero-centered RMSNorm rejected.
  const badNorm = makeContext(root);
  await runNativeLoraMergeJob(badNorm.context, makeJob("m-norm"), {
    modelPath: base.path,
    adapterDirectory: join(root, "adapter"),
    outputDirectory: join(root, "merged-norm"),
    base,
    adapterId: "a1",
    factoryGates: {
      crossConverterMerge: {
        baseRmsNorm: [1.01, 0.99, 1.0],
        donorRmsNorm: [0.01, -0.01, 0.0],
        donorConvention: "hf_zero_centered",
        normalizeDonorZeroCentered: false,
        preQuantTop8Experts: [[0, 1, 2, 3, 4, 5, 6, 7]],
        postQuantTop8Experts: [[0, 1, 2, 3, 4, 5, 6, 7]],
      },
    },
  });
  assert.equal(badNorm.getSpawns(), 0);
  assert.match(badNorm.getLastOutcome()?.error ?? "", /RMSNORM_RELL2_EXCEEDED/u);

  // FM #76 SFT LoRA not merged before ld_alpha DPO rejected.
  const badPipeline = makeContext(root);
  await runNativeLoraMergeJob(badPipeline.context, makeJob("m-pipe"), {
    modelPath: base.path,
    adapterDirectory: join(root, "adapter"),
    outputDirectory: join(root, "merged-pipe"),
    base,
    adapterId: "a1",
    factoryGates: {
      postTrainingPipeline: {
        stages: [{ kind: "sft-lora" }, { kind: "ld-alpha-dpo", ldAlpha: 0.1 }],
        baselineAcceptancePct: 75,
        postTrainAcceptancePct: 74,
        tokPerCycle: 5.1,
      },
    },
  });
  assert.equal(badPipeline.getSpawns(), 0);
  assert.match(badPipeline.getLastOutcome()?.error ?? "", /SFT_MUST_MERGE_BEFORE_LD_DPO/u);

  // Clean FM #66 + FM #76 + FM #75 admits native LoRA merge and runs orvlet-engine.
  const okMerge = makeContext(root);
  await runNativeLoraMergeJob(okMerge.context, makeJob("m-ok"), {
    modelPath: base.path,
    adapterDirectory: join(root, "adapter"),
    outputDirectory: join(root, "merged-ok"),
    base,
    adapterId: "a1",
    factoryGates: {
      crossConverterMerge: {
        baseRmsNorm: [1.01, 0.99, 1.0],
        donorRmsNorm: [0.01, -0.01, 0.0],
        donorConvention: "hf_zero_centered",
        normalizeDonorZeroCentered: true,
        preQuantTop8Experts: [[0, 1, 2, 3, 4, 5, 6, 7]],
        postQuantTop8Experts: [[0, 1, 2, 3, 4, 5, 6, 7]],
      },
      postTrainingPipeline: {
        stages: [{ kind: "sft-lora" }, { kind: "merge-sft-lora" }, { kind: "ld-alpha-dpo", ldAlpha: 0.1 }],
        baselineAcceptancePct: 75,
        postTrainAcceptancePct: 74,
        tokPerCycle: 5.1,
      },
      spdxProvenance: [{ artifactName: "adapter-1", spdxId: "Apache-2.0", verbatimLicenseText: APACHE_TEXT }],
    },
  });
  assert.equal(okMerge.getSpawns(), 1);
  assert.equal(okMerge.getLastOutcome()?.error, undefined);
  assert.equal(okMerge.getLastOutcome()?.outputPath, join(root, "merged-ok"));

  // FM #77 standalone packager gate blocks /Volumes/ path leak and passes clean Apache-2.0 bundle.
  const leakVerdict = admitPackagerReleaseGate({
    files: [{ path: "manifest.json", content: '{"path":"/Volumes/Scratch/weights.safetensors"}' }],
    negativeControlSlaRejected: true,
  });
  assert.equal(leakVerdict.ok, false);
  const cleanVerdict = admitPackagerReleaseGate({
    files: [{ path: "manifest.json", content: '{"model":"orvlet-local"}' }],
    negativeControlSlaRejected: true,
    spdxProvenance: [{ artifactName: "bundle", spdxId: "Apache-2.0", verbatimLicenseText: APACHE_TEXT }],
  });
  assert.equal(cleanVerdict.ok, true);
});
