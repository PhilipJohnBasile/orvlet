// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 2146: the Nemotron 3.5 Bolt 74B-A9B IQ2_XXS expert / NVFP4 Mamba admission, proved with a
/// synthetic tensor inventory. No checkpoint is read.
struct NativeNemotronBoltRow2146Tests {
  /// A small Bolt-shaped pattern: two Mamba, one attention, two LatentMoE and one dense layer.
  private let pattern = "MMAEEM"

  private func configuration(_ overrides: [String: Any] = [:]) -> [String: Any] {
    var object: [String: Any] = [
      "model_type": "nemotron_h_omni",
      "architectures": ["NemotronHOmniForCausalLM"],
      "hidden_size": 4096, "num_hidden_layers": 6, "vocab_size": 131_072,
      "num_attention_heads": 32, "num_key_value_heads": 8, "head_dim": 128,
      "hybrid_override_pattern": pattern,
      "n_routed_experts": 128, "num_experts_per_tok": 8, "moe_intermediate_size": 1536,
      "shared_expert_intermediate_size": 0, "latent_moe_dim": 1024,
      "max_position_embeddings": 8192,
    ]
    for (key, value) in overrides { object[key] = value }
    return object
  }

  /// A 22 GB-class inventory: 128 experts × 2 expert layers × 3 projections at IQ2_XXS, four
  /// Mamba projections at NVFP4, Q8_0 embeddings and BF16 norms.
  private func inventory() -> [NativeNemotronBoltAdmission.Tensor] {
    var tensors: [NativeNemotronBoltAdmission.Tensor] = []
    let expertBytes: UInt64 = 22_000_000_000 / 2
    for layer in [3, 4] {
      tensors.append(.init("model.layers.\(layer).mlp.experts.gate_up_proj", .iq2XXS, bytes: expertBytes / 2))
      tensors.append(.init("model.layers.\(layer).mlp.experts.down_proj", .iq2XXS, bytes: expertBytes / 2))
    }
    for layer in [0, 1, 5] {
      tensors.append(.init("model.layers.\(layer).mamba.in_proj", .nvfp4, bytes: 900_000_000))
      tensors.append(.init("model.layers.\(layer).mamba.out_proj", .nvfp4, bytes: 450_000_000))
    }
    tensors.append(.init("model.embed_tokens", .q8_0, bytes: 1_100_000_000))
    tensors.append(.init("lm_head", .q8_0, bytes: 1_100_000_000))
    for layer in 0 ..< 6 {
      tensors.append(.init("model.layers.\(layer).input_layernorm", .bf16, bytes: 16_384))
    }
    return tensors
  }

  private var budget: NativeNemotronBoltAdmission.MemoryBudget {
    .init(physicalBytes: 64 << 30, reserveBytes: 8 << 30)
  }

  @Test func theSyntheticBoltPackIsAdmittedWithItsFormats() throws {
    let config = try NativeNemotronBoltAdmission.Configuration.parse(configuration())
    let plan = try NativeNemotronBoltAdmission.admit(
      configuration: config, tensors: inventory(), budget: budget,
      bandwidthBytesPerSecond: 546_000_000_000, contextTokens: 8192)
    #expect(plan.expertBytes == 22_000_000_000)
    #expect(plan.mambaBytes == 4_050_000_000)
    #expect(plan.activeExpertBytesPerToken > 0)
    #expect(plan.kvBytes == UInt64(1) * 8192 * UInt64(2 * 8 * 128) * 2)
    #expect(plan.residentBytes < budget.usableBytes)
  }

  @Test func iq2XXSWeighsTwoPointZeroSixTwoFiveBits() {
    #expect(NativeNemotronBoltAdmission.Quantization.iq2XXS.bitsPerWeight == 2.0625)
    #expect(NativeNemotronBoltAdmission.Quantization.nvfp4.bitsPerWeight == 4.5)
    #expect(NativeNemotronBoltAdmission.Quantization.q8_0.bitsPerWeight == 8.5)
  }

  @Test func aFourBitExpertIsRefusedByName() {
    var tensors = inventory()
    tensors[0] = .init(tensors[0].name, .nvfp4, bytes: tensors[0].bytes)
    #expect(throws: CoreFailure.self) {
      try NativeNemotronBoltAdmission.admit(
        configuration: NativeNemotronBoltAdmission.Configuration.parse(configuration()),
        tensors: tensors, budget: budget, bandwidthBytesPerSecond: 546_000_000_000)
    }
  }

  @Test func aBf16MambaProjectionIsRefused() {
    var tensors = inventory()
    tensors[4] = .init(tensors[4].name, .bf16, bytes: tensors[4].bytes)
    do {
      _ = try NativeNemotronBoltAdmission.admit(
        configuration: NativeNemotronBoltAdmission.Configuration.parse(configuration()),
        tensors: tensors, budget: budget, bandwidthBytesPerSecond: 546_000_000_000)
      Issue.record("an unquantized Mamba projection was admitted")
    } catch let failure as CoreFailure {
      #expect(failure.code == "invalid_model")
      #expect(failure.message.contains("NVFP4"))
    } catch {
      Issue.record("unexpected error \(error)")
    }
  }

  @Test func aPatternThatDisagreesWithTheLayerCountIsRefused() {
    do {
      _ = try NativeNemotronBoltAdmission.Configuration.parse(configuration([
        "hybrid_override_pattern": "MMAEE",
      ]))
      Issue.record("a short hybrid pattern was admitted")
    } catch let failure as CoreFailure {
      #expect(failure.message.contains("names 5 layers but num_hidden_layers is 6"))
    } catch {
      Issue.record("unexpected error \(error)")
    }
  }

  @Test func anUnknownPatternCharacterIsRefused() {
    #expect(throws: CoreFailure.self) {
      try NativeNemotronBoltAdmission.Configuration.parse(configuration([
        "hybrid_override_pattern": "MMAXDM",
      ]))
    }
  }

  @Test func aNonBoltModelTypeIsRefused() {
    #expect(throws: CoreFailure.self) {
      try NativeNemotronBoltAdmission.Configuration.parse(configuration([
        "model_type": "nemotron_h",
      ]))
    }
  }

  @Test func aNon128HeadDimensionIsRefused() {
    #expect(throws: CoreFailure.self) {
      try NativeNemotronBoltAdmission.Configuration.parse(configuration(["head_dim": 64]))
    }
  }

  @Test func huggingFaceStarAndDashRolesAreNormalised() throws {
    let config = try NativeNemotronBoltAdmission.Configuration.parse(configuration([
      "hybrid_override_pattern": "MM**E-",
    ]))
    #expect(config.mambaLayers == 2)
    #expect(config.attentionLayers == 2)
    #expect(config.expertLayers == 1)
    #expect(config.roles.count == 6)
  }

  @Test func theDecodeGateIsAStatementAboutActiveBytesAndBandwidth() throws {
    let config = try NativeNemotronBoltAdmission.Configuration.parse(configuration())
    let plan = try NativeNemotronBoltAdmission.admit(
      configuration: config, tensors: inventory(), budget: budget,
      bandwidthBytesPerSecond: 546_000_000_000, contextTokens: 4096)
    let requiredBandwidth = Double(plan.activeExpertBytesPerToken) * 100
    #expect(NativeNemotronBoltAdmission.meetsDecodeGate(plan) == (requiredBandwidth <= 546_000_000_000))
    let slow = try NativeNemotronBoltAdmission.admit(
      configuration: config, tensors: inventory(), budget: budget,
      bandwidthBytesPerSecond: requiredBandwidth / 2, contextTokens: 4096)
    #expect(!NativeNemotronBoltAdmission.meetsDecodeGate(slow))
  }

  @Test func aResidentSetBeyondTheBudgetIsRefused() throws {
    let config = try NativeNemotronBoltAdmission.Configuration.parse(configuration())
    do {
      _ = try NativeNemotronBoltAdmission.admit(
        configuration: config, tensors: inventory(),
        budget: .init(physicalBytes: 8 << 30, reserveBytes: 4 << 30),
        bandwidthBytesPerSecond: 546_000_000_000)
      Issue.record("a resident set larger than the Mac was admitted")
    } catch let failure as CoreFailure {
      #expect(failure.message.contains("resident set"))
    } catch {
      Issue.record("unexpected error \(error)")
    }
  }

  @Test func aPackWithoutRoutedExpertsIsRefused() throws {
    let config = try NativeNemotronBoltAdmission.Configuration.parse(configuration())
    let tensors = inventory().filter { NativeNemotronBoltAdmission.role(of: $0.name) != .routedExpert }
    #expect(throws: CoreFailure.self) {
      try NativeNemotronBoltAdmission.admit(
        configuration: config, tensors: tensors, budget: budget,
        bandwidthBytesPerSecond: 546_000_000_000)
    }
  }
}
