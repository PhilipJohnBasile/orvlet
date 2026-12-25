// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 2271 (specs/qwen-flash-next-q2-bank-row-2271.md): exact Q2_0 decoding, the hybrid pack
// admission, and the working set priced by ModelFit / KVCacheGeometry. No shards and no GPU.

import Foundation
import Testing
@testable import OrvletEngine

@Suite struct NativeQwenFlashNextQ2BankRow2271Tests {
  private func configuration(_ overrides: [String: Any] = [:]) -> [String: Any] {
    var object: [String: Any] = [
      "model_type": "qwen4_exp", "num_hidden_layers": 4,
      "n_routed_experts": 8, "num_experts_per_tok": 2, "hidden_size": 64,
    ]
    for (key, value) in overrides { object[key] = value }
    return object
  }

  private func entries() -> [NativeQwenFlashNextQ2Pack.Entry] {
    var list: [NativeQwenFlashNextQ2Pack.Entry] = []
    for layer in 0..<4 {
      list.append(.init("model.layers.\(layer).self_attn.q_proj", .affine4, bytes: 1_000))
      list.append(.init("model.layers.\(layer).mlp.gate_proj", .affine4, bytes: 1_000))
      list.append(.init("model.layers.\(layer).input_layernorm", .bf16, bytes: 64))
      list.append(.init("model.layers.\(layer).mlp.experts.gate_up_proj", .q2_0, bytes: 5_000))
      list.append(.init("model.layers.\(layer).mlp.experts.down_proj", .q2_0, bytes: 5_000))
    }
    list.append(.init("ngram.ple_table", .bf16, bytes: 10_000))
    return list
  }

  private func admitted() throws -> NativeQwenFlashNextHybridAdmission.Pack {
    try NativeQwenFlashNextHybridAdmission.admit(configuration: configuration(), entries: entries())
  }

  private func geometry() -> KVCacheGeometry {
    KVCacheGeometry(
      layers: 4, fullAttentionLayers: 4, attentionHeads: 2, kvHeads: 2,
      headDim: 8, hiddenSize: 64, trainedContextTokens: 1_024)
  }

  /// One 18-byte Q2_0 block: little-endian FP16 scale then sixteen code bytes.
  private func block(scale: Float, code: UInt8 = 0xE4) -> Data {
    var bytes = [UInt8]()
    let bits = Float16(scale).bitPattern
    bytes.append(UInt8(bits & 0x00FF))
    bytes.append(UInt8((bits >> 8) & 0x00FF))
    bytes += Array(repeating: code, count: 16)
    return Data(bytes)
  }

  @Test func aQ2ZeroBlockDecodesExactlyInMlxOrder() throws {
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

  @Test func theBankDecodesTwoRowsAndMultipliesExactly() throws {
    var data = block(scale: 0.5)
    data.append(block(scale: -1))
    let matrix = try NativeQ2ZeroMatrix.read(rows: 2, columns: 64, data: data)
    let decoded = try matrix.dequantized()
    #expect(decoded.count == 128)
    #expect(decoded[0] == -0.5)
    #expect(decoded[1] == 0)
    #expect(decoded[64] == 1)
    let vector = (0..<64).map { Float($0) / 64 }
    let product = try matrix.matvec(vector)
    let reference = [0, 1].map { row -> Float in
      var sum: Float = 0
      for column in 0..<64 {
        sum += decoded[row * 64 + column] * vector[column]
      }
      return sum
    }
    #expect(product.map(\.bitPattern) == reference.map(\.bitPattern))
  }

  @Test func aBankWithTheWrongBufferOrVectorWidthRefuses() throws {
    #expect(throws: CoreFailure.self) {
      try NativeQ2ZeroMatrix.read(rows: 1, columns: 64, data: Data(repeating: 0, count: 17))
    }
    let matrix = try NativeQ2ZeroMatrix.read(rows: 1, columns: 64, data: block(scale: 1))
    #expect(throws: CoreFailure.self) {
      _ = try matrix.matvec([1, 2, 3])
    }
  }

  @Test func theHybridPackAdmitsFourBitDenseAndQ2ZeroExperts() throws {
    let pack = try admitted()
    #expect(pack.dense4BitTensors == 8)
    #expect(pack.denseHighPrecisionTensors == 4)
    #expect(pack.expertTensors == 8)
    #expect(pack.ngramTensors == 1)
    #expect(pack.imported.experts == 8)
    #expect(pack.imported.expertsPerToken == 2)
    #expect(pack.imported.expertBytes == 40_000)
  }

  @Test func aHybridPackWithoutAFourBitDenseTrunkIsRefused() {
    let list = entries().map { entry -> NativeQwenFlashNextQ2Pack.Entry in
      entry.format == .affine4 ? .init(entry.name, .bf16, bytes: entry.bytes) : entry
    }
    #expect(throws: CoreFailure.self) {
      try NativeQwenFlashNextHybridAdmission.admit(configuration: configuration(), entries: list)
    }
  }

  @Test func theWorkingSetUsesTheSharedKVCacheGeometry() throws {
    let pack = try admitted()
    let geometry = geometry()
    let budget = NativeMemoryBudget(physical: 8 << 30, recommended: 8 << 30)
    let plan = try NativeQwenFlashNextWorkingSet.plan(
      pack: pack, geometry: geometry, contextTokens: 128, budget: budget,
      ssdBandwidthBytesPerSecond: 14_000_000_000, hitRate: 0)
    let expectedKV = try geometry.cost(.float16).bytes(tokens: 128)
    #expect(plan.kvBytes == expectedKV)
    #expect(plan.usableBytes == budget.usableBytes)
    #expect(plan.ngramBytes == 10_000)
    #expect(plan.fits)
    #expect(plan.expertSlots > 0)
    #expect(plan.requiredBytes <= plan.usableBytes)
    #expect(plan.streamedBytesPerToken == pack.imported.activeExpertBytesPerToken)
  }

  @Test func aBudgetThatCannotHoldTheDenseTrunkIsRefused() throws {
    var big = entries()
    big = big.map { entry -> NativeQwenFlashNextQ2Pack.Entry in
      guard entry.name.contains("q_proj") else { return entry }
      return .init(entry.name, .affine4, bytes: 512 << 20)
    }
    let pack = try NativeQwenFlashNextHybridAdmission.admit(configuration: configuration(), entries: big)
    let budget = NativeMemoryBudget(physical: 8 << 30, recommended: 8 << 30)
    let plan = try NativeQwenFlashNextWorkingSet.plan(
      pack: pack, geometry: geometry(), contextTokens: 128, budget: budget)
    #expect(!plan.fits)
    #expect(plan.expertSlots == 0)
    #expect(plan.requiredBytes > plan.usableBytes)
    #expect(plan.reason.contains("dense trunk"))
    #expect(throws: NativeQwenFlashNextWorkingSet.WorkingSetError.overBudget(
      required: plan.requiredBytes, usable: plan.usableBytes)) {
      _ = try NativeQwenFlashNextWorkingSet.admit(
        pack: pack, geometry: geometry(), contextTokens: 128, budget: budget)
    }
  }

  @Test func aWarmRoutingHitRateClearsTheDecodeGate() throws {
    let pack = try admitted()
    let budget = NativeMemoryBudget(physical: 8 << 30, recommended: 8 << 30)
    let cold = try NativeQwenFlashNextWorkingSet.plan(
      pack: pack, geometry: geometry(), contextTokens: 128, budget: budget,
      ssdBandwidthBytesPerSecond: 100_000, hitRate: 0)
    let warm = try NativeQwenFlashNextWorkingSet.plan(
      pack: pack, geometry: geometry(), contextTokens: 128, budget: budget,
      ssdBandwidthBytesPerSecond: 100_000, hitRate: 0.8)
    #expect(warm.streamedBytesPerToken < cold.streamedBytesPerToken)
    #expect(warm.meetsDecodeGate)
    #expect(!cold.meetsDecodeGate)
  }
}
