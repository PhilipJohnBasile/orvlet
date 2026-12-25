// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Run with: pnpm exec tsx --test packages/shared/test/council-seat3-training-residency.test.ts
// Pure-CPU positive & adversarial negative tests for Council Seat 3:
// - Rows #3414, #3415, #3416: packages/shared/src/train-and-export/gemma4-studio-recipes.ts
// - Rows #3419, #3426: packages/shared/src/train-and-export/model-factory-gates.ts
// - Row #3420: packages/shared/src/local-residency-laws.ts

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  GEMMA4_AUDIO_MASKED_TOKEN_IDS,
  GEMMA4_FIXED_VOCAB_SIZE,
  GEMMA4_VISION_SOFT_TOKEN_BUDGETS,
  IGNORE_INDEX,
  collateGemma4ToolThoughtSft,
  computeLengthDesensitizedDpoLoss,
  extractChatMlGenerationMask,
  planGemma4ContinuedPretraining,
  planGemma4LitertLmExport,
  planGemma4MoeExpertLora,
  planGemma4ReservedSlotAdaptation,
  resolveUnusedSlotTokenIds,
  routeGemma4TrainerSkill,
  selectAppleSiliconDistillationDtype,
  validateAndCollateGemma4AudioLora,
  validateAndCollateGemma4VisionLora,
  validateGemma4DatasetTurns,
} from "../src/train-and-export/gemma4-studio-recipes.js";
import {
  auditRawFimProvenance,
  clipSingleLinePreservingNewline,
  deduplicateFm52FimBenchmark,
  evaluateFm54CompressionGate,
  evaluateFm66CrossConverterMerge,
  extractFm52AntiEchoTargets,
  filterFm72HybridMoeQloraTargets,
  runFm77StandalonePackagerSelfTest,
  validateFm76PostTrainingPipeline,
  validateFt07MassiveActivationOptimizer,
  verifyFm75SpdxProvenanceFence,
} from "../src/train-and-export/model-factory-gates.js";
import {
  FM70_METAL_WIRED_CEILING_GB,
  FM70_SERIALIZED_COUNCIL_WEIGHTS_CAP_GB,
  FM70_SINGLE_AGENT_WEIGHTS_CAP_GB,
  FM70_TOTAL_WIRED_CAP_GB,
  applyRank1StopVectorTrim,
  computeDynamicMoeResidencyBudget,
  detectFlatFloorScaffoldBug,
  evaluateBeladyPrefetchGate,
  evaluateStreamedMoeSpecDecPolicy,
  extractRotatingKvCache,
  guardQuantizedKvPrefillPeak,
  mergeRotatingKvCaches,
  stepRotatingKvSlot,
  validateAuthoritativeRouterAtlas,
  validateExpertCacheLatencyTelemetry,
  validatePairedBridgeJudgeShift,
  validateRotatingKvRoundTrip,
  type RotatingKvSlotState,
} from "../src/local-residency-laws.js";

const APACHE_2_TEXT = `
Apache License
Version 2.0, January 2004
http://www.apache.org/licenses/
TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION
`;

const MIT_TEXT = `
MIT License
Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies.
`;

const BSD_3_TEXT = `
BSD 3-Clause License
Redistribution and use in source and binary forms, with or without modification,
are permitted provided that the following conditions are met:
1. Redistributions of source code must retain the above copyright notice.
`;

describe("Row #3414: Gemma 4 MoE Frozen-Router 3D Expert LoRA & Multimodal Vision/Audio LoRA", () => {
  test("plans 26B-A4B 3D routed expert + shared expert LoRA with 0 trainable router parameters", () => {
    const res = planGemma4MoeExpertLora({
      variant: "26b-a4b",
      trainableTargets: [
        "model.layers.0.moe.experts.gate_up_proj",
        "model.layers.0.moe.experts.down_proj",
        "model.layers.0.moe.shared_expert.gate_proj",
        "model.layers.0.moe.shared_expert.up_proj",
        "model.layers.0.moe.shared_expert.down_proj",
        "model.layers.0.self_attn.q_proj",
        "model.layers.0.self_attn.v_proj",
      ],
      candidateParameters: [
        { name: "model.layers.0.moe.router.weight", trainable: false },
        { name: "model.layers.0.moe.experts.gate_up_proj", trainable: true },
      ],
    });
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.groupedGemm3d, true);
    assert.equal(res.numRoutedExperts, 128);
    assert.equal(res.routerFrozen, true);
    assert.equal(res.trainableRouterParams, 0);
    assert.equal(res.pleFrozen, false);
    assert.deepEqual(res.frozenContract, ["router"]);
  });

  test("fails closed whenever any router parameter or router flag is trainable", () => {
    for (const badRouter of [
      "model.layers.0.moe.router.weight",
      "model.layers.2.mlp.gate",
      "model.layers.4.block_sparse_moe.gate.weight",
      "model.layers.1.shared_expert_gate",
      "router_logits",
    ]) {
      const res = planGemma4MoeExpertLora({
        variant: "26b-a4b",
        trainableTargets: [
          "model.layers.0.moe.experts.gate_up_proj",
          "model.layers.0.moe.experts.down_proj",
          "model.layers.0.moe.shared_expert.down_proj",
          badRouter,
        ],
      });
      assert.equal(res.ok, false, `Expected router '${badRouter}' to fail closed`);
      if (!res.ok) assert.equal(res.code, "ROUTER_TRAINABLE_FORBIDDEN");
    }

    const unfreezeFlag = planGemma4MoeExpertLora({
      variant: "26b-a4b",
      freezeRouter: false,
      trainableTargets: ["experts.gate_up_proj", "experts.down_proj", "shared_expert.down_proj"],
    });
    assert.equal(unfreezeFlag.ok, false);
    if (!unfreezeFlag.ok) assert.equal(unfreezeFlag.code, "ROUTER_TRAINABLE_FORBIDDEN");

    const manifestLeak = planGemma4MoeExpertLora({
      variant: "26b-a4b",
      trainableTargets: ["experts.gate_up_proj", "experts.down_proj", "shared_expert.down_proj"],
      candidateParameters: [{ name: "layers.7.mlp.gate", trainable: true }],
    });
    assert.equal(manifestLeak.ok, false);
    if (!manifestLeak.ok) assert.equal(manifestLeak.code, "ROUTER_TRAINABLE_FORBIDDEN");
  });

  test("enforces E2B and E4B Per-Layer Embedding (PLE) freeze during LoRA", () => {
    const validE4b = planGemma4MoeExpertLora({
      variant: "e4b",
      trainableTargets: ["self_attn.q_proj", "self_attn.v_proj"],
    });
    assert.equal(validE4b.ok, true);
    if (validE4b.ok) {
      assert.equal(validE4b.pleFrozen, true);
      assert.deepEqual(validE4b.frozenContract, ["router", "per_layer_embeddings"]);
    }

    const unfreezePle = planGemma4MoeExpertLora({
      variant: "e2b",
      freezePerLayerEmbeddings: false,
      trainableTargets: ["self_attn.q_proj"],
    });
    assert.equal(unfreezePle.ok, false);
    if (!unfreezePle.ok) assert.equal(unfreezePle.code, "PLE_FREEZE_REQUIRED");

    const pleTarget = planGemma4MoeExpertLora({
      variant: "e4b",
      trainableTargets: ["self_attn.q_proj", "model.per_layer_model_projection.weight"],
    });
    assert.equal(pleTarget.ok, false);
    if (!pleTarget.ok) assert.equal(pleTarget.code, "PLE_FREEZE_REQUIRED");
  });

  test("validates Vision LoRA soft-token budgets (70..1120) and masks prompt, <pad>, and <|image|>/<image|> to -100", () => {
    for (const budget of GEMMA4_VISION_SOFT_TOKEN_BUDGETS) {
      const okRes = validateAndCollateGemma4VisionLora({
        maxSoftTokens: budget,
        imageSoftTokenCount: Math.min(70, budget),
        assistantStartIndex: 4,
        padTokenId: 0,
        imageTokenIds: [255999],
        sequence: [
          { id: 10, text: "<|turn>" },
          { id: 255999, text: "<|image|>" },
          { id: 255999, text: "<image_soft_token>" },
          { id: 256001, text: "<image|>" },
          { id: 501, text: "Chart" },
          { id: 502, text: "shows" },
          { id: 255999, text: "<|image|>" }, // adversarial image token inside completion span
          { id: 0, text: "<pad>" },
        ],
      });
      assert.equal(okRes.ok, true);
      if (okRes.ok) {
        assert.deepEqual(okRes.labels, [-100, -100, -100, -100, 501, 502, -100, -100]);
        assert.equal(okRes.supervisedTokenCount, 2);
      }
    }

    const badBudget = validateAndCollateGemma4VisionLora({
      maxSoftTokens: 256,
      imageSoftTokenCount: 70,
      assistantStartIndex: 1,
      padTokenId: 0,
      sequence: [{ id: 1 }, { id: 2 }],
    });
    assert.equal(badBudget.ok, false);
    if (!badBudget.ok) assert.equal(badBudget.code, "INVALID_VISION_SOFT_TOKEN_BUDGET");

    const unfrozenTower = validateAndCollateGemma4VisionLora({
      maxSoftTokens: 280,
      imageSoftTokenCount: 140,
      trainableParameters: ["model.vision_tower.layers.0.attn"],
      assistantStartIndex: 1,
      padTokenId: 0,
      sequence: [{ id: 1 }, { id: 2 }],
    });
    assert.equal(unfrozenTower.ok, false);
    if (!unfrozenTower.ok) assert.equal(unfrozenTower.code, "VISION_TOWER_MUST_BE_FROZEN");
  });

  test("validates Audio LoRA mandatory bf16, 16 kHz mono resample, <=30s silence chunking, stem routing & {256000,258881,258883} masking", () => {
    const e4bAudio = validateAndCollateGemma4AudioLora({
      variant: "e4b",
      precision: "bfloat16",
      sourceSampleRateHz: 48_000,
      sourceChannels: 2,
      autoResample16kMono: true,
      clipDurationSec: 74,
      silenceBoundariesSec: [12.0, 28.5, 55.2],
      assistantStartIndex: 4,
      padTokenId: 0,
      sequence: [
        { id: 256_000, text: "<|audio|>" },
        { id: 258_881 },
        { id: 258_883, text: "<audio|>" },
        { id: 99, text: "Transcribe:" },
        { id: 701, text: "hello" },
        { id: 258_881 }, // adversarial audio soft token inside assistant turn
        { id: 702, text: "world" },
        { id: 0, text: "<pad>" },
      ],
    });
    assert.equal(e4bAudio.ok, true);
    if (e4bAudio.ok) {
      assert.equal(e4bAudio.audioStem, "encoder-based");
      assert.deepEqual(e4bAudio.resampleSpec, { resampled: true, sampleRateHz: 16_000, channels: 1 });
      assert.equal(e4bAudio.chunks.length, 3);
      assert.ok(e4bAudio.chunks.every((c) => c.durationSec <= 30 && c.softTokens === Math.ceil(c.durationSec * 25)));
      assert.deepEqual(e4bAudio.labels, [IGNORE_INDEX, IGNORE_INDEX, IGNORE_INDEX, IGNORE_INDEX, 701, IGNORE_INDEX, 702, IGNORE_INDEX]);
      assert.equal(GEMMA4_AUDIO_MASKED_TOKEN_IDS.length, 3);
    }

    const unified12b = validateAndCollateGemma4AudioLora({
      variant: "12b",
      requestedAudioStem: "encoder-free",
      precision: "bfloat16",
      sourceSampleRateHz: 16_000,
      sourceChannels: 1,
      clipDurationSec: 18,
      assistantStartIndex: 1,
      padTokenId: 0,
      sequence: [{ id: 256_000 }, { id: 888 }],
    });
    assert.equal(unified12b.ok, true);
    if (unified12b.ok) assert.equal(unified12b.audioStem, "encoder-free");

    for (const badPrec of ["fp16", "float16", "4bit", "int4", "nf4"]) {
      const r = validateAndCollateGemma4AudioLora({
        variant: "e2b",
        precision: badPrec,
        sourceSampleRateHz: 16_000,
        sourceChannels: 1,
        clipDurationSec: 10,
        assistantStartIndex: 1,
        padTokenId: 0,
        sequence: [{ id: 256_000 }, { id: 42 }],
      });
      assert.equal(r.ok, false);
      if (!r.ok) assert.equal(r.code, "AUDIO_PRECISION_MUST_BE_BF16");
    }

    const noResample = validateAndCollateGemma4AudioLora({
      variant: "e2b",
      precision: "bfloat16",
      sourceSampleRateHz: 44_100,
      sourceChannels: 1,
      autoResample16kMono: false,
      clipDurationSec: 10,
      assistantStartIndex: 1,
      padTokenId: 0,
      sequence: [{ id: 256_000 }, { id: 42 }],
    });
    assert.equal(noResample.ok, false);
    if (!noResample.ok) assert.equal(noResample.code, "AUDIO_RESAMPLE_16K_MONO_REQUIRED");

    const unsplit45s = validateAndCollateGemma4AudioLora({
      variant: "e2b",
      precision: "bfloat16",
      sourceSampleRateHz: 16_000,
      sourceChannels: 1,
      clipDurationSec: 45,
      silenceBoundariesSec: [5],
      assistantStartIndex: 1,
      padTokenId: 0,
      sequence: [{ id: 256_000 }, { id: 42 }],
    });
    assert.equal(unsplit45s.ok, false);
    if (!unsplit45s.ok) assert.equal(unsplit45s.code, "AUDIO_CHUNK_EXCEEDS_30S");

    const wrongStem = validateAndCollateGemma4AudioLora({
      variant: "12b",
      requestedAudioStem: "encoder-based",
      precision: "bfloat16",
      sourceSampleRateHz: 16_000,
      sourceChannels: 1,
      clipDurationSec: 10,
      assistantStartIndex: 1,
      padTokenId: 0,
      sequence: [{ id: 256_000 }, { id: 42 }],
    });
    assert.equal(wrongStem.ok, false);
    if (!wrongStem.ok) assert.equal(wrongStem.code, "AUDIO_STEM_MISMATCH");
  });
});

describe("Row #3415: Reserved-Slot Adaptation, Base-Only CPT, Custom ChatML, Tool-Thought SFT & ld_alpha DPO", () => {
  test("allocates <unused0>..<unused6226> inside fixed 262,144 vocab with subword-mean init and <100K row isolation", () => {
    const res = planGemma4ReservedSlotAdaptation({
      embeddingDim: 1_536,
      tokens: [
        { token: "<|ast_node|>", slotIndex: 0, subwordEmbeddings: [Array.from({ length: 1_536 }, () => 0.2), Array.from({ length: 1_536 }, () => 0.6)] },
        { token: "<|ir_edge|>", slotIndex: 6_226, subwordEmbeddings: [Array.from({ length: 1_536 }, () => -0.5), Array.from({ length: 1_536 }, () => 0.5)] },
      ],
    });
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.vocabSize, GEMMA4_FIXED_VOCAB_SIZE);
      assert.equal(res.embeddingsResized, false);
      assert.equal(res.trainableParamCount, 3_072);
      assert.equal(res.fullEmbeddingParamCount, 402_653_184);
      assert.ok(res.trainableParamCount < 100_000);
      assert.ok(Math.abs(res.allocations[0]!.initializedEmbedding[0]! - 0.4) < 1e-9);
      assert.ok(Math.abs(res.allocations[1]!.initializedEmbedding[0]!) < 1e-9);
    }

    const resized = planGemma4ReservedSlotAdaptation({
      resizeTokenEmbeddings: true,
      embeddingDim: 1_536,
      tokens: [{ token: "<|x|>", subwordEmbeddings: [Array.from({ length: 1_536 }, () => 0.1)] }],
    });
    assert.equal(resized.ok, false);
    if (!resized.ok) assert.equal(resized.code, "VOCAB_RESIZE_FORBIDDEN");

    const outOfRangeSlot = planGemma4ReservedSlotAdaptation({
      embeddingDim: 1_536,
      tokens: [{ token: "<|x|>", slotIndex: 6_227, subwordEmbeddings: [Array.from({ length: 1_536 }, () => 0.1)] }],
    });
    assert.equal(outOfRangeSlot.ok, false);
    if (!outOfRangeSlot.ok) assert.equal(outOfRangeSlot.code, "INVALID_UNUSED_SLOT_RANGE");

    // Real Gemma 4 tokenizer layout: <unused*> slots are six non-contiguous runs, never a contiguous tail.
    const realLayout = planGemma4ReservedSlotAdaptation({
      embeddingDim: 4,
      tokens: [0, 39, 40, 85, 88, 89, 2_967, 2_968, 6_226].map((slotIndex) => ({ token: `<|s${slotIndex}|>`, slotIndex, subwordEmbeddings: [[1, 2, 3, 4]] })),
    });
    assert.equal(realLayout.ok, true);
    if (realLayout.ok) assert.deepEqual(realLayout.allocations.map((a) => a.tokenId), [6, 45, 53, 99, 104, 256_001, 258_879, 258_885, 262_143]);

    const fromTokenizer = planGemma4ReservedSlotAdaptation({
      embeddingDim: 4,
      unusedSlotTokenIds: resolveUnusedSlotTokenIds({ "<unused0>": 6, "<unused1>": 7, "<pad>": 0, "<unused7>x": 9 }),
      tokens: [{ token: "<|a|>", slotIndex: 1, subwordEmbeddings: [[0, 0, 0, 0]] }],
    });
    assert.equal(fromTokenizer.ok, true);
    if (fromTokenizer.ok) assert.equal(fromTokenizer.allocations[0]!.tokenId, 7);

    const missingSlot = planGemma4ReservedSlotAdaptation({
      embeddingDim: 4,
      unusedSlotTokenIds: new Map([[0, 6]]),
      tokens: [{ token: "<|a|>", slotIndex: 1, subwordEmbeddings: [[0, 0, 0, 0]] }],
    });
    assert.equal(missingSlot.ok, false);
    if (!missingSlot.ok) assert.equal(missingSlot.code, "INVALID_UNUSED_SLOT_RANGE");

    const sharedId = planGemma4ReservedSlotAdaptation({
      embeddingDim: 4,
      unusedSlotTokenIds: new Map([[0, 6], [1, 6]]),
      tokens: [0, 1].map((slotIndex) => ({ token: `<|s${slotIndex}|>`, slotIndex, subwordEmbeddings: [[0, 0, 0, 0]] })),
    });
    assert.equal(sharedId.ok, false);
    if (!sharedId.ok) assert.equal(sharedId.code, "INVALID_UNUSED_SLOT_RANGE");

    const over100k = planGemma4ReservedSlotAdaptation({
      embeddingDim: 1_536,
      tokens: Array.from({ length: 66 }, (_, idx) => ({
        token: `<|tok_${idx}|>`,
        subwordEmbeddings: [Array.from({ length: 1_536 }, () => 0.01)],
      })),
    });
    assert.equal(over100k.ok, false);
    if (!over100k.ok) assert.equal(over100k.code, "TRAINABLE_TOKEN_BUDGET_EXCEEDED");
  });

  test("enforces CPT base-only checkpoint guard, zero-<pad> EOS packing, 5x lower embedding LR, and 5%-10% replay mix", () => {
    const domainDocs = Array.from({ length: 18 }, (_, i) => [10 + i, 20 + i, 30 + i]);
    const replayDocs = [[901, 902, 903], [904, 905, 906]];
    const okCpt = planGemma4ContinuedPretraining({
      checkpointId: "google/gemma-4-12b-pt",
      seqLength: 4,
      eosTokenId: 1,
      padTokenId: 0,
      trunkLearningRate: 5e-5,
      replayRatio: 0.1,
      domainDocuments: domainDocs,
      replayDocuments: replayDocs,
    });
    assert.equal(okCpt.ok, true);
    if (okCpt.ok) {
      assert.equal(okCpt.padTokenCount, 0);
      assert.ok(okCpt.packedSequences.every((seq) => seq.length === 4 && !seq.includes(0)));
      assert.ok(Math.abs(okCpt.lrGroups.embeddingLr - 1e-5) < 1e-12);
      assert.ok(okCpt.realizedReplayRatio >= 0.05 && okCpt.realizedReplayRatio <= 0.1);
    }

    const itRefused = planGemma4ContinuedPretraining({
      checkpointId: "google/gemma-4-12b-it",
      seqLength: 4,
      eosTokenId: 1,
      padTokenId: 0,
      trunkLearningRate: 5e-5,
      replayRatio: 0.1,
      domainDocuments: domainDocs,
      replayDocuments: replayDocs,
    });
    assert.equal(itRefused.ok, false);
    if (!itRefused.ok) assert.equal(itRefused.code, "CPT_INSTRUCT_CHECKPOINT_FORBIDDEN");

    const padInjected = planGemma4ContinuedPretraining({
      checkpointId: "google/gemma-4-12b-pt",
      seqLength: 4,
      eosTokenId: 1,
      padTokenId: 0,
      trunkLearningRate: 5e-5,
      replayRatio: 0.1,
      domainDocuments: [[10, 0, 20]],
      replayDocuments: replayDocs,
    });
    assert.equal(padInjected.ok, false);
    if (!padInjected.ok) assert.equal(padInjected.code, "CPT_PAD_TOKEN_FORBIDDEN");

    const badLrGroup = planGemma4ContinuedPretraining({
      checkpointId: "google/gemma-4-12b-pt",
      seqLength: 4,
      eosTokenId: 1,
      padTokenId: 0,
      trunkLearningRate: 5e-5,
      explicitEmbeddingLearningRate: 5e-5,
      replayRatio: 0.1,
      domainDocuments: domainDocs,
      replayDocuments: replayDocs,
    });
    assert.equal(badLrGroup.ok, false);
    if (!badLrGroup.ok) assert.equal(badLrGroup.code, "CPT_EMBEDDING_LR_RATIO_INVALID");
  });

  test("extracts Jinja {% generation %} assistant masks with multi-token <|im_end|> stop registration", () => {
    const rendered = "<|im_start|>user\nhi<|im_end|>\n<|im_start|>assistant\n{% generation %}hello world<|im_end|>{% endgeneration %}\n";
    const tokenize = (s: string) => s.trim().split(/\s+/u).filter(Boolean).map((w) => w.length + 100);
    const res = extractChatMlGenerationMask({
      renderedTemplateWithTags: rendered,
      tokenizeSegment: tokenize,
      stopStrings: [{ text: "<|im_end|>", tokenIds: [106, 235371, 625, 235298, 496, 235371] }],
      multiTokenStopHookRegistered: true,
    });
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.generationSpanCount, 1);
      assert.ok(res.labels.slice(0, 2).every((v) => v === IGNORE_INDEX));
      assert.ok(res.labels.some((v) => v !== IGNORE_INDEX));
    }

    const missingStopHook = extractChatMlGenerationMask({
      renderedTemplateWithTags: rendered,
      tokenizeSegment: tokenize,
      stopStrings: [{ text: "<|im_end|>", tokenIds: [106, 235371, 625, 235298, 496, 235371] }],
      multiTokenStopHookRegistered: false,
    });
    assert.equal(missingStopHook.ok, false);
    if (!missingStopHook.ok) assert.equal(missingStopHook.code, "MULTI_TOKEN_STOP_REGISTRATION_REQUIRED");
  });

  test("masks <|tool_response|> blocks to -100, preserves <|think|> supervision, and enforces thinking-trace balance", () => {
    const sft = collateGemma4ToolThoughtSft({
      padTokenId: 0,
      examples: [
        {
          promptTokens: [{ id: 11, text: "Read" }],
          assistantTokens: [
            { id: 21, text: "<|think|>" },
            { id: 22, text: "plan" },
            { id: 23, text: "<think|>" },
            { id: 24, text: "call_read()" },
            { id: 25, text: "<|tool_response|>" },
            { id: 26, text: "file_contents" },
            { id: 27, text: "<tool_response|>" },
            { id: 28, text: "done" },
          ],
        },
        {
          promptTokens: [{ id: 12, text: "Ping" }],
          assistantTokens: [{ id: 29, text: "Pong" }],
        },
      ],
    });
    assert.equal(sft.ok, true);
    if (sft.ok) {
      assert.equal(sft.thinkingRatio, 0.5);
      assert.deepEqual(sft.collatedLabels[0], [-100, 21, 22, 23, 24, -100, -100, -100, 28]);
    }

    const monoculture = collateGemma4ToolThoughtSft({
      padTokenId: 0,
      examples: [
        { promptTokens: [{ id: 1 }], assistantTokens: [{ id: 2, text: "direct1" }] },
        { promptTokens: [{ id: 3 }], assistantTokens: [{ id: 4, text: "direct2" }] },
      ],
    });
    assert.equal(monoculture.ok, false);
    if (!monoculture.ok) assert.equal(monoculture.code, "THINKING_TRACE_IMBALANCE");
  });

  test("computes ld_alpha = 0.1 length-desensitized DPO loss down-weighting excess tokens past min(|chosen|, |rejected|)", () => {
    const ldRes = computeLengthDesensitizedDpoLoss({
      chosenPolicyLogps: [-1.0, -1.0, -0.5, -0.5, -0.5, -0.5],
      chosenRefLogps: [-1.2, -1.2, -1.5, -1.5, -1.5, -1.5],
      rejectedPolicyLogps: [-1.5, -1.5],
      rejectedRefLogps: [-1.2, -1.2],
      beta: 0.1,
      ldAlpha: 0.1,
    });
    const fullRes = computeLengthDesensitizedDpoLoss({
      chosenPolicyLogps: [-1.0, -1.0, -0.5, -0.5, -0.5, -0.5],
      chosenRefLogps: [-1.2, -1.2, -1.5, -1.5, -1.5, -1.5],
      rejectedPolicyLogps: [-1.5, -1.5],
      rejectedRefLogps: [-1.2, -1.2],
      beta: 0.1,
      ldAlpha: 1.0,
    });
    assert.equal(ldRes.ok, true);
    assert.equal(fullRes.ok, true);
    if (ldRes.ok && fullRes.ok) {
      // Prefix (len=2) chosen delta = 0.4; excess (4 tokens) delta = 4.0 * 0.1 = 0.4 => total 0.8 => rewardChosen = 0.08
      assert.equal(ldRes.minLength, 2);
      assert.equal(ldRes.chosenExcessTokens, 4);
      assert.ok(Math.abs(ldRes.rewardChosen - 0.08) < 1e-9);
      assert.ok(ldRes.margin < fullRes.margin, "ld_alpha=0.1 must dampen excess-length reward inflation vs ld_alpha=1.0");
    }
  });
});

describe("Row #3416: Trainer Agent Skill Router, Dataset Turn Validator, Apple Silicon bf16 Guard & .litertlm Export", () => {
  test("routes checkpoint + Apple Silicon RAM to exact recipe and refuses under-provisioned RAM", () => {
    const moeRoute = routeGemma4TrainerSkill({
      variant: "26b-a4b",
      modalities: ["text", "vision"],
      appleSiliconRamGb: 64,
      objective: "sft",
      datasetModality: "text",
    });
    assert.equal(moeRoute.ok, true);
    if (moeRoute.ok) assert.equal(moeRoute.recipe, "moe-frozen-router-3d-lora");

    const lowRam = routeGemma4TrainerSkill({
      variant: "26b-a4b",
      modalities: ["text"],
      appleSiliconRamGb: 16,
      objective: "sft",
    });
    assert.equal(lowRam.ok, false);
    if (!lowRam.ok) assert.equal(lowRam.code, "INSUFFICIENT_APPLE_SILICON_RAM");
  });

  test("validates json/jsonl/csv/parquet chat-turn roles and <|turn>/<turn|> formatting", () => {
    for (const fmt of ["json", "jsonl", "csv", "parquet"]) {
      const ok = validateGemma4DatasetTurns({
        format: fmt,
        conversations: [[{ role: "system", content: "You help." }, { role: "user", content: "Hi" }, { role: "model", content: "Hello!" }]],
        formattedTurnStrings: ["<|turn>user\nHi<turn|>\n<|turn>model\nHello!<turn|>"],
      });
      assert.equal(ok.ok, true);
    }

    const brokenMarkers = validateGemma4DatasetTurns({
      format: "jsonl",
      conversations: [[{ role: "user", content: "Hi" }, { role: "assistant", content: "Hello" }]],
      formattedTurnStrings: ["<|turn>user\nHi\n<|turn>model\nHello<turn|>"],
    });
    assert.equal(brokenMarkers.ok, false);
    if (!brokenMarkers.ok) assert.equal(brokenMarkers.code, "MALFORMED_GEMMA4_TURN_MARKERS");
  });

  test("enforces Apple Silicon MLX/MPS bfloat16 and blocks CUDA is_bf16_supported() fp16 fallback bug", () => {
    const mlxOk = selectAppleSiliconDistillationDtype({ platform: "darwin", arch: "arm64", backend: "mlx" });
    assert.deepEqual(mlxOk, { ok: true, dtype: "bfloat16", backend: "mlx" });

    const cudaCheckBug = selectAppleSiliconDistillationDtype({
      platform: "darwin",
      arch: "arm64",
      backend: "mps",
      usesCudaIsBf16SupportedCheck: true,
    });
    assert.equal(cudaCheckBug.ok, false);
    if (!cudaCheckBug.ok) assert.equal(cudaCheckBug.code, "CUDA_BF16_FALLBACK_FORBIDDEN");
  });

  test("plans .litertlm export with mandatory --externalize_embedder on E2B/E4B PLE models", () => {
    const e4bExport = planGemma4LitertLmExport({ modelName: "gemma4-e4b-tuned", variant: "e4b", quantization: "int4" });
    assert.equal(e4bExport.ok, true);
    if (e4bExport.ok) {
      assert.equal(e4bExport.externalizeEmbedder, true);
      assert.ok(e4bExport.cliArgs.includes("--externalize_embedder"));
    }

    const missingExt = planGemma4LitertLmExport({
      modelName: "gemma4-e2b-tuned",
      variant: "e2b",
      quantization: "int4",
      externalizeEmbedder: false,
    });
    assert.equal(missingExt.ok, false);
    if (!missingExt.ok) assert.equal(missingExt.code, "PLE_EXTERNALIZE_EMBEDDER_REQUIRED");
  });
});

describe("Rows #3419 & #3426: Post-Training, MoE Merge, SpecOPD & SPDX Provenance Gates", () => {
  test("FM #52: extracts non-whitespace {suf_sem_id, suf_lstrip_id} with 1-2 tok lookahead, t=0 EOS barrier, 0.0 leak & fail-closed dedupe", () => {
    const revVocab: Record<number, string> = { 2: "<eos>", 10: "\n", 11: "    ", 42: "return", 43: " return" };
    const encode = (txt: string): number[] => {
      if (txt.startsWith("\n    return")) return [10, 11, 42];
      if (txt.startsWith("return")) return [43];
      return [];
    };
    const logits = Array.from({ length: 64 }, () => 0);
    logits[42] = 2.0;
    logits[43] = 1.5;
    logits[2] = 1.0;

    const t0 = extractFm52AntiEchoTargets({
      suffix: "\n    return total",
      encode,
      decode: (id) => revVocab[id] ?? "",
      logits,
      eosTokenId: 2,
      stepIndex: 0,
    });
    assert.equal(t0.ok, true);
    if (t0.ok) {
      assert.deepEqual(t0.leadingWhitespaceLookaheadIds, [10, 11]);
      assert.deepEqual(t0.penalizedTokenIds, [2, 42, 43]); // excludes pure-whitespace 10 & 11, includes EOS at t=0
      assert.ok(t0.unlikelihoodLoss > 0);
    }

    const leakFail = extractFm52AntiEchoTargets({
      suffix: "\n    return total",
      encode,
      decode: (id) => revVocab[id] ?? "",
      logits,
      eosTokenId: 2,
      stepIndex: 1,
      fklLeakWeight: 0.01,
    });
    assert.equal(leakFail.ok, false);
    if (!leakFail.ok) assert.equal(leakFail.code, "ANTI_ECHO_LOSS_LEAK");

    const dupFile = deduplicateFm52FimBenchmark([
      { id: "1", prefix: "def a():\n", suffix: "\n    pass", sourceFile: "./pkg/mod.py" },
      { id: "2", prefix: "def b():\n", suffix: "\n    return 1", sourceFile: "pkg\\mod.py" },
    ]);
    assert.equal(dupFile.ok, false);
    if (!dupFile.ok) assert.equal(dupFile.code, "DUPLICATE_SOURCE_FILE");

    assert.equal(clipSingleLinePreservingNewline("total += x\n    print(total)"), "total += x\n");
  });

  test("FM #54, FT07 & FM #59b: enforces zero-step W8 PTQ-first control, parent non-regression, EOS KL, DEV budget, CARRIER_ONLY & FIM provenance", () => {
    const redundantW8 = evaluateFm54CompressionGate({
      requestedMode: "w8-qat",
      denseParentScore: 0.891,
      w8PtqControlScore: 0.89,
      candidateScore: 0.891,
      terminalEosRefLogits: [1, 3],
      terminalEosCandLogits: [1, 3],
      devCandidatesEvaluated: 2,
      preRegisteredDevBudget: 4,
      disclosedCandidateHistoryCount: 2,
    });
    assert.equal(redundantW8.ok, false);
    if (!redundantW8.ok) assert.equal(redundantW8.code, "FM_REDUNDANT_W8_QAT");

    const postHocCliff = evaluateFm54CompressionGate({
      requestedMode: "w8-ptq",
      denseParentScore: 0.88,
      candidateScore: 0.88,
      postHocAbsoluteFloor: 0.91,
      devCandidatesEvaluated: 1,
      preRegisteredDevBudget: 4,
      disclosedCandidateHistoryCount: 1,
    });
    assert.equal(postHocCliff.ok, false);
    if (!postHocCliff.ok) assert.equal(postHocCliff.code, "FM_POST_HOC_PARENT_CLIFF");

    const carrierBlocked = evaluateFm54CompressionGate({
      requestedMode: "w4-qat",
      denseParentScore: 0.89,
      candidateScore: 0.888,
      terminalEosRefLogits: [0.2, 2.4, -1.0],
      terminalEosCandLogits: [0.22, 2.38, -1.02],
      devCandidatesEvaluated: 2,
      preRegisteredDevBudget: 4,
      disclosedCandidateHistoryCount: 2,
      disposition: "CARRIER_ONLY",
      attemptRelease: true,
    });
    assert.equal(carrierBlocked.ok, false);
    if (!carrierBlocked.ok) assert.equal(carrierBlocked.code, "CARRIER_ONLY_RELEASE_BLOCKED");

    const w4CarrierQuarantined = evaluateFm54CompressionGate({
      requestedMode: "w4-qat",
      denseParentScore: 0.89,
      candidateScore: 0.888,
      parameterBillions: 1.5,
      mlpBits: 4,
      terminalEosRefLogits: [0.2, 2.4, -1.0],
      terminalEosCandLogits: [0.22, 2.38, -1.02],
      devCandidatesEvaluated: 2,
      preRegisteredDevBudget: 4,
      disclosedCandidateHistoryCount: 2,
      disposition: "CARRIER_ONLY",
      attemptRelease: false,
    });
    assert.equal(w4CarrierQuarantined.ok, true);
    if (w4CarrierQuarantined.ok) {
      assert.equal(w4CarrierQuarantined.quarantineTag, "CARRIER_ONLY");
      assert.equal(w4CarrierQuarantined.releaseEligible, false);
      assert.equal(w4CarrierQuarantined.warnings.length, 1);
    }

    assert.equal(
      validateFt07MassiveActivationOptimizer({
        rmsNormLrScale: 0,
        embedTokensLrScale: 0.05,
        qkvBiasLrScale: 0.1,
        forwardSelfKlActive: true,
        weightDecay: 0,
        adamwBiasCorrection: true,
      }).ok,
      true,
    );

    const contaminatedFim = auditRawFimProvenance({
      modelId: "candidate-fim-1.5b",
      baseModel: "Qwen2.5-Coder-1.5B-Instruct",
      chatTemplateJinja: "{% for message in messages %}<|im_start|>{{ message.role }}",
    });
    assert.equal(contaminatedFim.ok, false);
    if (!contaminatedFim.ok) assert.equal(contaminatedFim.code, "INSTRUCT_CONTAMINATION_IN_RAW_FIM");
  });

  test("FM #66, #72, #76: guards HF (1+w) vs MLX w RMSNorm relL2 <= 0.45, >=98% top-8 overlap, frozen-router Full-Attn+GDN+shared_expert QLoRA & SpecOPD refit", () => {
    const top8Clean = Array.from({ length: 10 }, () => [0, 1, 2, 3, 4, 5, 6, 7]);
    const unnormalizedMismatch = evaluateFm66CrossConverterMerge({
      baseRmsNorm: [1.02, 0.98, 1.05, 0.99],
      donorRmsNorm: [0.02, -0.02, 0.05, -0.01], // HF zero-centered without 1+w shift => relL2 ~ 0.99 > 0.45
      donorConvention: "hf_zero_centered",
      normalizeDonorZeroCentered: false,
      preQuantTop8Experts: top8Clean,
      postQuantTop8Experts: top8Clean,
    });
    assert.equal(unnormalizedMismatch.ok, false);
    if (!unnormalizedMismatch.ok) assert.equal(unnormalizedMismatch.code, "RMSNORM_RELL2_EXCEEDED");

    const normalizedPass = evaluateFm66CrossConverterMerge({
      baseRmsNorm: [1.02, 0.98, 1.05, 0.99],
      donorRmsNorm: [0.03, -0.01, 0.04, 0.0],
      donorConvention: "hf_zero_centered",
      normalizeDonorZeroCentered: true,
      preQuantTop8Experts: top8Clean,
      postQuantTop8Experts: top8Clean,
    });
    assert.equal(normalizedPass.ok, true);

    const lowOverlapPost = top8Clean.map((row, idx) => (idx === 0 ? [0, 1, 2, 3, 4, 5, 8, 9] : row)); // 78/80 = 97.5% < 98%
    const overlapFail = evaluateFm66CrossConverterMerge({
      baseRmsNorm: [1, 1, 1, 1],
      donorRmsNorm: [1, 1, 1, 1],
      preQuantTop8Experts: top8Clean,
      postQuantTop8Experts: lowOverlapPost,
    });
    assert.equal(overlapFail.ok, false);
    if (!overlapFail.ok) assert.equal(overlapFail.code, "ROUTING_OVERLAP_BELOW_98PCT");

    const qlora = filterFm72HybridMoeQloraTargets({
      allParameters: [
        "layers.0.self_attn.q_proj",
        "layers.0.self_attn.o_proj",
        "layers.1.linear_attn.in_proj",
        "layers.1.linear_attn.out_proj",
        "layers.1.linear_attn.bd_decay",
        "layers.1.moe.shared_expert.gate_up_proj",
        "layers.1.moe.experts.gate_up_proj",
        "layers.1.moe.router.weight",
        "layers.1.input_layernorm.weight",
      ],
    });
    assert.equal(qlora.ok, true);
    if (qlora.ok) {
      assert.equal(qlora.trainableRouterParamCount, 0);
      assert.deepEqual(qlora.trainableParameters, [
        "layers.0.self_attn.q_proj",
        "layers.0.self_attn.o_proj",
        "layers.1.linear_attn.in_proj",
        "layers.1.linear_attn.out_proj",
        "layers.1.moe.shared_expert.gate_up_proj",
      ]);
    }

    const dpoBeforeMerge = validateFm76PostTrainingPipeline({
      stages: [{ kind: "sft-lora" }, { kind: "ld-alpha-dpo", ldAlpha: 0.1 }],
      baselineAcceptancePct: 84,
      postTrainAcceptancePct: 83,
      tokPerCycle: 5.1,
    });
    assert.equal(dpoBeforeMerge.ok, false);
    if (!dpoBeforeMerge.ok) assert.equal(dpoBeforeMerge.code, "SFT_MUST_MERGE_BEFORE_LD_DPO");

    const missingRefitOnDrop = validateFm76PostTrainingPipeline({
      stages: [{ kind: "sft-lora" }, { kind: "merge-sft-lora" }, { kind: "ld-alpha-dpo", ldAlpha: 0.1 }],
      baselineAcceptancePct: 84,
      postTrainAcceptancePct: 80.2, // dropPct = 3.8 > 3
      tokPerCycle: 4.8,
    });
    assert.equal(missingRefitOnDrop.ok, false);
    if (!missingRefitOnDrop.ok) assert.equal(missingRefitOnDrop.code, "SPECOPD_REFIT_REQUIRED");

    const scheduledRefitOnLowTok = validateFm76PostTrainingPipeline({
      stages: [{ kind: "sft-lora" }, { kind: "merge-sft-lora" }, { kind: "ld-alpha-dpo", ldAlpha: 0.1 }, { kind: "specopd-refit" }],
      baselineAcceptancePct: 84,
      postTrainAcceptancePct: 82.5,
      tokPerCycle: 4.3, // < 4.5 triggers SpecOPD, satisfied by specopd-refit stage
    });
    assert.equal(scheduledRefitOnLowTok.ok, true);
    if (scheduledRefitOnLowTok.ok) assert.equal(scheduledRefitOnLowTok.requiresSpecOpdRefit, true);
  });

  test("FM #75 & #77: enforces verbatim Apache-2.0/MIT/BSD provenance fence and standalone zero-leak packager self-test", () => {
    const cleanSpdx = verifyFm75SpdxProvenanceFence([
      { artifactName: "wisp-local", spdxId: "Apache-2.0", verbatimLicenseText: APACHE_2_TEXT },
      { artifactName: "eval-runner", spdxId: "MIT", verbatimLicenseText: MIT_TEXT },
      { artifactName: "ast-helper", spdxId: "BSD-3-Clause", verbatimLicenseText: BSD_3_TEXT },
    ]);
    assert.deepEqual(cleanSpdx, { ok: true, verifiedCount: 3 });

    const devstralModifiedMit = verifyFm75SpdxProvenanceFence([
      {
        artifactName: "Devstral-2-123B-Instruct",
        spdxId: "MIT",
        verbatimLicenseText: `${MIT_TEXT}\nModified MIT: You may not use the Outputs to train a competitive model.`,
      },
    ]);
    assert.equal(devstralModifiedMit.ok, false);
    if (!devstralModifiedMit.ok) assert.equal(devstralModifiedMit.code, "MODIFIED_MIT_FORBIDDEN");

    const qwenClause2 = verifyFm75SpdxProvenanceFence([
      {
        artifactName: "qwen-coder-legacy",
        spdxId: "Qwen-Community-1.0",
        verbatimLicenseText: "Qwen Community License 1.0 - Clause 2: AI Work Assistant commercial restriction above 100 million monthly active users.",
      },
    ]);
    assert.equal(qwenClause2.ok, false);
    if (!qwenClause2.ok) assert.equal(qwenClause2.code, "QWEN_COMMUNITY_CLAUSE2_FORBIDDEN");

    const openMdw = verifyFm75SpdxProvenanceFence([
      { artifactName: "openmdw-corpus", spdxId: "OpenMDW-1.1", verbatimLicenseText: "Open Model Data & Weights License (OpenMDW-1.1)" },
    ]);
    assert.equal(openMdw.ok, false);
    if (!openMdw.ok) assert.equal(openMdw.code, "OPENMDW_FORBIDDEN");

    const pylintGpl = verifyFm75SpdxProvenanceFence([
      { artifactName: "pylint-task-214", spdxId: "GPL-2.0", sourceRepository: "pylint-dev/pylint", verbatimLicenseText: "GNU General Public License v2" },
    ]);
    assert.equal(pylintGpl.ok, false);
    if (!pylintGpl.ok) assert.equal(pylintGpl.code, "COPYLEFT_GPL_FORBIDDEN");

    const cleanPkg = runFm77StandalonePackagerSelfTest({
      files: [
        { path: "manifest.json", content: JSON.stringify({ name: "wisp-bundle", version: "1.0.0" }) },
        { path: "bin/verify.mjs", content: "export const ok = true;\n", syntaxValid: true },
      ],
      negativeControlSlaRejected: true,
    });
    assert.deepEqual(cleanPkg, { ok: true, scannedFiles: 2 });

    const volumeLeak = runFm77StandalonePackagerSelfTest({
      files: [{ path: "config.json", content: JSON.stringify({ cacheDir: "/Volumes/ModelsSSD/checkpoints" }) }],
      negativeControlSlaRejected: true,
    });
    assert.equal(volumeLeak.ok, false);
    if (!volumeLeak.ok) assert.equal(volumeLeak.code, "DEV_OR_VOLUME_PATH_LEAK");

    const repoLeak = runFm77StandalonePackagerSelfTest({
      files: [{ path: "notes.txt", content: "Built from /Users/dev/git/example-project/scripts" }],
      negativeControlSlaRejected: true,
    });
    assert.equal(repoLeak.ok, false);
    if (!repoLeak.ok) assert.equal(repoLeak.code, "DEV_OR_VOLUME_PATH_LEAK");
  });
});

describe("Row #3420: AE18 Lossless Working-Set Reduction & K13 / FM #70 Apple Silicon Residency Laws", () => {
  test("computes dynamic MoE residency headroom and enforces FM #70 96 GB Metal wired caps (<=25 GB / <=59 GB / <=70.2 GB)", () => {
    assert.equal(FM70_METAL_WIRED_CEILING_GB, 96);
    assert.equal(FM70_SINGLE_AGENT_WEIGHTS_CAP_GB, 25);
    assert.equal(FM70_SERIALIZED_COUNCIL_WEIGHTS_CAP_GB, 59);
    assert.equal(FM70_TOTAL_WIRED_CAP_GB, 70.2);

    const singleAgent = computeDynamicMoeResidencyBudget({
      mode: "single-agent",
      denseTrunkGb: 5.0,
      coResidentSidecarWeightsGb: 1.64,
      kvCacheGb: 4.0,
      scratchGb: 2.0,
      osAllocatorHeadroomGb: 12.0,
      routedExpertPoolGb: 16.0,
      totalRoutedExperts: 128,
    });
    assert.equal(singleAgent.ok, true);
    if (singleAgent.ok) {
      assert.ok(singleAgent.totalLiveWeightsGb <= 25);
      assert.ok(singleAgent.totalWiredGb <= 70.2);
      assert.equal(singleAgent.residentExpertCount, 128);
    }

    const staticSplitRejected = computeDynamicMoeResidencyBudget({
      mode: "single-agent",
      denseTrunkGb: 4,
      kvCacheGb: 2,
      scratchGb: 1,
      osAllocatorHeadroomGb: 8,
      routedExpertPoolGb: 12,
      totalRoutedExperts: 64,
      staticExpertSplitRatio: 0.75,
    });
    assert.equal(staticSplitRejected.ok, false);
    if (!staticSplitRejected.ok) assert.equal(staticSplitRejected.code, "FM-STATIC-RESIDENCY-SPLIT");

    const singleCapExceeded = computeDynamicMoeResidencyBudget({
      mode: "single-agent",
      denseTrunkGb: 24.0,
      coResidentSidecarWeightsGb: 1.64,
      kvCacheGb: 2.0,
      scratchGb: 1.0,
      osAllocatorHeadroomGb: 8.0,
      routedExpertPoolGb: 0,
      totalRoutedExperts: 0,
    });
    assert.equal(singleCapExceeded.ok, false);
    if (!singleCapExceeded.ok) assert.equal(singleCapExceeded.code, "FM70_SINGLE_AGENT_CAP_EXCEEDED");

    const councilCapExceeded = computeDynamicMoeResidencyBudget({
      mode: "serialized-council",
      denseTrunkGb: 60.0,
      kvCacheGb: 4.0,
      scratchGb: 2.0,
      osAllocatorHeadroomGb: 10.0,
      routedExpertPoolGb: 0,
      totalRoutedExperts: 0,
    });
    assert.equal(councilCapExceeded.ok, false);
    if (!councilCapExceeded.ok) assert.equal(councilCapExceeded.code, "FM70_SERIALIZED_COUNCIL_CAP_EXCEEDED");

    const wired702Exceeded = computeDynamicMoeResidencyBudget({
      mode: "serialized-council",
      denseTrunkGb: 55.0,
      kvCacheGb: 12.0,
      scratchGb: 4.0, // 55 + 12 + 4 = 71.0 GB > 70.2 GB
      osAllocatorHeadroomGb: 10.0,
      routedExpertPoolGb: 0,
      totalRoutedExperts: 0,
    });
    assert.equal(wired702Exceeded.ok, false);
    if (!wired702Exceeded.ok) assert.equal(wired702Exceeded.code, "FM70_TOTAL_WIRED_CAP_EXCEEDED");
  });

  test("enforces authoritative router digest binding (FM-ATLAS-ROUTER-OVERRIDE), causal importance & Belady prefetch gate", () => {
    const shaA = "a".repeat(64);
    const shaB = "b".repeat(64);
    assert.equal(
      validateAuthoritativeRouterAtlas({
        activeCheckpointSha256: shaA,
        atlasCheckpointSha256: shaA,
        atlasRole: "placement-hint-only",
        routerAuthoritativeOnEveryToken: true,
        quantImportanceMetric: "causal-output-perturbation",
      }).ok,
      true,
    );

    const staleDigest = validateAuthoritativeRouterAtlas({
      activeCheckpointSha256: shaA,
      atlasCheckpointSha256: shaB,
      atlasRole: "placement-hint-only",
      routerAuthoritativeOnEveryToken: true,
    });
    assert.equal(staleDigest.ok, false);
    if (!staleDigest.ok) assert.equal(staleDigest.code, "FM-ATLAS-ROUTER-OVERRIDE");

    const freqOnly = validateAuthoritativeRouterAtlas({
      activeCheckpointSha256: shaA,
      atlasCheckpointSha256: shaA,
      atlasRole: "placement-hint-only",
      routerAuthoritativeOnEveryToken: true,
      quantImportanceMetric: "routing-frequency-only",
    });
    assert.equal(freqOnly.ok, false);
    if (!freqOnly.ok) assert.equal(freqOnly.code, "FM-FREQUENCY-AS-IMPORTANCE");

    const scatteredTelemetry = validateExpertCacheLatencyTelemetry({
      hitRate: 0.92,
      missOrderingRecorded: true,
      readMergeabilityRatio: 0.8,
      ioStallLatencyMs: 4.2,
      dispatchOrder: "token-major-scattered",
    });
    assert.equal(scatteredTelemetry.ok, false);
    if (!scatteredTelemetry.ok) assert.equal(scatteredTelemetry.code, "FM-HIT-RATE-LATENCY-MISMATCH");

    assert.equal(
      evaluateBeladyPrefetchGate({
        lruHitRate: 0.78,
        beladyHitRate: 0.89,
        lruStallMs: 14.0,
        predictedPrewarmStallMs: 9.5,
      }).ok,
      true,
    );

    const blindPrewarm = evaluateBeladyPrefetchGate({
      lruHitRate: 0.88,
      beladyHitRate: 0.89, // gap 0.01 < 0.03
      lruStallMs: 10.0,
      predictedPrewarmStallMs: 9.8,
    });
    assert.equal(blindPrewarm.ok, false);
    if (!blindPrewarm.ok) assert.equal(blindPrewarm.code, "FM-BLIND-PREWARM-EVICTION");
  });

  test("preserves Rotating-KV keep sink count and scalar integer offset across rotation boundaries (FM-KV-SINK-DROP)", () => {
    let slot0: RotatingKvSlotState = { keep: 4, maxSize: 8, offset: 0, writeIdx: 0, tokenBuffer: [] };
    for (let step = 0; step < 15; step++) slot0 = stepRotatingKvSlot(slot0, 100 + step);
    assert.equal(slot0.offset, 15);
    assert.equal(slot0.tokenBuffer.length, 8);
    assert.deepEqual(slot0.tokenBuffer.slice(0, 4), [100, 101, 102, 103]); // 4 sink tokens preserved across rotations

    let slot1: RotatingKvSlotState = { keep: 4, maxSize: 8, offset: 0, writeIdx: 0, tokenBuffer: [] };
    for (let step = 0; step < 5; step++) slot1 = stepRotatingKvSlot(slot1, 200 + step);

    const merged = mergeRotatingKvCaches([slot0, slot1]);
    assert.equal(merged.ok, true);
    if (!merged.ok) return;
    const extracted = extractRotatingKvCache(merged.batch, 0);
    assert.equal(extracted.ok, true);
    if (!extracted.ok) return;

    const roundTrip = validateRotatingKvRoundTrip(slot0, extracted.slot);
    assert.deepEqual(roundTrip, { ok: true, rotatedPastBoundary: true });

    // Adversarial bug simulation: resetting offset to tokenBuffer.length (8) or dropping keep to 0 or tensor-wrapping offset
    const collapsedOffset = validateRotatingKvRoundTrip(slot0, { ...extracted.slot, offset: 8 });
    assert.equal(collapsedOffset.ok, false);
    if (!collapsedOffset.ok) assert.equal(collapsedOffset.code, "FM-KV-SINK-DROP");

    const nonScalarOffset = validateRotatingKvRoundTrip(slot0, { ...extracted.slot, offset: [15] });
    assert.equal(nonScalarOffset.ok, false);
    if (!nonScalarOffset.ok) assert.equal(nonScalarOffset.code, "FM-KV-SINK-DROP");

    const overwrittenSink = validateRotatingKvRoundTrip(slot0, {
      ...extracted.slot,
      tokenBuffer: [999, ...extracted.slot.tokenBuffer.slice(1)],
    });
    assert.equal(overwrittenSink.ok, false);
    if (!overwrittenSink.ok) assert.equal(overwrittenSink.code, "FM-KV-SINK-DROP");
  });

  test("guards unfused QKV prefill peak inversion, B=1 streamed MoE SpecDec lockout, <=1.0x stop-vector trim & paired judge bridge", () => {
    const unfused8k = guardQuantizedKvPrefillPeak({
      contextTokens: 8_192,
      kvQuantized: true,
      hasFusedMetalQkvPrefillKernel: false,
      denseFp16PrefillPeakGb: 10.0,
      availablePrefillBudgetGb: 16.0,
    });
    assert.equal(unfused8k.ok, false);
    if (!unfused8k.ok) assert.equal(unfused8k.code, "FM-UNFUSED-QKV-PEAK");

    const fused8k = guardQuantizedKvPrefillPeak({
      contextTokens: 8_192,
      kvQuantized: true,
      hasFusedMetalQkvPrefillKernel: true,
      denseFp16PrefillPeakGb: 10.0,
      measuredOrProjectedQuantPrefillPeakGb: 6.2,
      availablePrefillBudgetGb: 12.0,
    });
    assert.equal(fused8k.ok, true);

    const streamedMoeB1 = evaluateStreamedMoeSpecDecPolicy({
      batchSize: 1,
      isMoe: true,
      isDiskStreamed: true,
    });
    assert.equal(streamedMoeB1.ok, false);
    if (!streamedMoeB1.ok) assert.equal(streamedMoeB1.code, "FM-STREAMED-MOE-SPECULATION");

    const prunedLowCorrB1 = evaluateStreamedMoeSpecDecPolicy({
      batchSize: 1,
      isMoe: true,
      isDiskStreamed: false,
      prunedExpertFraction: 0.5,
      routingCorrelationUM: 0.62,
      nonDiskHeadroomGb: 8,
    });
    assert.equal(prunedLowCorrB1.ok, false);
    if (!prunedLowCorrB1.ok) assert.equal(prunedLowCorrB1.code, "FM-STREAMED-MOE-SPECULATION");

    const stopTrimOk = applyRank1StopVectorTrim({
      optIn: true,
      gain: 0.8,
      stopDirection: [3, 4], // unit vector u = [0.6, 0.8]
      downProjWeight: [
        [1, 2],
        [2, 1],
      ],
    });
    assert.equal(stopTrimOk.ok, true);
    if (stopTrimOk.ok) {
      // u^T W = [0.6*1 + 0.8*2, 0.6*2 + 0.8*1] = [2.2, 2.0]; ||u^T W||_2 = sqrt(4.84 + 4.0) = sqrt(8.84)
      assert.ok(Math.abs(stopTrimOk.frobeniusDelta - 0.8 * Math.sqrt(8.84)) < 1e-9);
    }

    const oversteer3x = applyRank1StopVectorTrim({
      optIn: true,
      gain: 3.0,
      stopDirection: [0, 1],
      downProjWeight: [
        [1, 0],
        [0, 1],
      ],
    });
    assert.equal(oversteer3x.ok, false);
    if (!oversteer3x.ok) {
      assert.equal(oversteer3x.code, "FM-STOP-VECTOR-OVERSTEER");
      assert.match(oversteer3x.reason, /3\.0x/u);
    }

    const unbridgedJudge = validatePairedBridgeJudgeShift({
      baselineJudgeId: "judge-v1",
      candidateJudgeId: "judge-v2",
      rawBaselineScore: 0.72,
      rawCandidateScore: 0.76,
      pairedBridgeScores: [],
    });
    assert.equal(unbridgedJudge.ok, false);
    if (!unbridgedJudge.ok) assert.equal(unbridgedJudge.code, "FM-UNBRIDGED-JUDGE-SHIFT");

    const bridgedJudge = validatePairedBridgeJudgeShift({
      baselineJudgeId: "judge-v1",
      candidateJudgeId: "judge-v2",
      rawBaselineScore: 0.72,
      rawCandidateScore: 0.76,
      pairedBridgeScores: Array.from({ length: 30 }, (_, idx) => ({
        itemId: `bridge-${idx}`,
        oldJudgeScore: 0.7,
        newJudgeScore: 0.76, // new judge is +0.06 more lenient -> true bridged gain is -0.02!
      })),
    });
    assert.equal(bridgedJudge.ok, true);
    if (bridgedJudge.ok) {
      assert.ok(Math.abs(bridgedJudge.judgeShiftOffset - 0.06) < 1e-9);
      assert.ok(Math.abs(bridgedJudge.bridgedGain - -0.02) < 1e-9);
    }

    const flatBug = detectFlatFloorScaffoldBug([0.125, 0.125, 0.125]);
    assert.equal(flatBug.ok, false);
    if (!flatBug.ok) assert.equal(flatBug.code, "FM-FLAT-FLOOR-SCAFFOLD-BUG");
  });

  test("rejects PCIe CPU/GPU split-offload on Apple Silicon UMA and admits single-resident offline teacher within 96 GB", () => {
    const pcieRejected = computeDynamicMoeResidencyBudget({
      mode: "single-agent",
      denseTrunkGb: 8,
      kvCacheGb: 2,
      scratchGb: 1,
      osAllocatorHeadroomGb: 8,
      routedExpertPoolGb: 8,
      totalRoutedExperts: 64,
      pcieCpuGpuSplitOffload: true,
    });
    assert.equal(pcieRejected.ok, false);
    if (!pcieRejected.ok) assert.equal(pcieRejected.code, "FM-PCIE-OFFLOAD-UNIFIED-MISMATCH");

    const offlineTeacher80Gb = computeDynamicMoeResidencyBudget({
      mode: "single-resident-offline-teacher",
      denseTrunkGb: 76,
      kvCacheGb: 4,
      scratchGb: 2,
      osAllocatorHeadroomGb: 10,
      routedExpertPoolGb: 0,
      totalRoutedExperts: 0,
    });
    assert.equal(offlineTeacher80Gb.ok, true);

    const over96Ceiling = computeDynamicMoeResidencyBudget({
      mode: "single-resident-offline-teacher",
      denseTrunkGb: 84,
      kvCacheGb: 6,
      scratchGb: 2,
      osAllocatorHeadroomGb: 10, // 102 GB > 96 GB Metal wired ceiling
      routedExpertPoolGb: 0,
      totalRoutedExperts: 0,
    });
    assert.equal(over96Ceiling.ok, false);
    if (!over96Ceiling.ok) assert.equal(over96Ceiling.code, "INSUFFICIENT_DYNAMIC_HEADROOM");
  });

  test("covers adversarial edge cases across ChatML nesting, SFT unclosed tags, train-eval contamination, KFlash parity & packager SLA", () => {
    const nestedGen = extractChatMlGenerationMask({
      renderedTemplateWithTags: "{% generation %}a{% generation %}b{% endgeneration %}{% endgeneration %}",
      tokenizeSegment: (s) => [s.length],
      stopStrings: [{ text: "<|im_end|>", tokenIds: [10, 11] }],
    });
    assert.equal(nestedGen.ok, false);
    if (!nestedGen.ok) assert.equal(nestedGen.code, "INVALID_GENERATION_DIRECTIVE");

    const unclosedTool = collateGemma4ToolThoughtSft({
      padTokenId: 0,
      enforceThinkingBalance: false,
      examples: [
        {
          promptTokens: [{ id: 1 }],
          assistantTokens: [{ id: 2, text: "<|tool_response|>" }, { id: 3, text: "oops" }],
        },
      ],
    });
    assert.equal(unclosedTool.ok, false);
    if (!unclosedTool.ok) assert.equal(unclosedTool.code, "UNBALANCED_TOOL_OR_THINK_TAGS");

    const contaminated = deduplicateFm52FimBenchmark(
      [{ id: "eval-1", prefix: "def f():\n", suffix: "\n    return 1", sourceFile: "eval/a.py" }],
      [{ prefix: "def f():\n", suffix: "\n    return 1", sourceFile: "train/b.py" }],
    );
    assert.equal(contaminated.ok, false);
    if (!contaminated.ok) assert.equal(contaminated.code, "TRAIN_EVAL_CONTAMINATION");

    const kflashFail = validateFm76PostTrainingPipeline({
      stages: [{ kind: "sft-lora" }, { kind: "merge-sft-lora" }],
      baselineAcceptancePct: 85,
      postTrainAcceptancePct: 84,
      tokPerCycle: 5.2,
      kflashToolBoundaryParityOk: false,
    });
    assert.equal(kflashFail.ok, false);
    if (!kflashFail.ok) assert.equal(kflashFail.code, "KFLASH_TOOL_PARITY_FAILED");

    const badJsonPkg = runFm77StandalonePackagerSelfTest({
      files: [{ path: "broken.json", content: "{ invalid json" }],
      negativeControlSlaRejected: true,
    });
    assert.equal(badJsonPkg.ok, false);
    if (!badJsonPkg.ok) assert.equal(badJsonPkg.code, "PACKAGER_SYNTAX_INVALID");

    const escapedSla = runFm77StandalonePackagerSelfTest({
      files: [{ path: "ok.json", content: "{}" }],
      negativeControlSlaRejected: false,
    });
    assert.equal(escapedSla.ok, false);
    if (!escapedSla.ok) assert.equal(escapedSla.code, "NEGATIVE_CONTROL_SLA_ESCAPED");
  });
});
