// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Row 2267 (specs/orvlet-engine-cache-and-reasoning.md, "Opt-in 8-bit key/value cache with
/// 32-value groups"): groups of 32 by default, a requestable 32/64/128 width, exact-enough
/// dequantization, off by default and a 64K needle record before a long-window model may use it.
@Suite(.serialized) struct Row2267Int8KVTests {
  init() { MetalLibraryAnchor.register }

  private static func geometry(headDim: Int, trained: Int = 262_144, fullLayers: Int = 16) -> KVCacheGeometry {
    KVCacheGeometry(layers: 64, fullAttentionLayers: fullLayers, stateLayers: 48,
      attentionHeads: 24, kvHeads: 4, headDim: headDim, trainedContextTokens: trained)
  }

  @Test func groupsOf32AreTheDefaultAndOnlyAValidatedRequestOverridesThem() {
    let wide = Self.geometry(headDim: 256)
    #expect(wide.quantizationGroupSize == 32)
    #expect(wide.quantizationGroup(requested: nil) == 32)
    #expect(wide.quantizationGroup(requested: 64) == 64)
    #expect(wide.quantizationGroup(requested: 128) == 128)
    #expect(wide.quantizationGroup(requested: 16) == nil, "an unsupported width is refused, never replaced")
    let narrow = Self.geometry(headDim: 96)
    #expect(narrow.quantizationGroupSize == 32, "96 is divisible by 32 but not 64")
    #expect(narrow.quantizationGroup(requested: 64) == nil, "a 64-wide group cannot divide a 96-wide head")
    let odd = Self.geometry(headDim: 72)
    #expect(odd.quantizationGroupSize == nil && !odd.supports(.int8), "72 divides none of 32, 64, 128")
  }

  @Test func theEightBitDefaultStaysOffAndLegacyProfilesStillDecode() throws {
    let fresh = NativeLoadProfile()
    #expect(fresh.kvPrecision == .float16 && fresh.kvGroupSize == nil, "the setting is off by default")
    let legacy = try JSONDecoder().decode(NativeLoadProfile.self, from: Data(#"{"kvPrecision":"int8"}"#.utf8))
    #expect(legacy.kvPrecision == .int8 && legacy.kvGroupSize == nil)
    let grouped = try JSONDecoder().decode(NativeLoadProfile.self,
      from: Data(#"{"kvPrecision":"int8","kvGroupSize":32}"#.utf8))
    #expect(grouped.kvGroupSize == 32)
    #expect(try JSONDecoder().decode(KVCachePrecision.self, from: Data(#""fp16""#.utf8)) == .float16)
  }

  @Test func theCostPricesTheGroupMetadataAndAGroupOf64IsCheaperThan32() {
    let wide = Self.geometry(headDim: 256)
    let full = wide.cost(.float16)
    let thirtyTwo = wide.cost(.int8)
    let sixtyFour = wide.cost(.int8, groupSize: 64)
    #expect(thirtyTwo.bytesPerToken < full.bytesPerToken)
    #expect(sixtyFour.bytesPerToken < thirtyTwo.bytesPerToken,
      "a coarser group carries fewer half scales and biases")
  }

  @Test func anEightBitGroupOf32RoundTripsWithinOneQuantizationStep() {
    let shape = [1, 2, 64, 128]
    let keys = (MLXRandom.normal(shape, key: MLXRandom.key(2267)) * 3).asType(.float32)
    let cache = QuantizedKVCache(groupSize: 32, bits: 8)
    let (quantizedKeys, _) = cache.updateQuantized(keys: keys, values: keys)
    let restored = dequantized(quantizedKeys.0, scales: quantizedKeys.1, biases: quantizedKeys.2,
      groupSize: 32, bits: 8)
    let error = abs(restored - keys)
    // MLX refines the affine scale so one edge of each 32-value group is exact; the other edge
    // can then sit up to one quantization step away, never more.
    let grouped = keys.reshaped([1, 2, 64, 4, 32])
    let lows = grouped.min(axis: -1), highs = grouped.max(axis: -1)
    let step = ((highs - lows) / 255).reshaped([1, 2, 64, 4, 1])
    let worst = error.reshaped([1, 2, 64, 4, 32]).max(axis: -1).reshaped([1, 2, 64, 4, 1])
    let overshoot = (worst - step).max()
    #expect(overshoot.item(Float.self) <= 1e-5, "codes stay inside one step")
    let rms = sqrt((error * error).mean()).item(Float.self)
    let scale = sqrt((keys * keys).mean()).item(Float.self)
    #expect(rms < 0.02 * scale, "relative RMS \(rms / scale) is under 2%")
  }

  @Test func theFusedQuantizedAttentionReadsGroupsOf32CloseToFullPrecision() {
    let queries = (MLXRandom.normal([1, 4, 4, 128], key: MLXRandom.key(2268)) * 0.5).asType(.float32)
    let keys = (MLXRandom.normal([1, 2, 64, 128], key: MLXRandom.key(2269)) * 0.5).asType(.float32)
    let values = (MLXRandom.normal([1, 2, 64, 128], key: MLXRandom.key(2270)) * 0.5).asType(.float32)
    let cache = QuantizedKVCache(groupSize: 32, bits: 8)
    let (quantizedKeys, quantizedValues) = cache.updateQuantized(keys: keys, values: values)
    let scale = 1 / Float(128).squareRoot()
    let fused = quantizedScaledDotProductAttention(
      queries: queries, quantizedKeys: quantizedKeys, quantizedValues: quantizedValues,
      scale: scale, mask: .none, groupSize: 32, bits: 8)
    let reference = MLXFast.scaledDotProductAttention(
      queries: queries, keys: keys, values: values, scale: scale, mask: .none)
    let difference = sqrt(((fused - reference) * (fused - reference)).mean()).item(Float.self)
    let magnitude = sqrt((reference * reference).mean()).item(Float.self)
    #expect(difference < 0.03 * magnitude,
      "fused int8 attention differs by \(difference / magnitude) of its RMS")
    #expect(fused.shape == reference.shape && fused.dtype == .float32)
  }

  @Test func longWindowModelsNeedARecordAndShortOnesNeverDo() {
    let long = Self.geometry(headDim: 256, trained: 262_144)
    let short = Self.geometry(headDim: 256, trained: 40_960)
    #expect(NativeInt8KVQualification.requiresNeedle(precision: .int8, geometry: long))
    #expect(!NativeInt8KVQualification.requiresNeedle(precision: .float16, geometry: long),
      "full precision is never gated")
    #expect(!NativeInt8KVQualification.requiresNeedle(precision: .int8, geometry: short),
      "a 40K model is not the long-context regime this admission covers")
    #expect(NativeInt8KVQualification.requiresNeedle(precision: .int8, geometry: nil) == false)
  }

  @Test func aRecordWrittenForOneCheckpointAndGroupDoesNotQualifyAnother() throws {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("row2267-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: folder) }
    let store = NativeInt8KVQualification.Store(directory: folder.path)
    #expect(!store.qualifies(model: "checkpoint-a", groupSize: 32))
    let pass = NativeInt8KVQualification.Record(model: "checkpoint-a", groupSize: 32,
      contextTokens: 70_000, needle: "481516", passedAt: Date())
    try store.record(pass)
    #expect(store.qualifies(model: "checkpoint-a", groupSize: 32))
    #expect(!store.qualifies(model: "checkpoint-a", groupSize: 64), "another group is not covered")
    #expect(!store.qualifies(model: "checkpoint-b", groupSize: 32), "another checkpoint is not covered")
    #expect(store.qualifies(model: "checkpoint-a", groupSize: 32, contextTokens: 131_072),
      "one 64K pass admits the long-context setting; growth past it is not re-qualified")
    try store.record(.init(model: "checkpoint-a", groupSize: 32, contextTokens: 66_000,
      needle: "481516", passedAt: Date()))
    #expect(store.records().filter { $0.model == "checkpoint-a" }.count == 1,
      "a later pass replaces the earlier record instead of growing the file")
    try Data("not json".utf8).write(to: folder.appendingPathComponent(NativeInt8KVQualification.fileName))
    #expect(store.records().isEmpty, "an unreadable record file is no qualification, not a crash")
    let noState = NativeInt8KVQualification.Store(directory: nil)
    #expect(!noState.qualifies(model: "checkpoint-a", groupSize: 32))
    #expect(throws: CoreFailure.self) {
      try noState.record(pass)
    }
  }
}
