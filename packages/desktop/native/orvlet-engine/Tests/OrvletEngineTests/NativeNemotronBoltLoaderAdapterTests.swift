// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 2146: the IQ2_XXS / NVFP4 block layouts and the loader adapter, proved with shaped
/// synthetic tensors. No checkpoint is read.
struct NativeNemotronBoltLoaderAdapterTests {
  private let pattern = "MMAEDM"

  private func configuration(_ overrides: [String: Any] = [:]) throws -> NativeNemotronBoltAdmission.Configuration {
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
    return try NativeNemotronBoltAdmission.Configuration.parse(object)
  }

  /// Shaped tensors whose byte counts obey the layouts: expert `gate_up_proj`/`down_proj` at
  /// IQ2_XXS, Mamba `in_proj`/`out_proj` at NVFP4, plus Q8_0 embeddings and BF16 norms.
  private func inventory() -> [NativeNemotronBoltLoaderAdapter.TensorDescriptor] {
    let expertShape = [8192, 4096]  // 33_554_432 weights → 131_072 IQ2_XXS blocks
    let expertWeights = UInt64(expertShape[0] * expertShape[1])
    let expertBytes = NativeNemotronBoltLayout.IQ2XXS.storedBytes(expertWeights)
    let mambaShape = [4096, 8192]  // 33_554_432 weights → 2_097_152 NVFP4 groups
    let mambaWeights = UInt64(mambaShape[0] * mambaShape[1])
    let mambaBytes = NativeNemotronBoltLayout.NVFP4.storedBytes(mambaWeights)
    var tensors: [NativeNemotronBoltLoaderAdapter.TensorDescriptor] = []
    for layer in [2, 3] {
      tensors.append(.init("model.layers.\(layer).mlp.experts.gate_up_proj", .iq2XXS, shape: expertShape, bytes: expertBytes))
      tensors.append(.init("model.layers.\(layer).mlp.experts.down_proj", .iq2XXS, shape: expertShape, bytes: expertBytes))
    }
    for layer in [0, 1, 5] {
      tensors.append(.init("model.layers.\(layer).mamba.in_proj", .nvfp4, shape: mambaShape, bytes: mambaBytes))
      tensors.append(.init("model.layers.\(layer).mamba.out_proj", .nvfp4, shape: mambaShape, bytes: mambaBytes))
    }
    tensors.append(.init("model.embed_tokens", .q8_0, shape: [131_072, 4096], bytes: 1_100_000_000))
    tensors.append(.init("lm_head", .q8_0, shape: [131_072, 4096], bytes: 1_100_000_000))
    for layer in 0 ..< 6 {
      tensors.append(.init("model.layers.\(layer).input_layernorm", .bf16, shape: [4096], bytes: 16_384))
    }
    return tensors
  }

  private var budget: NativeNemotronBoltAdmission.MemoryBudget {
    .init(physicalBytes: 64 << 30, reserveBytes: 8 << 30)
  }

  @Test func iq2XXSPricesTwoPointZeroSixTwoFiveBitsPerWeight() {
    #expect(NativeNemotronBoltLayout.IQ2XXS.bitsPerWeight == 2.0625)
    #expect(NativeNemotronBoltLayout.IQ2XXS.blocks(256) == 1)
    #expect(NativeNemotronBoltLayout.IQ2XXS.blocks(257) == 2)
    #expect(NativeNemotronBoltLayout.IQ2XXS.storedBytes(256) == 66)
    #expect(NativeNemotronBoltLayout.IQ2XXS.storedBytes(0) == 0)
  }

  @Test func nvfp4PricesFourPointFiveBitsPerWeight() {
    #expect(NativeNemotronBoltLayout.NVFP4.bitsPerWeight == 4.5)
    #expect(NativeNemotronBoltLayout.NVFP4.groups(16) == 1)
    #expect(NativeNemotronBoltLayout.NVFP4.groups(17) == 2)
    #expect(NativeNemotronBoltLayout.NVFP4.storedBytes(16) == 9)
    #expect(NativeNemotronBoltLayout.NVFP4.storedBytes(0) == 0)
  }

  @Test func aMisPricedExpertIsRefusedByItsShape() throws {
    let config = try configuration()
    var tensors = inventory()
    // The shape declares 33_554_432 weights, but the bytes are one block short.
    tensors[0] = .init(tensors[0].name, .iq2XXS, shape: tensors[0].shape, bytes: tensors[0].bytes - 66)
    do {
      _ = try NativeNemotronBoltLoaderAdapter.loadPlan(
        configuration: config, tensors: tensors, budget: budget,
        bandwidthBytesPerSecond: 546_000_000_000)
      Issue.record("an IQ2_XXS expert whose bytes disagree with its shape was admitted")
    } catch let failure as CoreFailure {
      #expect(failure.code == "invalid_model")
      #expect(failure.message.contains("IQ2_XXS"))
    } catch {
      Issue.record("unexpected error \(error)")
    }
  }

  @Test func aMisPricedMambaProjectionIsRefusedByItsShape() throws {
    let config = try configuration()
    var tensors = inventory()
    let mambaIndex = tensors.firstIndex { NativeNemotronBoltAdmission.role(of: $0.name) == .mamba }!
    tensors[mambaIndex] = .init(tensors[mambaIndex].name, .nvfp4, shape: tensors[mambaIndex].shape, bytes: tensors[mambaIndex].bytes - 9)
    do {
      _ = try NativeNemotronBoltLoaderAdapter.loadPlan(
        configuration: config, tensors: tensors, budget: budget,
        bandwidthBytesPerSecond: 546_000_000_000)
      Issue.record("an NVFP4 Mamba projection whose bytes disagree with its shape was admitted")
    } catch let failure as CoreFailure {
      #expect(failure.code == "invalid_model")
      #expect(failure.message.contains("NVFP4"))
    } catch {
      Issue.record("unexpected error \(error)")
    }
  }

  @Test func aShapedPackIsAdmittedWithBlockAccounting() throws {
    let config = try configuration()
    let tensors = inventory()
    let plan = try NativeNemotronBoltLoaderAdapter.loadPlan(
      configuration: config, tensors: tensors, budget: budget,
      bandwidthBytesPerSecond: 546_000_000_000, contextTokens: 8192)
    let perExpertWeights = UInt64(8192 * 4096)
    #expect(plan.expertWeights == 4 * perExpertWeights)
    #expect(plan.expertBlocks == 4 * NativeNemotronBoltLayout.IQ2XXS.blocks(perExpertWeights))
    let perMambaWeights = UInt64(4096 * 8192)
    #expect(plan.mambaWeights == 6 * perMambaWeights)
    #expect(plan.mambaGroups == 6 * NativeNemotronBoltLayout.NVFP4.groups(perMambaWeights))
    #expect(plan.admission.expertBytes == 4 * NativeNemotronBoltLayout.IQ2XXS.storedBytes(perExpertWeights))
    #expect(plan.admission.activeExpertBytesPerToken > 0)
    #expect(plan.admission.residentBytes < budget.usableBytes)
  }

  @Test func anUnpriceableShapeIsRefused() throws {
    let config = try configuration()
    var tensors = inventory()
    tensors[0] = .init(tensors[0].name, .iq2XXS, shape: [], bytes: 66)
    #expect(throws: CoreFailure.self) {
      try NativeNemotronBoltLoaderAdapter.loadPlan(
        configuration: config, tensors: tensors, budget: budget,
        bandwidthBytesPerSecond: 546_000_000_000)
    }
  }
}
