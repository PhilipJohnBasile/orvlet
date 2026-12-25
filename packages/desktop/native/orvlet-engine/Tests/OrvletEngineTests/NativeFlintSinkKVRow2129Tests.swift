// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// A quantized key/value cache setting is refused for Flint, whose attention sinks the generic quantized cache cannot
/// read (specs/orvlet-engine-flint-sink-kv-row-2129.md). The real-checkpoint load is opt-in:
/// `ORVLET_ENGINE_TEST_FLINT_FOLDER`.
@Suite(.serialized) struct NativeFlintSinkKVRow2129Tests {
  init() { MetalLibraryAnchor.register }

  @Test func geometryOffersNoQuantizedPrecisionForASinkModel() throws {
    let geometry = try KVCacheGeometry(config: NativeFlintLongContextRow2037Tests.flintConfig)
    #expect(geometry.refusesQuantizedKV == true && geometry.quantizationGroupSize == nil)
    #expect(geometry.supports(.float16) && !geometry.supports(.int8) && !geometry.supports(.int4))
    #expect(geometry.smallerPrecision(than: .float16) == nil)
  }

  @Test(.enabled(if: NativeFlintLongContextRow2037Tests.folder != nil), .flintCheckpoint)
  func loadingTheRealCheckpointWithAQuantizedCacheIsRefusedAndFullPrecisionLoads() async throws {
    let folder = try #require(NativeFlintLongContextRow2037Tests.folder)
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.libraryFolders = [EngineLibraryFolder(id: "flint", path: folder)]
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let entry = try #require(await host.models(refresh: true).first { $0.kind == "chat" })
    for precision in [KVCachePrecision.int8, .int4] {
      var profile = NativeLoadProfile()
      profile.kvPrecision = precision
      do {
        _ = try await host.load(entry.id, profile: profile)
        Issue.record("\(precision) must be refused")
      } catch let failure as CoreFailure {
        #expect(failure.code == "unavailable_capability")
        #expect(failure.message.contains("attention sinks"), "\(failure.message)")
      }
    }
    let loaded = try await host.load(entry.id, profile: NativeLoadProfile())
    #expect(loaded.model != nil)
  }
}
