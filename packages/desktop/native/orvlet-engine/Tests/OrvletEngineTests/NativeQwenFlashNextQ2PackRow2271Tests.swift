// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 2271: Q2_0 expert decode, the 4-bit-dense + Q2_0-expert pack import and the 64 GB SSD
/// budget, proved with a synthetic 66.4 GB expert inventory. No Flash-Next shard is read.
struct NativeQwenFlashNextQ2PackRow2271Tests {
  private func configuration(_ overrides: [String: Any] = [:]) -> [String: Any] {
    var object: [String: Any] = [
      "model_type": "qwen4_exp", "num_hidden_layers": 60,
      "n_routed_experts": 512, "num_experts_per_tok": 8, "hidden_size": 5120,
    ]
    for (key, value) in overrides { object[key] = value }
    return object
  }

  private func entries() -> [NativeQwenFlashNextQ2Pack.Entry] {
    var list: [NativeQwenFlashNextQ2Pack.Entry] = []
    let densePerLayer: UInt64 = 200_000_000
    let expertPerLayer: UInt64 = 66_400_000_000 / 60
    for layer in 0 ..< 60 {
      list.append(.init("model.layers.\(layer).self_attn.q_proj", .affine4, bytes: densePerLayer / 2))
      list.append(.init("model.layers.\(layer).mlp.gate_proj", .affine4, bytes: densePerLayer / 2))
      list.append(.init("model.layers.\(layer).input_layernorm", .bf16, bytes: 8_192))
      list.append(.init("model.layers.\(layer).mlp.experts.gate_up_proj", .q2_0, bytes: expertPerLayer / 2))
      list.append(.init("model.layers.\(layer).mlp.experts.down_proj", .q2_0, bytes: expertPerLayer / 2))
    }
    list.append(.init("model.embed_tokens", .affine4, bytes: 2_000_000_000))
    list.append(.init("ngram.ple_table", .bf16, bytes: 25_000_000_000))
    return list
  }

  private func imported() throws -> NativeQwenFlashNextQ2Pack.Import {
    try NativeQwenFlashNextQ2Pack.validate(configuration: configuration(), entries: entries())
  }

  @Test func q2ZeroIsGgmlTypeFortyTwoWithSixtyFourWeightBlocks() {
    #expect(NativeQwenFlashNextQ2Pack.ggmlType == 42)
    #expect(NativeQwenFlashNextQ2Pack.weightsPerBlock == 64)
    #expect(NativeQwenFlashNextQ2Pack.blockBytes == 18)
    #expect(NativeQwenFlashNextQ2Pack.bitsPerWeight == 2.25)
  }

  @Test func aBlockDecodesAsCodeMinusOneTimesTheScale() throws {
    // Four 2-bit codes in MLX order: 0, 1, 2, 3 packed into one byte, least significant pair first.
    let values = try NativeQwenFlashNextQ2Pack.dequantizeBlock(
      codes: Array(repeating: 0xE4, count: 16), scale: 2)
    #expect(values.count == 64)
    for base in stride(from: 0, to: 64, by: 4) {
      #expect(values[base] == -2)
      #expect(values[base + 1] == 0)
      #expect(values[base + 2] == 2)
      #expect(values[base + 3] == 4)
    }
  }

  @Test func aBlockWithTheWrongCodeCountIsRefused() {
    #expect(throws: CoreFailure.self) {
      try NativeQwenFlashNextQ2Pack.dequantizeBlock(codes: [0xE4], scale: 1)
    }
  }

  @Test func aPackedBufferRoundTripsThroughFp16Scale() throws {
    var bytes: [UInt8] = [0x00, 0x40]  // FP16 2.0
    bytes += Array(repeating: 0xE4, count: 16)
    let values = try NativeQwenFlashNextQ2Pack.dequantize(Data(bytes), weights: 4)
    #expect(values == [-2, 0, 2, 4])
  }

  @Test func theSyntheticPackImportsWithItsFormats() throws {
    let imported = try imported()
    #expect(imported.denseBytes > 0)
    #expect(imported.expertBytes == 66_400_000_000 / 60 * 60)
    #expect(imported.ngramBytes == 25_000_000_000)
    #expect(imported.layerExpertBytes.count == 60)
    #expect(imported.experts == 512)
    #expect(imported.expertsPerToken == 8)
  }

  @Test func aFourBitExpertIsRefused() throws {
    var list = entries()
    guard let index = list.firstIndex(where: { NativeQwenFlashNextQ2Pack.isRoutedExpert($0.name) }) else {
      Issue.record("the fixture has no expert tensor")
      return
    }
    list[index] = .init(list[index].name, .affine4, bytes: list[index].bytes)
    #expect(throws: CoreFailure.self) {
      try NativeQwenFlashNextQ2Pack.validate(configuration: configuration(), entries: list)
    }
  }

  @Test func aPackWithoutTheNgramTableIsRefused() throws {
    let list = entries().filter { !$0.name.contains("ngram") }
    do {
      _ = try NativeQwenFlashNextQ2Pack.validate(configuration: configuration(), entries: list)
      Issue.record("a pack without its n-gram table was admitted")
    } catch let failure as CoreFailure {
      #expect(failure.message.contains("n-gram"))
    } catch {
      Issue.record("unexpected error \(error)")
    }
  }

  @Test func aNonFlashNextModelTypeIsRefused() {
    #expect(throws: CoreFailure.self) {
      try NativeQwenFlashNextQ2Pack.validate(
        configuration: configuration(["model_type": "qwen3"]), entries: entries())
    }
  }

  @Test func anExpertTensorWithoutALayerIsRefused() {
    let list = [NativeQwenFlashNextQ2Pack.Entry("experts.gate_up_proj", .q2_0, bytes: 1_000)]
      + [NativeQwenFlashNextQ2Pack.Entry("ngram.ple_table", .bf16, bytes: 1_000)]
    #expect(throws: CoreFailure.self) {
      try NativeQwenFlashNextQ2Pack.validate(configuration: configuration(), entries: list)
    }
  }

  @Test func aSixtyFourGigabyteMacStreamsTheExpertsWithinTheBudget() throws {
    let imported = try imported()
    let budget = NativeQwenFlashNextQ2Pack.Budget(
      physicalBytes: 64 << 30, reserveBytes: 8 << 30, kvBytes: 2 << 30,
      ssdBandwidthBytesPerSecond: 14_000_000_000)
    let cold = try NativeQwenFlashNextQ2Pack.plan(imported: imported, budget: budget, hitRate: 0)
    #expect(cold.fits)
    #expect(cold.expertSlots > 0)
    #expect(!NativeQwenFlashNextQ2Pack.meetsDecodeGate(cold))
    let warm = try NativeQwenFlashNextQ2Pack.plan(imported: imported, budget: budget, hitRate: 0.8)
    #expect(warm.fits)
    #expect(warm.streamedBytesPerToken < cold.streamedBytesPerToken)
    #expect(NativeQwenFlashNextQ2Pack.meetsDecodeGate(warm))
  }

  @Test func aMacThatCannotHoldTheDenseTrunkRefusesThePlan() throws {
    let imported = try imported()
    let plan = try NativeQwenFlashNextQ2Pack.plan(
      imported: imported,
      budget: .init(
        physicalBytes: 8 << 30, reserveBytes: 4 << 30, kvBytes: 1 << 30,
        ssdBandwidthBytesPerSecond: 14_000_000_000),
      hitRate: 1)
    #expect(!plan.fits)
    #expect(!NativeQwenFlashNextQ2Pack.meetsDecodeGate(plan))
    #expect(plan.reason.contains("dense trunk"))
  }
}
