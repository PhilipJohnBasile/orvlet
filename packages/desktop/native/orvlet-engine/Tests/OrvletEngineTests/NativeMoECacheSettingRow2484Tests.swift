// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 2484: a user-sized device cache for a GGUF mixture of experts' routed experts
/// (specs/orvlet-engine-memory-mapped-weights-v153-row-1116.md, "User-sized expert device cache").
struct NativeMoECacheSettingRow2484Tests {
  private func geometry() -> NativeGGUFMoEGeometry {
    NativeGGUFMoEGeometry(
      architecture: "qwen3moe", expertCount: 8, expertUsedCount: 2, blockCount: 8, leadingDenseBlocks: 0,
      expertBytes: 4096, denseBytes: 8192, layerExpertBytes: Array(repeating: 512, count: 8))
  }

  private let margin = NativeGGUFExpertStreaming.turnMarginBytes

  @Test func theRequestRoundsDownToWholeLayersWithinOneLayerAndEveryExpert() throws {
    let g = geometry()
    let roomy = UInt64(1 << 40)
    func cached(_ request: UInt64) throws -> UInt64 {
      try NativeGGUFExpertStreaming.plan(geometry: g, requestedCacheBytes: request, budgetBytes: roomy, kvReserveBytes: 1024).deviceCacheBytes
    }
    #expect(try cached(1536 + 100) == 1536)
    #expect(try cached(512) == 512)
    #expect(try cached(1) == 512, "never below one whole layer")
    #expect(try cached(1 << 30) == g.expertBytes, "never above every routed expert")
  }

  @Test func theDenseWeightsTheRequestedCacheTheContextAndTheMarginMustFit() throws {
    let g = geometry()
    let need = g.denseBytes + 1024 + 1024 + margin
    let plan = try NativeGGUFExpertStreaming.plan(geometry: g, requestedCacheBytes: 1024, budgetBytes: need, kvReserveBytes: 1024)
    #expect(plan.deviceCacheBytes == 1024 && plan.streamedExpertBytes == g.expertBytes - 1024)
    do {
      _ = try NativeGGUFExpertStreaming.plan(geometry: g, requestedCacheBytes: 1024, budgetBytes: need - 1, kvReserveBytes: 1024)
      Issue.record("one byte short must be refused")
    } catch let failure as CoreFailure {
      #expect(failure.code == "resource_pressure")
      #expect(failure.message.contains("requested expert cache of 1024 bytes"))
    }
  }

  @Test func aDenseGGUFIsRefusedAsInvalidInput() {
    let dense = NativeGGUFMoEGeometry(
      architecture: "qwen3", expertCount: 0, expertUsedCount: 0, blockCount: 4, leadingDenseBlocks: 0,
      expertBytes: 0, denseBytes: 4096, layerExpertBytes: [0, 0, 0, 0])
    do {
      _ = try NativeGGUFExpertStreaming.plan(geometry: dense, requestedCacheBytes: 1 << 30, budgetBytes: 1 << 40, kvReserveBytes: 0)
      Issue.record("a dense GGUF has no experts to cache")
    } catch let failure as CoreFailure {
      #expect(failure.code == "invalid_input")
    } catch { Issue.record("unexpected \(error)") }
  }

  @Test func theSettingIsBoundedAndReachesThePerformanceControls() {
    #expect(NativeGGUFPerformance.moeCacheProblem(nil) == nil)
    #expect(NativeGGUFPerformance.moeCacheProblem(64 << 20) == nil)
    #expect(NativeGGUFPerformance.moeCacheProblem((64 << 20) - 1) != nil)
    #expect(NativeGGUFPerformance.moeCacheProblem((1 << 40) + 1) != nil)
    var profile = NativeLoadProfile()
    #expect(profile.ggufPerformance.isDefault)
    profile.moeCacheBytes = 4 << 30
    #expect(profile.ggufPerformance.moeCacheBytes == 4 << 30)
    #expect(!profile.ggufPerformance.isDefault, "a sized cache is a non-default GGUF load")
  }

  @Test func aSavedProfileKeepsTheSettingAndAnOlderOneDecodesWithoutIt() throws {
    var profile = NativeLoadProfile()
    profile.moeCacheBytes = 3 << 30
    let saved = try JSONEncoder().encode(profile)
    #expect(try JSONDecoder().decode(NativeLoadProfile.self, from: saved).moeCacheBytes == 3 << 30)
    let older = try JSONEncoder().encode(NativeLoadProfile())
    #expect(try JSONDecoder().decode(NativeLoadProfile.self, from: older).moeCacheBytes == nil)
  }
}
