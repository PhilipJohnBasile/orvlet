// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import MLXLMCommon
import Testing
@testable import OrvletEngine

/// The default MLX text prefill chunk (specs/orvlet-engine-emerging-engines.md,
/// "Adopted: 2048-token default prefill chunk").
@Suite struct EngineDefaultPrefillChunkTests {
  @Test func textLoadsDefaultToTheLargestAdmittedChunk() {
    #expect(NativeMLXEngine.defaultPrefillChunk(loader: .language, streamsExperts: false) == 2048)
    // The largest chunk memory-priced selection admits, so the default never exceeds its ceiling.
    #expect(NativeMLXPhasePricing.chunkCandidates(preferredChunk: NativeMLXEngine.defaultTextPrefillChunk).max() == 2048)
    #expect(NativeMLXEngine.defaultTextPrefillChunk > PrefillParameters.defaultStepSize)
  }

  @Test func visionAndStreamingLoadsKeepTheLibraryDefault() {
    #expect(NativeMLXEngine.defaultPrefillChunk(loader: .vision, streamsExperts: false) == nil)
    #expect(NativeMLXEngine.defaultPrefillChunk(loader: .language, streamsExperts: true) == nil)
  }
}
