// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --test packages/desktop/src/main/training/gemma4TrainingRecipeGate.row3414-3415.test.ts
// Rows #3414 & #3415: verifies `gemma4-studio-recipes.ts` wired into `TrainingRunner`,
// `visionLanguagePreflight`, and `audioAdapterTrainingV153Row1558` (frozen-router 3D expert LoRA,
// PLE freeze, vision/audio gates, reserved-slot tokens with tokenizer.json, base-only CPT,
// custom ChatML {% generation %} + multi-token stop hook, and ld_alpha=0.1 DPO).
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { presetHyperparameters, trainingHyperparametersSchema, type TrainingJob } from "@orvlet/shared/train-and-export";
import { TrainingJobStore } from "./trainingJobStore.js";
import { TrainingRunner } from "./trainingRunner.js";
import { preflightVisionLanguage } from "./visionLanguagePreflight.js";
import { runAudioAdapterTraining } from "./audioAdapterTrainingV153Row1558.js";

function createTestRunner(root: string) {
  const store = new TrainingJobStore(join(root, "jobs.json"), () => 1_700_000_000_000);
  let spawned = 0;
  const runner = new TrainingRunner({
    store,
    env: {},
    workerScript: join(root, "worker.py"),
    now: () => 1_700_000_000_000,
    logger: { info: () => undefined, warn: () => undefined },
    jobDirectory: (id) => join(root, "jobs", id),
    adapterDirectory: (id) => join(root, "adapters", id),
    python: async () => "/usr/bin/python3",
    onTrainingCompleted: async () => undefined,
    startProcess: (opts) => {
      spawned += 1;
      opts.onLine?.(JSON.stringify({ event: "started", pid: 1234 }));
      opts.onLine?.(JSON.stringify({ event: "completed", iteration: 1, outputDirectory: opts.cwd }));
      return {
        pid: 1234,
        send: () => undefined,
        stop: async () => ({ code: 0, signal: null }),
        exited: Promise.resolve({ code: 0, signal: null }),
      };
    },
  });
  return { store, runner, getSpawned: () => spawned };
}

function baseJob(id: string, baseModel: string, overrides: Record<string, unknown>): TrainingJob {
  const hp = trainingHyperparametersSchema.parse({ ...presetHyperparameters("quick"), ...overrides });
  return {
    id,
    kind: "train",
    name: id,
    state: "queued",
    createdAt: 1,
    updatedAt: 1,
    attempt: 0,
    baseModel,
    adapterId: id,
    hyperparameters: hp,
    iterations: hp.iterations,
  };
}

test("Row 3414: TrainingRunner emits frozen-router 3D expert LoRA & PLE contract in job.json and refuses unfrozen router/PLE", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-gemma4-runner-3414-"));
  const { store, runner, getSpawned } = createTestRunner(root);
  t.after(async () => {
    await store.flush();
    await rm(root, { recursive: true, force: true });
  });
  const modelDir = join(root, "gemma4-26b-a4b");
  await mkdir(modelDir, { recursive: true });
  await mkdir(join(root, "jobs", "moe-ok"), { recursive: true });
  await mkdir(join(root, "jobs", "moe-bad-router"), { recursive: true });
  await mkdir(join(root, "jobs", "e4b-bad-ple"), { recursive: true });

  // Valid Gemma 4 26B-A4B MoE 3D expert LoRA (implicit detection + explicit targets)
  store.put(
    baseJob("moe-ok", "google/gemma-4-26b-a4b", {
      gemma4Recipe: {
        variant: "26b-a4b",
        recipe: "moe-frozen-router-3d-lora",
        freezeRouter: true,
        trainableTargets: ["experts.gate_up_proj", "experts.down_proj", "shared_expert"],
      },
    }),
  );
  await runner.runTraining("moe-ok", { modelPath: modelDir });
  assert.equal(getSpawned(), 1);
  const jobJson = JSON.parse(await readFile(join(root, "jobs", "moe-ok", "job.json"), "utf8"));
  assert.equal(jobJson.gemma4Recipe.groupedGemm3d, true);
  assert.equal(jobJson.gemma4Recipe.routerFrozen, true);
  assert.equal(jobJson.gemma4Recipe.trainableRouterParams, 0);
  assert.deepEqual(jobJson.gemma4Recipe.trainableTargets, ["experts.gate_up_proj", "experts.down_proj", "shared_expert"]);

  // Adversarial: unfrozen router must fail closed without spawning Python
  store.put(
    baseJob("moe-bad-router", "google/gemma-4-26b-a4b", {
      gemma4Recipe: {
        variant: "26b-a4b",
        recipe: "moe-frozen-router-3d-lora",
        freezeRouter: false,
        trainableTargets: ["experts.gate_up_proj", "experts.down_proj", "shared_expert"],
      },
    }),
  );
  await runner.runTraining("moe-bad-router", { modelPath: modelDir });
  assert.equal(getSpawned(), 1, "worker must NOT spawn when router is unfrozen");
  assert.equal(store.get("moe-bad-router")?.state, "failed");
  assert.match(store.get("moe-bad-router")?.detail ?? "", /ROUTER_TRAINABLE_FORBIDDEN/u);

  // Adversarial: E4B unfrozen Per-Layer Embeddings must fail closed without spawning Python
  store.put(
    baseJob("e4b-bad-ple", "google/gemma-4-e4b", {
      gemma4Recipe: {
        variant: "e4b",
        recipe: "dense-lora",
        freezeRouter: true,
        freezePerLayerEmbeddings: false,
        trainableTargets: ["q_proj", "v_proj"],
      },
    }),
  );
  await runner.runTraining("e4b-bad-ple", { modelPath: modelDir });
  assert.equal(getSpawned(), 1, "worker must NOT spawn when E4B PLE is unfrozen");
  assert.equal(store.get("e4b-bad-ple")?.state, "failed");
  assert.match(store.get("e4b-bad-ple")?.detail ?? "", /PLE_FREEZE_REQUIRED/u);
});

test("Row 3415: TrainingRunner wires reserved-slot (tokenizer.json), base-only CPT, custom ChatML, and ld_alpha=0.1 DPO", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-gemma4-runner-3415-"));
  const { store, runner, getSpawned } = createTestRunner(root);
  t.after(async () => {
    await store.flush();
    await rm(root, { recursive: true, force: true });
  });
  const modelDir = join(root, "gemma4-e4b-base");
  await mkdir(modelDir, { recursive: true });
  await writeFile(
    join(modelDir, "tokenizer.json"),
    JSON.stringify({
      model: { vocab: { "<unused0>": 6, "<unused1>": 7, "<unused40>": 53 } },
    }),
  );

  for (const id of ["slots-ok", "slots-resize-fail", "cpt-ok", "cpt-it-fail", "chatml-ok", "chatml-stop-fail", "dpo-ld-ok"]) {
    await mkdir(join(root, "jobs", id), { recursive: true });
  }

  // 1. Reserved-slot adaptation using real tokenizer.json <unused*> IDs (fixed 262,144 vocab)
  store.put(
    baseJob("slots-ok", "google/gemma-4-e4b", {
      gemma4Recipe: {
        variant: "e4b",
        recipe: "reserved-slot-tokens",
        reservedSlots: {
          vocabSize: 262_144,
          resizeTokenEmbeddings: false,
          embeddingDim: 8,
          tokens: [
            { token: "<|ticket_id|>", slotIndex: 0 },
            { token: "<|priority|>", slotIndex: 40 },
          ],
        },
      },
    }),
  );
  await runner.runTraining("slots-ok", { modelPath: modelDir });
  assert.equal(getSpawned(), 1);
  const slotJob = JSON.parse(await readFile(join(root, "jobs", "slots-ok", "job.json"), "utf8"));
  assert.equal(slotJob.gemma4Recipe.reservedSlots.embeddingsResized, false);
  assert.deepEqual(slotJob.gemma4Recipe.reservedSlots.trainableTokenIndices, [6, 53]);

  // Refuses resizeTokenEmbeddings: true
  store.put(
    baseJob("slots-resize-fail", "google/gemma-4-e4b", {
      gemma4Recipe: {
        variant: "e4b",
        recipe: "reserved-slot-tokens",
        reservedSlots: {
          vocabSize: 262_144,
          resizeTokenEmbeddings: true,
          embeddingDim: 8,
          tokens: [{ token: "<|ticket_id|>", slotIndex: 0 }],
        },
      },
    }),
  );
  await runner.runTraining("slots-resize-fail", { modelPath: modelDir });
  assert.equal(getSpawned(), 1);
  assert.match(store.get("slots-resize-fail")?.detail ?? "", /VOCAB_RESIZE_FORBIDDEN/u);

  // 2. Base-only CPT with 5x lower embedding LR & 5%-10% replay mix
  store.put(
    baseJob("cpt-ok", "google/gemma-4-e4b", {
      learningRate: 1e-4,
      gemma4Recipe: {
        variant: "e4b",
        recipe: "base-cpt-packed",
        cpt: { replayRatio: 0.08, eosTokenId: 1, padTokenId: 0 },
      },
    }),
  );
  await runner.runTraining("cpt-ok", { modelPath: modelDir });
  assert.equal(getSpawned(), 2);
  const cptJob = JSON.parse(await readFile(join(root, "jobs", "cpt-ok", "job.json"), "utf8"));
  assert.equal(cptJob.gemma4Recipe.cpt.padTokenCount, 0);
  assert.ok(Math.abs(cptJob.gemma4Recipe.cpt.embeddingLr - 2e-5) < 1e-12);

  // Refuses CPT on -it instruct checkpoint
  store.put(
    baseJob("cpt-it-fail", "google/gemma-4-e4b-it", {
      gemma4Recipe: {
        variant: "e4b",
        recipe: "base-cpt-packed",
        cpt: { replayRatio: 0.08, eosTokenId: 1, padTokenId: 0 },
      },
    }),
  );
  await runner.runTraining("cpt-it-fail", { modelPath: modelDir });
  assert.equal(getSpawned(), 2);
  assert.match(store.get("cpt-it-fail")?.detail ?? "", /CPT_INSTRUCT_CHECKPOINT_FORBIDDEN/u);

  // 3. Custom ChatML {% generation %} + multi-token stop hook
  store.put(
    baseJob("chatml-ok", "google/gemma-4-e4b-it", {
      gemma4Recipe: {
        variant: "e4b",
        recipe: "custom-chatml-sft",
        customChatMl: {
          renderedTemplateWithTags: "<|im_start|>user\nhi<|im_end|>\n<|im_start|>assistant\n{% generation %}hello{% endgeneration %}<|im_end|>",
          stopStrings: [{ text: "<|im_end|>", tokenIds: [151_645, 198] }],
          multiTokenStopHookRegistered: true,
        },
      },
    }),
  );
  await runner.runTraining("chatml-ok", { modelPath: modelDir });
  assert.equal(getSpawned(), 3);
  const chatJob = JSON.parse(await readFile(join(root, "jobs", "chatml-ok", "job.json"), "utf8"));
  assert.equal(chatJob.gemma4Recipe.customChatMl.generationSpanCount, 1);

  store.put(
    baseJob("chatml-stop-fail", "google/gemma-4-e4b-it", {
      gemma4Recipe: {
        variant: "e4b",
        recipe: "custom-chatml-sft",
        customChatMl: {
          renderedTemplateWithTags: "{% generation %}hello{% endgeneration %}",
          stopStrings: [{ text: "<|im_end|>", tokenIds: [151_645, 198] }],
          multiTokenStopHookRegistered: false,
        },
      },
    }),
  );
  await runner.runTraining("chatml-stop-fail", { modelPath: modelDir });
  assert.equal(getSpawned(), 3);
  assert.match(store.get("chatml-stop-fail")?.detail ?? "", /MULTI_TOKEN_STOP_REGISTRATION_REQUIRED/u);

  // 4. Length-desensitized DPO with ld_alpha = 0.1
  store.put(
    baseJob("dpo-ld-ok", "google/gemma-4-e4b-it", {
      method: "dpo",
      dpoBeta: 0.1,
      dpoLdAlpha: 0.1,
      gemma4Recipe: {
        variant: "e4b",
        recipe: "ld-dpo",
        ldAlpha: 0.1,
      },
    }),
  );
  await runner.runTraining("dpo-ld-ok", { modelPath: modelDir });
  assert.equal(getSpawned(), 4);
  const dpoJob = JSON.parse(await readFile(join(root, "jobs", "dpo-ld-ok", "job.json"), "utf8"));
  assert.equal(dpoJob.dpoLdAlpha, 0.1);
  assert.equal(dpoJob.gemma4Recipe.dpo.ldAlpha, 0.1);
});

test("Row 3414: Vision and Audio preflight gates reject invalid soft-token budget, unfrozen vision tower, and non-bf16 audio", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-gemma4-mm-3414-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const vlmDir = join(root, "gemma-4-e4b-vlm");
  const dataDir = join(root, "data");
  await mkdir(vlmDir, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  await writeFile(join(vlmDir, "config.json"), JSON.stringify({ model_type: "gemma4", vision_config: {}, image_token_id: 255999 }));
  await writeFile(join(vlmDir, "tokenizer_config.json"), JSON.stringify({ chat_template: "ok" }));

  const badVision = await preflightVisionLanguage(vlmDir, dataDir, {}, {
    maxSoftTokens: 999,
    imageSoftTokenCount: 70,
    freezeVisionTower: true,
  });
  assert.equal(badVision.admitted, false);
  assert.ok(badVision.rejections.some((r) => r.message.includes("INVALID_VISION_SOFT_TOKEN_BUDGET")));

  const unfrozenVision = await preflightVisionLanguage(vlmDir, dataDir, {}, {
    maxSoftTokens: 280,
    imageSoftTokenCount: 70,
    freezeVisionTower: false,
  });
  assert.equal(unfrozenVision.admitted, false);
  assert.ok(unfrozenVision.rejections.some((r) => r.message.includes("VISION_TOWER_MUST_BE_FROZEN")));

  const badAudio = await runAudioAdapterTraining({
    manifestPath: join(root, "missing-manifest.json"),
    routeId: "qwen2-audio-lora-local" as never,
    modelDirectory: vlmDir,
    python: "/usr/bin/python3",
    workerPath: join(root, "worker.py"),
    outputDir: join(root, "out"),
    gemma4Audio: {
      variant: "e4b",
      precision: "float16",
      sourceSampleRateHz: 16_000,
      sourceChannels: 1,
      clipDurationSec: 10,
      assistantStartIndex: 1,
      padTokenId: 0,
      sequence: [{ id: 256_000, text: "<|audio|>" }, { id: 42, text: "hi" }],
    },
  });
  assert.equal(badAudio.status, "rejected");
  if (badAudio.status === "rejected") {
    assert.ok(badAudio.rejections.some((r) => r.message.includes("AUDIO_PRECISION_MUST_BE_BF16")));
  }
});
