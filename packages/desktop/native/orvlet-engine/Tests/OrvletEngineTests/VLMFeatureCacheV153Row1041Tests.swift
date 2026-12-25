// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import Testing
@testable import OrvletEngine

/// The engine-owned projected image-feature LRU (specs/orvlet-engine-vlm-feature-cache-v153-row-1041.md).
/// CPU only and model-free; the real SmolVLM2 path is in VLMFeatureCacheRealModelV153Row1041Tests.
@Suite(.serialized) struct VLMFeatureCacheV153Row1041Tests {
  init() { MetalLibraryAnchor.register }

  /// A deterministic stand-in for vision tower plus connector that counts executions.
  final class Encoder: @unchecked Sendable {
    var runs = 0
    func callAsFunction(_ pixels: MLXArray, tokens: Int = 4) -> MLXArray {
      runs += 1
      return broadcast(pixels.flattened().sum().reshaped(1, 1, 1), to: [1, tokens, 8]).asType(.float32) + 0.5
    }
  }

  private func pixels(_ value: Float, _ shape: [Int] = [1, 2, 4, 4, 3]) -> MLXArray {
    MLXArray.ones(shape).asType(.float32) * value
  }

  @Test func repeatedContentComputesOnceAndReturnsIdenticalFeatures() {
    Device.withDefaultDevice(.cpu) {
      let cache = NativeVLMFeatureCache()
      let encoder = Encoder()
      let image = pixels(0.25)
      let cold = cache.features(pixels: image, context: "test", featureDType: .float32) { encoder(image) }
      // A separately built tensor with the same bytes is the same content.
      let again = pixels(0.25)
      let warm = cache.features(pixels: again, context: "test", featureDType: .float32) { encoder(again) }
      #expect(encoder.runs == 1)
      #expect(warm.shape == cold.shape && warm.dtype == cold.dtype)
      #expect(arrayEqual(warm, cold).item(Bool.self))
      let stats = cache.statistics
      #expect(stats.hits == 1 && stats.misses == 1 && stats.encoderRuns == 1 && stats.admissions == 1)
      #expect(stats.entries == 1 && stats.bytes == cold.nbytes)
    }
  }

  @Test func changedBytesShapeOrFeatureTypeMiss() {
    Device.withDefaultDevice(.cpu) {
      let cache = NativeVLMFeatureCache()
      let encoder = Encoder()
      let base = pixels(0.25)
      _ = cache.features(pixels: base, context: "test", featureDType: .float32) { encoder(base) }
      // One changed value (an in-place edit of the source image).
      var edited = pixels(0.25)
      edited[0, 0, 0, 0, 0] = MLXArray(Float(0.26))
      _ = cache.features(pixels: edited, context: "test", featureDType: .float32) { encoder(edited) }
      // Same bytes, different tiling.
      let retiled = pixels(0.25, [1, 4, 2, 4, 3])
      _ = cache.features(pixels: retiled, context: "test", featureDType: .float32) { encoder(retiled) }
      // Same pixels, different feature type.
      _ = cache.features(pixels: base, context: "test", featureDType: .float16) { encoder(base).asType(.float16) }
      // Same bytes but a different input dtype.
      let half = pixels(0.25).asType(.float16)
      _ = cache.features(pixels: half, context: "test", featureDType: .float32) { encoder(half) }
      #expect(encoder.runs == 5)
      #expect(cache.statistics.hits == 0 && cache.statistics.entries == 5)
    }
  }

  @Test func returnedFeaturesCannotRebindTheStoredValue() {
    Device.withDefaultDevice(.cpu) {
      let cache = NativeVLMFeatureCache()
      let encoder = Encoder()
      let image = pixels(1)
      var first = cache.features(pixels: image, context: "test", featureDType: .float32) { encoder(image) }
      let expected = first.sum().item(Float.self)
      first[0, 0, 0] = MLXArray(Float(-1000))
      var second = cache.features(pixels: image, context: "test", featureDType: .float32) { encoder(image) }
      #expect(second.sum().item(Float.self) == expected)
      second[0] = MLXArray.zeros([4, 8])
      let third = cache.features(pixels: image, context: "test", featureDType: .float32) { encoder(image) }
      #expect(third.sum().item(Float.self) == expected)
      #expect(encoder.runs == 1)
    }
  }

  @Test func leastRecentlyUsedEntryIsEvictedAtTheEntryBound() {
    Device.withDefaultDevice(.cpu) {
      let cache = NativeVLMFeatureCache(maximumEntries: 2)
      let encoder = Encoder()
      let a = pixels(1), b = pixels(2), c = pixels(3)
      _ = cache.features(pixels: a, context: "test", featureDType: .float32) { encoder(a) }
      _ = cache.features(pixels: b, context: "test", featureDType: .float32) { encoder(b) }
      _ = cache.features(pixels: a, context: "test", featureDType: .float32) { encoder(a) }  // a is now most recent
      _ = cache.features(pixels: c, context: "test", featureDType: .float32) { encoder(c) }  // evicts b
      #expect(cache.statistics.evictions == 1 && cache.statistics.entries == 2)
      _ = cache.features(pixels: a, context: "test", featureDType: .float32) { encoder(a) }
      #expect(encoder.runs == 3)
      _ = cache.features(pixels: b, context: "test", featureDType: .float32) { encoder(b) }
      #expect(encoder.runs == 4)
    }
  }

  @Test func byteBudgetEvictsAndOversizeResultsAreNotAdmitted() {
    Device.withDefaultDevice(.cpu) {
      // Each feature is 1 x 4 x 8 float32 = 128 bytes; the budget holds two.
      let cache = NativeVLMFeatureCache(maximumEntries: 20, maximumBytes: 300)
      let encoder = Encoder()
      for value in [1, 2, 3] as [Float] {
        let image = pixels(value)
        _ = cache.features(pixels: image, context: "test", featureDType: .float32) { encoder(image) }
      }
      #expect(cache.statistics.entries == 2 && cache.statistics.bytes == 256 && cache.statistics.evictions == 1)
      // 1 x 16 x 8 float32 = 512 bytes: larger than the whole budget, returned uncached.
      let large = pixels(9)
      let result = cache.features(pixels: large, context: "test", featureDType: .float32) { encoder(large, tokens: 16) }
      #expect(result.shape == [1, 16, 8])
      _ = cache.features(pixels: large, context: "test", featureDType: .float32) { encoder(large, tokens: 16) }
      #expect(cache.statistics.refusals == 2 && encoder.runs == 5)
      #expect(cache.statistics.entries == 2 && cache.statistics.bytes == 256)
    }
  }

  @Test func clearReleasesEveryEntryAndCachesAreInstanceScoped() {
    Device.withDefaultDevice(.cpu) {
      let first = NativeVLMFeatureCache(), second = NativeVLMFeatureCache()
      let encoder = Encoder()
      let image = pixels(4)
      _ = first.features(pixels: image, context: "test", featureDType: .float32) { encoder(image) }
      _ = second.features(pixels: image, context: "test", featureDType: .float32) { encoder(image) }
      #expect(encoder.runs == 2)
      first.clear()
      #expect(first.statistics.entries == 0 && first.statistics.bytes == 0 && first.statistics.clears == 1)
      #expect(second.statistics.entries == 1)
      _ = first.features(pixels: image, context: "test", featureDType: .float32) { encoder(image) }
      #expect(encoder.runs == 3)
    }
  }

  @Test func callSiteContextSeparatesEntriesAndPressureReleasesThem() {
    Device.withDefaultDevice(.cpu) {
      let cache = NativeVLMFeatureCache()
      let encoder = Encoder()
      let image = pixels(5)
      _ = cache.features(pixels: image, context: "glm5_next:1x4x4", featureDType: .float32) { encoder(image) }
      _ = cache.features(pixels: image, context: "glm5_next:1x2x8", featureDType: .float32) { encoder(image) }
      _ = cache.features(pixels: image, context: "glm5_next:1x4x4", featureDType: .float32) { encoder(image) }
      #expect(encoder.runs == 2 && cache.statistics.hits == 1)
      // A throwing computation propagates and admits nothing.
      #expect(throws: CoreFailure.self) {
        _ = try cache.features(pixels: pixels(6), context: "x", featureDType: .float32) {
          throw CoreFailure(code: "invalid_input", message: "bad grid")
        }
      }
      #expect(cache.statistics.entries == 2)
      #expect(!cache.relieve(memoryPressure: 0) && cache.statistics.entries == 2)
      #expect(cache.relieve(memoryPressure: 1) && cache.statistics.entries == 0 && cache.statistics.bytes == 0)
      #expect(!cache.relieve(memoryPressure: 2))
    }
  }

  @Test func multiArrayEntriesAreStoredAndCountedTogether() {
    Device.withDefaultDevice(.cpu) {
      let cache = NativeVLMFeatureCache()
      let encoder = Encoder()
      let image = pixels(7)
      func layers() -> [MLXArray] { [encoder(image), encoder(image, tokens: 2) * 2, encoder(image, tokens: 2) * 3] }
      let cold = cache.featureArrays(pixels: image, context: "qwen3_vl:1x4x4", featureDType: .float32) { layers() }
      let warm = cache.featureArrays(pixels: image, context: "qwen3_vl:1x4x4", featureDType: .float32) { layers() }
      #expect(encoder.runs == 3)  // one compute of three arrays
      #expect(warm.count == 3 && zip(warm, cold).allSatisfy { arrayEqual($0, $1).item(Bool.self) })
      #expect(cache.statistics.entries == 1 && cache.statistics.bytes == cold.reduce(0) { $0 + $1.nbytes })
    }
  }

  @Test func engineGuardTracksThePatchedRevision() {
    #expect(NativeVLMFeatureCache.revision == 3)
  }
}
