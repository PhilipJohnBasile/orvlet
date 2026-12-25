// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  RAON1_MINI_SPEC,
  RAON_REASONING_EFFORT_ALPHAS,
  applyRaonActivationSteering,
  parseSimultaneousToolCallEnvelope,
  planRaon1NanoMacAdmission,
  resolveRaonSteeringAlpha,
  validateRaon1MiniManifest,
  verifyNoneSteeringGoldenLogits,
  type ContractResult,
  type DeclaredToolSpec,
} from "../src/wave-a4/raon1-mini-and-nano-contracts.js";
import {
  HOLO4_MROPE_DEFAULTS,
  discoverReasoningEffortCapabilities,
  planBatchMRopePositions,
  planQwen36UltraLongContextDecode,
  validateQwen38OpenCodeProfile,
  verifySplitPrefillMRopeEquivalence,
} from "../src/wave-a4/holo4-mrope-opencode-and-qwen36-longctx.js";
import {
  evaluateMixedPackAndRcoAdmission,
  parseHolo4WebClickBox,
  parseHolo4WebClickPoint,
  planOneMillionContextMoEResidency,
  projectHolo4BoxToScreen,
  projectHolo4PointToScreen,
  unprojectScreenPointToHolo4,
  validateMacaqMxfp4Manifest,
  validateRicursiveManifest,
  verifyHolo4WebClickRoundTrip,
} from "../src/wave-a4/apex-edge0-ripple-and-webclick-grounding.js";

const GIB = 1024 ** 3;

function expectOk<T>(res: ContractResult<T>): { readonly ok: true } & T {
  if (!res.ok) assert.fail(`Expected ok, got ${res.code}: ${res.message}`);
  return res;
}

function expectErr<T>(res: ContractResult<T>, expectedCode: string): void {
  if (res.ok) assert.fail(`Expected failure '${expectedCode}', got ok`);
  assert.equal(res.code, expectedCode);
}

function makeValidRaon1MiniTarget() {
  const numLayers = 32;
  const layerTypes = Array.from({ length: numLayers }, (_, i) => (i % 4 === 3 ? "mla" : "rda"));
  const nopeIds = layerTypes.flatMap((kind, idx) => (kind === "mla" ? [idx] : []));
  return {
    model_type: "raon1_mini",
    spdx_license: "Apache-2.0",
    num_hidden_layers: numLayers,
    hidden_size: 2560,
    max_position_embeddings: 262_144,
    kv_lora_rank: 512,
    q_lora_rank: 576,
    mla_use_nope: true,
    mla_use_output_gate: true,
    rda_separate_erase_write_gates: true,
    hidden_act: "situ",
    activation_situ_beta: 4.0,
    activation_situ_linear_beta: 25.0,
    n_routed_experts: 128,
    num_experts_per_tok: 6,
    n_shared_experts: 1,
    scoring_func: "sigmoid",
    layer_types: layerTypes,
    nope_layer_ids: nopeIds,
    reasoning_effort_steering: { ...RAON_REASONING_EFFORT_ALPHAS },
  };
}

function makeValidRaonDflash() {
  return {
    spdx_license: "Apache-2.0",
    target_layer_ids: [3, 11, 19, 23, 31],
    target_streams_per_layer: 4,
    hidden_size: 2560,
    target_feature_size: 51_200,
    sliding_window: 2048,
    dflash_config: { swa_window_size: 2048 },
    rope_theta: 10_000_000,
  };
}

describe("#3355 Raon-1 Mini manifest, DFlash2, activation steering, and simultaneous tool calls", () => {
  it("admits valid raon1_mini target + 4-stream 51,200-width DFlash2 drafter", () => {
    const res = expectOk(validateRaon1MiniManifest(makeValidRaon1MiniTarget(), makeValidRaonDflash()));
    assert.equal(res.manifest.modelType, RAON1_MINI_SPEC.modelType);
    assert.equal(res.manifest.mlaLayerCount, 8);
    assert.equal(res.manifest.rdaLayerCount, 24);
    assert.equal(res.manifest.dflash?.targetFeatureSize, 51_200);
    assert.equal(res.manifest.dflash?.targetStreamsPerLayer, 4);
    assert.equal(res.manifest.dflash?.ropeTheta, 10_000_000);
    assert.equal(res.manifest.dflash?.swaWindowSize, 2048);
  });

  it("rejects legacy 1-stream 12,800 tap width, missing RoPE theta, bad SWA, bad NoPE schedule, and bad license", () => {
    const target = makeValidRaon1MiniTarget();
    const dflash = makeValidRaonDflash();
    expectErr(validateRaon1MiniManifest(target, { ...dflash, target_streams_per_layer: 1, target_feature_size: 12_800 }), "invalid_dflash_streams");
    expectErr(validateRaon1MiniManifest(target, { ...dflash, target_feature_size: 12_800 }), "invalid_dflash_tap_width");
    expectErr(validateRaon1MiniManifest(target, { ...dflash, rope_theta: null }), "invalid_dflash_rope_theta");
    expectErr(validateRaon1MiniManifest(target, { ...dflash, dflash_config: { swa_window_size: 1024 } }), "invalid_dflash_swa_window");
    expectErr(validateRaon1MiniManifest({ ...target, nope_layer_ids: target.nope_layer_ids.slice(1) }, dflash), "invalid_nope_layer_schedule");
    expectErr(validateRaon1MiniManifest({ ...target, spdx_license: "CC-BY-NC-4.0" }, dflash), "license_gate_rejected");
    expectErr(validateRaon1MiniManifest({ ...target, reasoning_effort_steering: { none: 0.1 } }, dflash), "none_steering_nonzero_alpha");
  });

  it("maps effort levels to bounded alpha and enforces bit-identical zero-perturbation for effort=none", () => {
    const base = [-0, 0, 1.25, -3.5, 1e-12, 42.125];
    const steer = [10, -20, 4, -8, 100, -5];

    const none = expectOk(applyRaonActivationSteering(base, steer, "none"));
    assert.equal(none.alpha, 0);
    assert.equal(none.vectorInjected, false);
    assert.equal(none.maxAbsDelta, 0);
    assert.equal(Object.is(none.logits[0], -0), true);
    const golden = expectOk(verifyNoneSteeringGoldenLogits(base, none.logits));
    assert.equal(golden.bitIdenticalCount, base.length);

    // 1-ULP or +0 vs -0 drift MUST fail golden verification
    expectErr(verifyNoneSteeringGoldenLogits([-0, 1], [0, 1]), "golden_logit_perturbation");
    expectErr(verifyNoneSteeringGoldenLogits([1.0], [1.0 + Number.EPSILON]), "golden_logit_perturbation");

    const low = expectOk(applyRaonActivationSteering(base, steer, "low"));
    assert.equal(low.alpha, 0.3);
    assert.equal(low.vectorInjected, true);
    assert.ok(Math.abs(low.logits[2]! - (1.25 + 0.3 * 4)) < 1e-12);
    assert.equal(expectOk(resolveRaonSteeringAlpha("medium")).alpha, 0.1);
    assert.equal(expectOk(resolveRaonSteeringAlpha("high")).alpha, 0.05);
    assert.equal(expectOk(resolveRaonSteeringAlpha("xhigh")).alpha, 0.02);
    assert.equal(expectOk(resolveRaonSteeringAlpha("max")).alpha, 0);

    expectErr(resolveRaonSteeringAlpha("none", { none: 0.1 }), "none_steering_nonzero_alpha");
    expectErr(resolveRaonSteeringAlpha("low", { low: 1.5 }), "invalid_steering_alpha");
    expectErr(resolveRaonSteeringAlpha("low", { low: -0.01 }), "invalid_steering_alpha");
    expectErr(applyRaonActivationSteering([1, 2], [1], "low"), "steering_dimension_mismatch");
  });

  it("parses simultaneous OpenAI & Anthropic tool envelopes deterministically and rejects unsafe calls", () => {
    const tools: readonly DeclaredToolSpec[] = [
      { name: "read_file", parameters: { path: "string", startLine: "number" }, required: ["path"], additionalProperties: false },
      { name: "grep", parameters: { pattern: "string", paths: "array" }, required: ["pattern"] },
    ];

    const openai = expectOk(
      parseSimultaneousToolCallEnvelope(
        {
          format: "openai",
          calls: [
            { id: "call_1", function: { name: "read_file", arguments: '{"startLine":10,"path":"src/app.ts"}' } },
            { id: "call_2", function: { name: "grep", arguments: '{"paths":["src"],"pattern":"raon"}' } },
          ],
        },
        tools,
      ),
    );
    assert.equal(openai.calls.length, 2);
    assert.equal(openai.calls[0]?.executionOrder, 0);
    assert.equal(openai.calls[0]?.canonicalArgumentsJson, '{"path":"src/app.ts","startLine":10}');
    assert.equal(openai.calls[1]?.callId, "call_2");

    const anthropic = expectOk(
      parseSimultaneousToolCallEnvelope(
        { format: "anthropic", calls: [{ id: "toolu_01", name: "read_file", input: { path: "README.md" } }] },
        tools,
      ),
    );
    assert.equal(anthropic.calls[0]?.canonicalArgumentsJson, '{"path":"README.md"}');

    expectErr(
      parseSimultaneousToolCallEnvelope(
        {
          format: "openai",
          calls: [
            { id: "dup", function: { name: "read_file", arguments: '{"path":"a.ts"}' } },
            { id: "dup", function: { name: "read_file", arguments: '{"path":"b.ts"}' } },
          ],
        },
        tools,
      ),
      "duplicate_or_empty_call_id",
    );
    expectErr(
      parseSimultaneousToolCallEnvelope(
        { format: "openai", calls: [{ id: "c1", function: { name: "grep", arguments: '{"pattern":"x","__proto__":{"p":1}}' } }] },
        tools,
      ),
      "unsafe_tool_arguments",
    );
    expectErr(
      parseSimultaneousToolCallEnvelope(
        { format: "openai", calls: [{ id: "c1", function: { name: "read_file", arguments: '{"path":"a.ts","evil":1}' } }] },
        tools,
      ),
      "unexpected_tool_param",
    );
    expectErr(
      parseSimultaneousToolCallEnvelope(
        { format: "openai", calls: [{ id: "c1", function: { name: "read_file", arguments: '{"path":"a.ts' } }] },
        tools,
      ),
      "malformed_tool_arguments_json",
    );
    expectErr(
      parseSimultaneousToolCallEnvelope(
        { format: "anthropic", calls: [{ id: "c1", name: "grep", input: { pattern: "x", nested: { a: { b: { c: 1 } } } } }] },
        tools,
        { maxArgumentDepth: 2 },
      ),
      "unsafe_tool_arguments",
    );
    expectErr(
      parseSimultaneousToolCallEnvelope(
        { format: "openai", calls: [{ id: "c1", function: { name: "read_file", arguments: JSON.stringify({ path: "a".repeat(200) }) } }] },
        tools,
        { maxArgumentBytes: 64 },
      ),
      "invalid_tool_arguments",
    );
  });
});

describe("#3389 Raon-1 Nano smaller-Mac admission", () => {
  it("selects safe quantization & page-aligned context across 8/16/24/36 GB tiers with swap=0", () => {
    const mac8 = expectOk(planRaon1NanoMacAdmission({ unifiedMemoryGiB: 8, desiredContextTokens: 65_536 }));
    assert.equal(mac8.plan.recommendedQuant, "4bit");
    assert.equal(mac8.plan.projectedSwapBytes, 0);
    assert.equal(mac8.plan.recommendedMaxContextTokens % 1024, 0);
    assert.ok(mac8.plan.recommendedMaxContextTokens >= 65_536);

    const mac16 = expectOk(
      planRaon1NanoMacAdmission({
        unifiedMemoryGiB: 16,
        desiredContextTokens: 65_536,
        quantWeightGiB: { "4bit": 5.5, "6bit": 8.5, "8bit": 11.4 },
      }),
    );
    assert.equal(mac16.plan.recommendedQuant, "6bit");

    const mac24 = expectOk(
      planRaon1NanoMacAdmission({
        unifiedMemoryGiB: 24,
        desiredContextTokens: 131_072,
        quantWeightGiB: { "4bit": 5.5, "6bit": 8.5, "8bit": 11.4 },
      }),
    );
    assert.equal(mac24.plan.recommendedQuant, "8bit");
    assert.equal(mac24.plan.recommendedMaxContextTokens, 131_072);

    const mac36 = expectOk(planRaon1NanoMacAdmission({ unifiedMemoryGiB: 36, desiredContextTokens: 131_072 }));
    assert.equal(mac36.plan.recommendedQuant, "8bit");
    assert.equal(mac36.plan.osHeadroomFloorGiB, 6.0);
    assert.equal(mac36.plan.supportsToolCalling, true);
    assert.equal(mac36.plan.supportsReasoningEffortSteering, true);
  });

  it("fails closed when OS headroom floor is violated or UMA is insufficient", () => {
    expectErr(planRaon1NanoMacAdmission({ unifiedMemoryGiB: 8, osReserveGiB: 1.5 }), "os_headroom_floor_violated");
    expectErr(
      planRaon1NanoMacAdmission({ unifiedMemoryGiB: 8, quantWeightGiB: { "4bit": 5.5, "6bit": 7.0, "8bit": 9.0 } }),
      "insufficient_uma_for_raon1_nano",
    );
    expectErr(planRaon1NanoMacAdmission({ unifiedMemoryGiB: 16, spdxLicense: "Proprietary" }), "license_gate_rejected");
  });
});

describe("#3373 Holo4 per-cache M-RoPE BatchKVCache, reasoning discovery, and Qwen3.8-27B OpenCode profile", () => {
  it("isolates per-cache 3D M-RoPE offsets across heterogeneous text+VL slots and split-prefill chunks", () => {
    const prefill = expectOk(
      planBatchMRopePositions(
        [
          { slotId: "text-only", segments: [{ kind: "text", tokenCount: 10 }] },
          {
            slotId: "vl-image",
            segments: [
              { kind: "text", tokenCount: 4 },
              { kind: "vision", gridT: 2, gridH: 4, gridW: 4 },
              { kind: "text", tokenCount: 3 },
            ],
          },
        ],
        HOLO4_MROPE_DEFAULTS,
      ),
    );
    const [textSlot, vlSlot] = prefill.plan.slots;
    assert.ok(textSlot && vlSlot);
    assert.equal(textSlot.nextState.cacheLength, 10);
    assert.equal(textSlot.nextState.nextBasePosition, 10);
    assert.equal(textSlot.nextState.positionDelta, 0);
    assert.equal(textSlot.leftPadTokens, 29);
    assert.equal(textSlot.keyPaddingMask.filter(Boolean).length, 10);

    assert.equal(vlSlot.nextState.cacheLength, 39);
    assert.equal(vlSlot.nextState.nextBasePosition, 11);
    assert.equal(vlSlot.nextState.positionDelta, -28);
    assert.equal(vlSlot.leftPadTokens, 0);
    assert.deepEqual([vlSlot.temporal[4], vlSlot.height[4], vlSlot.width[4]], [4, 4, 4]);
    assert.deepEqual([vlSlot.temporal[35], vlSlot.height[35], vlSlot.width[35]], [5, 7, 7]);
    assert.deepEqual([vlSlot.temporal[36], vlSlot.height[36], vlSlot.width[36]], [8, 8, 8]);

    // Interleaved decode step preserves independent per-cache offsets without cross-slot corruption
    const decode = expectOk(
      planBatchMRopePositions(
        [
          { slotId: "text-only", priorState: textSlot.nextState, segments: [{ kind: "text", tokenCount: 1 }] },
          { slotId: "vl-image", priorState: vlSlot.nextState, segments: [{ kind: "text", tokenCount: 1 }] },
        ],
        HOLO4_MROPE_DEFAULTS,
      ),
    );
    assert.deepEqual(decode.plan.slots[0]?.temporal, [10]);
    assert.deepEqual(decode.plan.slots[1]?.temporal, [11]);

    // Split-prefill chunking matches single-shot prefill bit-for-bit (including multi-image segments)
    const splitEq = expectOk(
      verifySplitPrefillMRopeEquivalence(
        "vl-split",
        [
          { kind: "text", tokenCount: 5 },
          { kind: "vision", gridT: 1, gridH: 3, gridW: 4 },
          { kind: "vision", gridT: 1, gridH: 2, gridW: 2 },
          { kind: "text", tokenCount: 6 },
        ],
        [
          [{ kind: "text", tokenCount: 5 }],
          [{ kind: "vision", gridT: 1, gridH: 3, gridW: 4 }],
          [{ kind: "vision", gridT: 1, gridH: 2, gridW: 2 }, { kind: "text", tokenCount: 6 }],
        ],
      ),
    );
    assert.equal(splitEq.totalTokens, 27);
    assert.equal(splitEq.finalState.nextBasePosition, 17); // 5 + 4 + 2 + 6
    assert.equal(splitEq.finalState.positionDelta, -10);

    // Cross-slot priorState injection fails closed
    expectErr(
      planBatchMRopePositions([{ slotId: "text-only", priorState: vlSlot.nextState, segments: [{ kind: "text", tokenCount: 1 }] }]),
      "corrupted_prior_mrope_state",
    );
  });

  it("discovers reasoning-effort capabilities accurately and validates Qwen3.8-27B OpenCode profile", () => {
    const holo = expectOk(
      discoverReasoningEffortCapabilities({
        modelId: "mlx-community/Holo4-35B-A3B-4bit",
        spdxLicense: "Apache-2.0",
        chatTemplate: "{% if enable_thinking %}<think>{% endif %}{% if reasoning_effort %}{{ reasoning_effort }}{% endif %}",
        supportedReasoningEfforts: ["none", "low", "medium", "high"],
      }),
    );
    assert.equal(holo.capabilities.mode, "template_flag");
    assert.deepEqual(holo.capabilities.supportedEfforts, ["none", "low", "medium", "high"]);

    expectErr(
      discoverReasoningEffortCapabilities({ modelId: "GigaChat-4-37B-A4B", spdxLicense: "NonCommercial-Research" }),
      "noncommercial_model_skipped",
    );

    const openCode = expectOk(
      validateQwen38OpenCodeProfile({
        modelId: "Qwen3.8-27B-OpenCode-Adapted",
        spdxLicense: "Apache-2.0",
        modelFamily: "qwen3_8",
        paramsB: 27,
        variant: "opencode_adapted",
        toolFormat: "opencode_patch",
        declaredTools: ["read", "edit", "bash", "grep"],
        maxContextTokens: 131_072,
        deterministicMode: true,
        temperature: 0,
      }),
    );
    assert.equal(openCode.profile.temperature, 0);

    expectErr(
      validateQwen38OpenCodeProfile({
        modelId: "Qwen3.8-27B-OpenCode-Adapted",
        spdxLicense: "Apache-2.0",
        modelFamily: "qwen3_8",
        paramsB: 27,
        variant: "opencode_adapted",
        toolFormat: "opencode_patch",
        declaredTools: ["read", "edit", "bash"],
        maxContextTokens: 131_072,
        deterministicMode: true,
        temperature: 0.2,
      }),
      "invalid_opencode_sampling",
    );
  });
});

describe("#3390 Qwen3.6-35B-A3B 131K-249K ultra-long-context decode attention planner", () => {
  const mac128Base = {
    unifiedMemoryBytes: 128 * GIB,
    osReserveBytes: 16 * GIB,
    residentModelBytes: 22 * GIB,
    activeWeightBytesPerStep: 2 * GIB,
    memoryBandwidthGBs: 546,
  };

  it("plans exact KV pages, chunk sizes, and roofline throughput at 131K and 249K tokens", () => {
    const p131 = expectOk(planQwen36UltraLongContextDecode({ ...mac128Base, requestedContextTokens: 131_072 }));
    const p249 = expectOk(planQwen36UltraLongContextDecode({ ...mac128Base, requestedContextTokens: 249_000 }));
    assert.equal(p131.plan.regime, "ultra_long_131k_249k");
    assert.equal(p249.plan.regime, "ultra_long_131k_249k");
    assert.equal(p131.plan.kvBytesPerToken, 20_480);
    assert.equal(p131.plan.totalKvPages, 128);
    assert.equal(p249.plan.totalKvPages, Math.ceil(249_000 / 1024));
    assert.equal(p131.plan.prefillChunkTokens, 1024);
    assert.equal(p249.plan.prefillChunkTokens, 512);
    assert.equal(p249.plan.decodeKvTileTokens, 2048);
    assert.ok(p131.plan.rooflineTokensPerSec > p249.plan.rooflineTokensPerSec);
    assert.ok(p249.plan.headroomBytes > 0);
  });

  it("fails closed in strict mode and clamps safely before OOM when clampOnOom=true", () => {
    const tightMac = {
      unifiedMemoryBytes: 32 * GIB,
      osReserveBytes: 6 * GIB,
      residentModelBytes: 22 * GIB,
      workingScratchpadBytes: 512 * 1024 * 1024,
      activeWeightBytesPerStep: 2 * GIB,
      memoryBandwidthGBs: 273,
      requestedContextTokens: 249_000,
    };
    expectErr(planQwen36UltraLongContextDecode({ ...tightMac, clampOnOom: false }), "context_exceeds_safe_uma_ceiling");

    const clamped = expectOk(planQwen36UltraLongContextDecode({ ...tightMac, clampOnOom: true }));
    assert.equal(clamped.plan.clamped, true);
    assert.equal(clamped.plan.admittedContextTokens, clamped.plan.maxSafeContextTokens);
    assert.ok(clamped.plan.admittedContextTokens < 249_000);
    assert.ok(clamped.plan.headroomBytes >= 0);
  });
});

describe("#3380 Apex-35B-V1.0 & Edge0-145B 1M-context MoE qualification contracts", () => {
  it("admits Apex-35B-V1.0 (40L MoE+ViT) and Edge0-145B (48L MoE+PLE) on 128 GB UMA and rejects insufficient UMA", () => {
    const apex = expectOk(
      planOneMillionContextMoEResidency(
        {
          modelKey: "apex_35b_v1",
          modelId: "Apex-35B-V1.0",
          spdxLicense: "Apache-2.0",
          numHiddenLayers: 40,
          totalParamsB: 35.95,
          activeParamsB: 3.0,
          maxPositionEmbeddings: 1_048_576,
          residentWeightBytes: 21 * GIB,
          vitWeightBytes: 1 * GIB,
          kvBytesPerToken: 16_384,
        },
        { unifiedMemoryBytes: 128 * GIB, osReserveBytes: 16 * GIB, requestedContextTokens: 1_048_576 },
      ),
    );
    assert.equal(apex.plan.numLayers, 40);
    assert.equal(apex.plan.maxContextAtCurrentUma, 1_048_576);

    const edge0Manifest = {
      modelKey: "edge0_145b",
      modelId: "Edge0-145B",
      spdxLicense: "Apache-2.0",
      numHiddenLayers: 48,
      totalParamsB: 145,
      activeParamsB: 14.5,
      maxPositionEmbeddings: 1_048_576,
      residentWeightBytes: 75 * GIB,
      pleBytes: 8 * GIB,
      kvBytesPerToken: 16_384,
    };
    const edge128 = expectOk(
      planOneMillionContextMoEResidency(edge0Manifest, {
        unifiedMemoryBytes: 128 * GIB,
        osReserveBytes: 16 * GIB,
        requestedContextTokens: 1_048_576,
      }),
    );
    assert.ok(edge128.plan.pleShareRatio > 0);
    assert.ok(edge128.plan.headroomBytes > 0);

    expectErr(
      planOneMillionContextMoEResidency(edge0Manifest, { unifiedMemoryBytes: 64 * GIB, osReserveBytes: 12 * GIB, requestedContextTokens: 131_072 }),
      "insufficient_uma_for_1m_moe",
    );
    expectErr(
      planOneMillionContextMoEResidency({ ...edge0Manifest, pleBytes: 0 }, { unifiedMemoryBytes: 128 * GIB, osReserveBytes: 16 * GIB, requestedContextTokens: 65_536 }),
      "missing_ple_residency",
    );
    expectErr(
      planOneMillionContextMoEResidency(
        { ...edge0Manifest, modelId: "GigaChat-4-37B-A4B", spdxLicense: "NonCommercial" },
        { unifiedMemoryBytes: 128 * GIB, osReserveBytes: 16 * GIB, requestedContextTokens: 65_536 },
      ),
      "noncommercial_model_skipped",
    );
  });
});

describe("#3386 RicursiveForCausalLM, macaq_mxfp4, Groot/KQuant/Ling-RCO 2.75bpw, and Holo4 [0,1000] WebClick codec", () => {
  it("validates RicursiveForCausalLM (Ripple-65B Preview 80L 2M) loop schedule and shared-block bindings", () => {
    const sharedBindings = Array.from({ length: 18 }, (_, i) => ({
      physicalBlockId: 4 + i,
      sharedAcrossIterations: 4,
      hiddenSize: 5120,
    }));
    const ok = expectOk(
      validateRicursiveManifest({
        model_type: "ricursive",
        architectures: ["RicursiveForCausalLM"],
        spdx_license: "Apache-2.0",
        num_hidden_layers: 80,
        hidden_size: 5120,
        max_position_embeddings: 2_097_152,
        num_key_value_heads: 8,
        head_dim: 128,
        recursive_schedule: {
          prelude_layers: 4,
          loop_body_layers: 18,
          loop_count: 4,
          epilogue_layers: 4,
          shared_block_bindings: sharedBindings,
        },
      }),
    );
    assert.equal(ok.manifest.effectiveLayers, 80);
    assert.equal(ok.manifest.physicalBlocks, 26);
    assert.equal(ok.manifest.maxPositionEmbeddings, 2_097_152);

    expectErr(
      validateRicursiveManifest({
        model_type: "ricursive",
        architectures: ["RicursiveForCausalLM"],
        spdx_license: "Apache-2.0",
        num_hidden_layers: 80,
        hidden_size: 5120,
        max_position_embeddings: 2_097_152,
        num_key_value_heads: 8,
        head_dim: 128,
        recursive_schedule: { prelude_layers: 4, loop_body_layers: 18, loop_count: 3, epilogue_layers: 4 },
      }),
      "invalid_recursive_schedule",
    );
  });

  it("validates calibrated macaq_mxfp4 W4A16 group_size=32 without trust_remote_code", () => {
    const valid = expectOk(
      validateMacaqMxfp4Manifest({
        quant_method: "macaq_mxfp4",
        bits: 4,
        activationBits: 16,
        group_size: 32,
        trust_remote_code: false,
        scaleFormat: "e8m0",
        calibrated: true,
        tensors: [
          { name: "layers.0.self_attn.q_proj", weightShape: [5120, 5120], scaleShape: [5120, 160], packedBytes: 5120 * 2560, scaleBytes: 5120 * 160 },
        ],
      }),
    );
    assert.equal(valid.manifest.effectiveBitsPerWeight, 4.25);

    expectErr(
      validateMacaqMxfp4Manifest({
        quant_method: "macaq_mxfp4",
        bits: 4,
        activationBits: 16,
        group_size: 32,
        trust_remote_code: true,
        scaleFormat: "e8m0",
        calibrated: true,
        tensors: [{ name: "w", weightShape: [32, 64], scaleShape: [32, 2], packedBytes: 1024, scaleBytes: 64 }],
      }),
      "trust_remote_code_forbidden",
    );
    expectErr(
      validateMacaqMxfp4Manifest({
        quant_method: "macaq_mxfp4",
        bits: 4,
        activationBits: 16,
        group_size: 32,
        trust_remote_code: false,
        scaleFormat: "e8m0",
        calibrated: true,
        tensors: [{ name: "w", weightShape: [32, 64], scaleShape: [32, 2], packedBytes: 1023, scaleBytes: 64 }],
      }),
      "macaq_tensor_byte_mismatch",
    );
  });

  it("evaluates Groot-19B-A3B, KQuant/OptiQ, and Ling-3.2-air RCO 2.75bpw fidelity disclosure & shell blocking", () => {
    const groot = expectOk(
      evaluateMixedPackAndRcoAdmission({ profile: "groot_19b_a3b", modelType: "qwen3_5_moe", mtpHeads: 1, effectiveBpw: 6.0 }),
    );
    assert.equal(groot.admission.fidelityTier, "high_fidelity");
    assert.equal(groot.admission.autonomousShellAllowed, true);

    const kquant = expectOk(evaluateMixedPackAndRcoAdmission({ profile: "kquant_optiq", quantFamily: "kquant", effectiveBpw: 4.5 }));
    assert.equal(kquant.admission.fidelityTier, "high_fidelity");

    const lingChat = expectOk(
      evaluateMixedPackAndRcoAdmission({
        profile: "ling_3_2_air_rco",
        modelType: "bailing_hybrid",
        architecture: "BailingMoeV3ForCausalLM",
        routedBits: 2,
        trunkBits: 8,
        effectiveBpw: 2.75,
        numHiddenLayers: 4,
        expert_swiglu_limit_list: [7.0, 7.0, 6.5, 6.5],
      }),
    );
    assert.equal(lingChat.admission.fidelityTier, "sub_3bit_lossy");
    assert.equal(lingChat.admission.requiresFidelityDisclosure, true);
    assert.equal(lingChat.admission.autonomousShellAllowed, false);

    expectErr(
      evaluateMixedPackAndRcoAdmission({
        profile: "ling_3_2_air_rco",
        modelType: "bailing_hybrid",
        architecture: "BailingMoeV3ForCausalLM",
        routedBits: 2,
        trunkBits: 8,
        effectiveBpw: 2.75,
        numHiddenLayers: 4,
        expert_swiglu_limit_list: [7.0, 7.0, 6.5, 6.5],
        requestedAutonomousShell: true,
      }),
      "sub3bit_autonomous_shell_blocked",
    );
    expectErr(
      evaluateMixedPackAndRcoAdmission({
        profile: "ling_3_2_air_rco",
        modelType: "bailing_hybrid",
        architecture: "BailingMoeV3ForCausalLM",
        routedBits: 2,
        trunkBits: 8,
        effectiveBpw: 2.75,
        numHiddenLayers: 4,
        expert_swiglu_limit_list: [7.0, -1, 6.5, 6.5],
      }),
      "invalid_swiglu_limit_list",
    );
  });

  it("parses, projects with Retina DPR + insets + scroll, and round-trips Holo4 [0,1000] WebClick coords within sub-pixel bounds", () => {
    const vp = {
      logicalWidth: 1512,
      logicalHeight: 982,
      devicePixelRatio: 2,
      insetLeft: 24,
      insetTop: 52,
      scrollX: 120,
      scrollY: 640,
    };

    const parsedTag = expectOk(parseHolo4WebClickPoint("<point>500, 250</point>"));
    assert.deepEqual(parsedTag.point, { x: 500, y: 250 });

    const proj = expectOk(projectHolo4PointToScreen(parsedTag.point, vp));
    assert.equal(proj.projected.contentX, 756);
    assert.equal(proj.projected.contentY, 245.5);
    assert.equal(proj.projected.logicalX, 780);
    assert.equal(proj.projected.logicalY, 297.5);
    assert.equal(proj.projected.documentX, 876);
    assert.equal(proj.projected.documentY, 885.5);
    assert.equal(proj.projected.physicalX, 1560);
    assert.equal(proj.projected.physicalY, 595);
    assert.equal(proj.projected.clickPixelX, 1560);
    assert.equal(proj.projected.clickPixelY, 595);

    const box = expectOk(projectHolo4BoxToScreen("[100, 200, 600, 800]", vp));
    assert.ok(Math.abs(box.logicalWidthPx - 756) < 1e-9);
    assert.ok(Math.abs(box.physicalWidthPx - 1512) < 1e-9);
    assert.ok(Math.abs(box.center.contentX - 0.35 * 1512) < 1e-9);

    // Round-trip across corners, arbitrary fractional coordinates, and 1x/2x/2.5x/3x DPR + document space
    for (const pt of [[0, 0], [1000, 1000], [333.3, 666.7], [12.5, 987.25]] as const) {
      for (const dpr of [1, 2, 2.5, 3]) {
        const rt = expectOk(verifyHolo4WebClickRoundTrip(pt, { ...vp, devicePixelRatio: dpr }, 0.5));
        assert.ok(rt.exactLogicalErrorPx <= 1e-9);
        assert.ok(rt.quantizedPhysicalErrorPx <= 0.5 + 1e-9);
      }
    }
    const docInv = expectOk(
      unprojectScreenPointToHolo4({ space: "document", x: proj.projected.documentX, y: proj.projected.documentY }, vp),
    );
    assert.ok(Math.abs(docInv.point.x - 500) < 1e-9);
    assert.ok(Math.abs(docInv.point.y - 250) < 1e-9);

    // Fail-closed negatives: NaN, Infinity, out-of-range, inverted box, zero-area box, out-of-viewport unproject
    expectErr(parseHolo4WebClickPoint([Number.NaN, 500]), "invalid_webclick_point");
    expectErr(parseHolo4WebClickPoint([Number.POSITIVE_INFINITY, 500]), "invalid_webclick_point");
    expectErr(parseHolo4WebClickPoint([-0.01, 500]), "invalid_webclick_point");
    expectErr(parseHolo4WebClickPoint([1000.01, 500]), "invalid_webclick_point");
    expectErr(parseHolo4WebClickPoint("not-a-coord"), "invalid_webclick_point");
    expectErr(parseHolo4WebClickBox([600, 100, 400, 200]), "inverted_webclick_box");
    expectErr(parseHolo4WebClickBox([100, 100, 100, 200], { requireNonEmptyArea: true }), "degenerate_webclick_box");
    expectErr(unprojectScreenPointToHolo4({ space: "logical", x: 10, y: 100 }, vp), "screen_point_outside_viewport");
  });
});
