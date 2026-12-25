// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

@Suite struct FlintGGUFServingProfileRow2173Tests {
  @Test func flintQ41UsesTheDocumentedSettings() throws {
    let profile = try #require(try FlintGGUFServingProfile.resolve(fileName: "flint-int4-q4_1.gguf", architecture: "flint", requestedSwaFull: false))
    #expect(profile.jinjaTemplate && profile.flashAttention && !profile.swaFull)
    #expect(profile.keyValueCacheType == "f16" && profile.batchTokens == 256 && profile.microBatchTokens == 128)
    #expect(profile.flags == ["--jinja", "--flash-attn", "on", "--cache-type-k", "f16", "--cache-type-v", "f16", "-b", "256", "-ub", "128"])
  }

  @Test func swaFullIsRefusedWithATypedError() {
    do {
      _ = try FlintGGUFServingProfile.resolve(fileName: "flint-int4-q4_1.gguf", architecture: nil, requestedSwaFull: true)
      Issue.record("--swa-full must be refused for Flint")
    } catch let failure as CoreFailure {
      #expect(failure.code == "swa_full_not_supported")
    } catch { Issue.record("wrong error \(error)") }
  }

  @Test func flintLoadAdoptsTheProfileWithoutOverridingChoices() throws {
    let flint = try #require(try FlintGGUFServingProfile.resolve(fileName: "flint-int4-q4_1.gguf", architecture: nil, requestedSwaFull: false))
    var profile = NativeLoadProfile()
    flint.apply(to: &profile)
    #expect(profile.flashAttention == .on)
    #expect(profile.prefillChunk == 256)

    var explicit = NativeLoadProfile()
    explicit.flashAttention = .off
    explicit.prefillChunk = 512
    flint.apply(to: &explicit)
    #expect(explicit.flashAttention == .off)
    #expect(explicit.prefillChunk == 512)
  }

  @Test func theLoadRequestCarriesTheSwaFullRefusal() throws {
    let params = try JSONDecoder().decode(EngineControl.Params.self, from: Data(#"{"swaFull":true}"#.utf8))
    #expect(try EngineControl.loadProfile(params).swaFull == true)
    #expect(try EngineControl.loadProfile(nil).swaFull == nil)
  }

  @Test func theGgufLoadCarriesTheDocumentedBatch() {
    var performance = NativeGGUFPerformance()
    performance.batchTokens = 256
    #expect(!performance.isDefault)
    #expect(performance.nativeOptions.batch_tokens == 256)
    #expect(NativeGGUFPerformance().nativeOptions.batch_tokens == 0)
  }

  @Test func otherModelsAreUntouched() throws {
    #expect(try FlintGGUFServingProfile.resolve(fileName: "Qwen3-1.7B-Q8_0.gguf", architecture: "qwen3", requestedSwaFull: true) == nil)
  }
}
