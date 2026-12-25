// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Seat 3 pure-CPU hardening suite (strictly 0% GPU: zero Metal, MLXArray, CoreML, or MPS calls).
// Covers:
// - #3353: GGUF-to-MLX `model_type` alias normalization & converter metadata admission.
// - #3358 + FM #101: LayerFit mixed-precision `config.json` parsing + frozen-Q4 `shared_expert`
//   Apple10 `moe8e` guard & `6.5e-5` FP16 verify `half` min-normal RMS floor.
// - #3370: `MLX_METAL_RESIDENCY_REFRESH_INTERVAL_MS=1000` default helper & typed `invalid_tool_call`
//   finish-reason classifier.
// - #3421: `NativeWisp21Qwen2TargetModel` static `LoRAModel` conformance and nested
//   `<model_dir>/dflash2/` discovery on temp directories.

import Darwin
import Foundation
import MLXLMCommon
import Testing
@testable import OrvletEngine

@Suite(.serialized)
struct OrvletEnginePureCPUHardeningTests {

  // MARK: - #3353 GGUF-to-MLX Model-Type Alias Resolution

  @Test func row3353ModelTypeAliasResolutionAndConverterAdmission() throws {
    #expect(NativeModelTypeAliases.canonical("unlimited_ocr") == "unlimited-ocr")
    #expect(NativeModelTypeAliases.canonical("deepseek_v41_text") == "deepseek_v41")
    #expect(NativeModelTypeAliases.canonical("NemotronH_Nano_Omni_Reasoning_V3") == "nemotron_h_nano_omni")
    #expect(NativeModelTypeAliases.canonical("qwen3_moe") == "qwen3_moe")

    #expect(EngineGGUFToMLXCommand.modelTypeAliases["unlimited_ocr"] == "unlimited-ocr")
    #expect(EngineGGUFToMLXCommand.modelTypeAliases["deepseek_v41_text"] == "deepseek_v41")
    #expect(EngineGGUFToMLXCommand.modelTypeAliases["NemotronH_Nano_Omni_Reasoning_V3"] == "nemotron_h_nano_omni")

    for alias in ["unlimited_ocr", "deepseek_v41_text", "NemotronH_Nano_Omni_Reasoning_V3"] {
      #expect(EngineGGUFToMLXCommand.architectures.contains(alias))
      #expect(EngineGGUFToMLXCommand.ArchitectureProfile.lookup(alias) != nil)
    }

    // Existing legacy and row-3353 profiles remain intact.
    #expect(EngineGGUFToMLXCommand.mlxName("blk.2.attn_q.weight", architecture: "qwen3") == "model.layers.2.self_attn.q_proj.weight")
    #expect(EngineGGUFToMLXCommand.mlxName("blk.1.ffn_gate_exps.weight", architecture: "qwen35moe")
      == "language_model.model.layers.1.mlp.switch_mlp.gate_proj.weight")
    #expect(EngineGGUFToMLXCommand.mlxName("blk.0.attn_q_a.weight", architecture: "deepseek_v41_text")
      == "model.layers.0.self_attn.q_a_proj.weight")
    #expect(EngineGGUFToMLXCommand.mlxName("blk.0.ffn_gate_exps.weight", architecture: "unlimited_ocr")
      == "model.layers.0.mlp.switch_mlp.gate_proj.weight")
    #expect(EngineGGUFToMLXCommand.mlxName("blk.0.ssm_in.weight", architecture: "NemotronH_Nano_Omni_Reasoning_V3")
      == "backbone.layers.0.mixer.in_proj.weight")

    // Alias resolution carries no unverified loader/publication admission on its own.
    #expect(!NativeModelFamilies.registered("unlimited_ocr"))
    #expect(!NativeModelFamilies.registered("deepseek_v41_text"))
    #expect(!NativeModelFamilies.registered("NemotronH_Nano_Omni_Reasoning_V3"))
    let profile = try #require(EngineGGUFToMLXCommand.ArchitectureProfile.lookup("deepseek_v41_text"))
    #expect(throws: CoreFailure.self) {
      try profile.validatePublication([], configuration: [:])
    }
  }

  // MARK: - #3358 LayerFit Mixed-Precision & FM #101 Frozen-Q4 `shared_expert` Guard

  @Test func row3358LayerFitMixedPrecisionConfigParsingAndRefusals() throws {
    let validRoot: [String: Any] = [
      "model_type": "qwen3_6_moe",
      "quantization": [
        "bits": 4,
        "group_size": 64,
        "mode": "affine",
        "vision_tower": ["dtype": "bfloat16"],
        "mtp": ["bits": 8, "group_size": 64],
        "model.layers.0.self_attn": false,
        "model.layers.1.linear_attn": ["bits": 16],
      ] as [String: Any],
      "quantization_config": [
        "bits": 4,
        "group_size": 64,
      ] as [String: Any],
    ]
    let validBytes = try JSONSerialization.data(withJSONObject: validRoot)
    let verdict = Qwen38ServingGuards.inspectLayerFitMixedPrecisionConfig(validBytes)
    guard case .valid(let summary) = verdict else {
      Issue.record("Expected valid LayerFit mixed-precision summary, got \(verdict)")
      return
    }
    #expect(summary.trunkBits == 4)
    #expect(summary.trunkGroupSize == 64)
    #expect(summary.visionTowerFormat == "bf16")
    #expect(summary.mtpBits == 8)
    #expect(summary.mtpGroupSize == 64)
    #expect(summary.mtpOverrideKeys == ["mtp"])
    #expect(summary.bf16AttentionOrGDNKeys.count == 2)

    // Refuse 8-bit trunk (requires 4-bit trunk).
    let wrongTrunk: [String: Any] = [
      "quantization": [
        "bits": 8,
        "group_size": 64,
        "vision_tower": false,
        "mtp": ["bits": 8, "group_size": 64],
      ] as [String: Any],
    ]
    if case .invalid(let code, _) = Qwen38ServingGuards.inspectLayerFitMixedPrecisionConfig(wrongTrunk) {
      #expect(code == "invalid_layerfit_trunk_quantization")
    } else {
      Issue.record("Expected 8-bit trunk to be rejected by LayerFit mixed-precision inspector")
    }

    // Refuse quantized 4-bit vision_tower (requires BF16 vision_tower).
    let quantizedVision: [String: Any] = [
      "quantization": [
        "bits": 4,
        "group_size": 64,
        "vision_tower": ["bits": 4, "group_size": 64],
        "mtp": ["bits": 8, "group_size": 64],
      ] as [String: Any],
    ]
    if case .invalid(let code, _) = Qwen38ServingGuards.inspectLayerFitMixedPrecisionConfig(quantizedVision) {
      #expect(code == "invalid_layerfit_vision_tower_precision")
    } else {
      Issue.record("Expected quantized vision_tower to be rejected")
    }

    // Refuse 4-bit embedded mtp.* section (requires 8-bit embedded mtp.*).
    let lowBitMTP: [String: Any] = [
      "quantization": [
        "bits": 4,
        "group_size": 64,
        "vision_tower": false,
        "mtp.layers.0": ["bits": 4, "group_size": 64],
      ] as [String: Any],
    ]
    if case .invalid(let code, _) = Qwen38ServingGuards.inspectLayerFitMixedPrecisionConfig(lowBitMTP) {
      #expect(code == "invalid_layerfit_mtp_quantization")
    } else {
      Issue.record("Expected 4-bit mtp.* section to be rejected")
    }
  }

  @Test func fm101FrozenSharedExpertApple10MoE8EGuardAndHalfMinNormalRMSFloor() {
    #expect(Qwen38ServingGuards.fp16VerifyHalfMinNormalRMSFloor == 6.5e-5)

    // Admitted: Q4 routed + frozen-Q4 shared_expert + medianDeltaRMS == 6.5e-5 exact boundary.
    let exactBoundary = Qwen38ServingGuards.evaluateBF16AttnGDNFrozenSharedGuard(
      routedExpertFormat: "Q4",
      sharedExpertFormat: "Q4",
      medianDeltaRMS: 6.5e-5
    )
    #expect(exactBoundary.passed)
    #expect(exactBoundary.apple10MoE8EFastPathPreserved)
    #expect(!exactBoundary.downgradesApple10MoE8E)
    #expect(exactBoundary.meetsMedianDeltaRMSFloor)
    #expect(exactBoundary.warning == nil)

    // Flagged (FM #101): Q8 shared_expert while routed experts stay Q4 downgrades Apple10 moe8e (-20% tok/s).
    let promotedQ8Config: [String: Any] = [
      "quantization": [
        "bits": 4,
        "group_size": 64,
        "vision_tower": false,
        "mtp.fc": ["bits": 8, "group_size": 64],
        "model.layers.0.mlp.shared_expert": ["bits": 8, "group_size": 64],
      ] as [String: Any],
    ]
    guard case .valid(let summaryWithQ8Shared) = Qwen38ServingGuards.inspectLayerFitMixedPrecisionConfig(promotedQ8Config) else {
      Issue.record("Expected valid structural LayerFit summary before FM #101 evaluation")
      return
    }
    let fm101 = Qwen38ServingGuards.evaluateBF16AttnGDNFrozenSharedGuard(
      summary: summaryWithQ8Shared,
      medianDeltaRMS: 1.2e-4
    )
    #expect(!fm101.passed)
    #expect(fm101.downgradesApple10MoE8E)
    #expect(!fm101.apple10MoE8EFastPathPreserved)
    #expect(fm101.flags == ["fm101_shared_expert_q8_downgrades_apple10_moe8e"])
    #expect(fm101.warning?.contains("moe8e") == true)

    // Flagged: medianDeltaRMS below 6.5e-5 FP16 half min-normal floor.
    let belowFloor = Qwen38ServingGuards.evaluateBF16AttnGDNFrozenSharedGuard(
      routedExpertFormat: "Q4",
      sharedExpertFormat: "Q4",
      medianDeltaRMS: 6.49e-5
    )
    #expect(!belowFloor.passed)
    #expect(!belowFloor.meetsMedianDeltaRMSFloor)
    #expect(belowFloor.flags == ["median_delta_rms_below_fp16_half_min_normal_floor"])
  }

  // MARK: - #3370 Residency Refresh Default & Typed `invalid_tool_call` Finish Reason

  @Test func row3370ResidencyRefreshDefaultPreservesExplicitOverrides() {
    let key = OrvletEngineMain.residencyRefreshEnvironmentKey
    #expect(key == "MLX_METAL_RESIDENCY_REFRESH_INTERVAL_MS")
    #expect(OrvletEngineMain.defaultResidencyRefreshIntervalMs == "1000")
    #expect(OrvletEngineMain.resolvedResidencyRefreshIntervalMs(environment: [:]) == "1000")
    #expect(OrvletEngineMain.resolvedResidencyRefreshIntervalMs(environment: [key: "0"]) == "0")
    #expect(OrvletEngineMain.resolvedResidencyRefreshIntervalMs(environment: [key: "2500"]) == "2500")

    let previous = getenv(key).map { String(cString: $0) }
    defer {
      if let previous {
        _ = setenv(key, previous, 1)
      } else {
        _ = unsetenv(key)
      }
    }

    _ = unsetenv(key)
    #expect(OrvletEngineMain.configureDefaultResidencyRefreshEnvironment())
    let appliedDefault = getenv(key).map { String(cString: $0) }
    #expect(appliedDefault == "1000")

    _ = setenv(key, "0", 1)
    #expect(OrvletEngineMain.configureDefaultResidencyRefreshEnvironment())
    let preservedOverride = getenv(key).map { String(cString: $0) }
    #expect(preservedOverride == "0")
  }

  @Test func row3370InvalidToolCallFinishReasonClassifierPreservesValidToolCallsAndStop() {
    #expect(NativeAPIGeneration.classifyToolFinishReason(toolsDeclared: true, outcome: .valid) == .toolCalls)
    #expect(NativeAPIGeneration.classifyToolFinishReason(toolsDeclared: true, outcome: .none) == .stop)
    #expect(NativeAPIGeneration.classifyToolFinishReason(toolsDeclared: true, outcome: .none, reachedLengthLimit: true) == .length)
    #expect(NativeAPIGeneration.classifyToolFinishReason(toolsDeclared: true, outcome: .malformed) == .invalidToolCall)
    #expect(NativeAPIGeneration.classifyToolFinishReason(toolsDeclared: true, outcome: .truncated) == .invalidToolCall)
    #expect(NativeAPIGeneration.classifyToolFinishReason(toolsDeclared: false, outcome: .truncated) == .stop)

    let validCall = LocalToolCall(id: "call_1", name: "read_file", arguments: #"{"path":"Sources/App.swift"}"#)
    #expect(
      NativeAPIGeneration.classifyNativeToolTurnFinishReason(
        toolsDeclared: true,
        parsedCalls: [validCall],
        rawOutput: #"<tool_call>{"name":"read_file","arguments":{"path":"Sources/App.swift"}}</tool_call>"#
      ).rawValue == "tool_calls"
    )

    // Plain assistant answer with tools declared -> "stop".
    #expect(
      NativeAPIGeneration.classifyNativeToolTurnFinishReason(
        toolsDeclared: true,
        parsedCalls: [],
        rawOutput: "All checks passed cleanly."
      ).rawValue == "stop"
    )

    // Truncated unclosed `<tool_call>` block -> "invalid_tool_call".
    #expect(
      NativeAPIGeneration.classifyNativeToolTurnFinishReason(
        toolsDeclared: true,
        parsedCalls: [],
        rawOutput: #"<tool_call>{"name":"read_file","arguments":{"path":"Sources/"#,
        reachedLengthLimit: true
      ).rawValue == "invalid_tool_call"
    )

    // Malformed non-object JSON arguments -> "invalid_tool_call".
    let badArgsCall = LocalToolCall(id: "call_2", name: "read_file", arguments: "{truncated")
    #expect(
      NativeAPIGeneration.classifyNativeToolTurnFinishReason(
        toolsDeclared: true,
        parsedCalls: [badArgsCall]
      ).rawValue == "invalid_tool_call"
    )

    // Parser-rejected call -> "invalid_tool_call".
    #expect(
      NativeAPIGeneration.classifyNativeToolTurnFinishReason(
        toolsDeclared: true,
        parsedCalls: [],
        rejectedByParser: true
      ).rawValue == "invalid_tool_call"
    )
  }

  // MARK: - Nested draft model contracts

  @Test func row3421TargetLoRAModelConformance() throws {
    #expect(NativeNestedDraftContract.targetModelConformsToLoRAModel())

  }

  @Test func row3421NestedDFlash2DiscoveryAndPathTraversalRefusal() throws {
    let modelDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-nested-dflash2-" + UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: modelDir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: modelDir) }

    // Missing dflash2/ directory fails closed.
    #expect(throws: CoreFailure.self) {
      _ = try NativeNestedDraftContract.discoverNestedDFlash2(in: modelDir)
    }

    let dflashDir = modelDir.appendingPathComponent("dflash2", isDirectory: true)
    try FileManager.default.createDirectory(at: dflashDir, withIntermediateDirectories: true)
    let dflashConfig: [String: Any] = [
      "architectures": ["DFlash2DraftModel"],
      "model_type": "qwen3",
      "dflash_config": ["block_size": 8],
    ]
    let dflashConfigBytes = try JSONSerialization.data(withJSONObject: dflashConfig, options: [.sortedKeys])
    try dflashConfigBytes.write(to: dflashDir.appendingPathComponent("config.json"))

    let withoutReceipt = try NativeNestedDraftContract.discoverNestedDFlash2(in: modelDir, requireSpecReceipt: false)
    #expect(withoutReceipt.directory.lastPathComponent == "dflash2")
    #expect(!withoutReceipt.wispSpecReceiptVerified)

    #expect(throws: CoreFailure.self) {
      _ = try NativeNestedDraftContract.discoverNestedDFlash2(in: modelDir, requireSpecReceipt: true)
    }

    try Data(#"{"verified":true}"#.utf8).write(to: dflashDir.appendingPathComponent("wisp_spec_receipt.json"))
    let verified = try NativeNestedDraftContract.discoverNestedDFlash2(in: modelDir, requireSpecReceipt: true)
    #expect(verified.wispSpecReceiptVerified)

    // Path traversal subdirectory is refused fail-closed.
    #expect(NativeDFlashDraftConfiguration.discoverNestedPackage(in: modelDir, subdirectory: "../escape") == nil)
    #expect(throws: CoreFailure.self) {
      _ = try NativeNestedDraftContract.discoverNestedDFlash2(in: modelDir, subdirectory: "../escape")
    }
  }

}
