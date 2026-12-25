// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 1723 (specs/orvlet-engine-mtp-speculation.md, "Plain fallback at long context").
struct NativeMTPPlainFallbackRow1723Tests {
  private func request(characters: Int) -> LocalInferenceRequest {
    LocalInferenceRequest(messages: [.init(role: .user, content: String(repeating: "a", count: characters))],
      tools: [], toolChoice: .none, parallelTools: false, temperature: 0)
  }

  @Test func shortPromptsKeepDraftingAndLongOnesFallBackByChipGeneration() {
    let m4Max = ChipProfile.make(brand: "Apple M4 Max", osMajor: 26)
    let a18Pro = ChipProfile.make(brand: "Apple A18 Pro", osMajor: 26)
    let m5Max = ChipProfile.make(brand: "Apple M5 Max", osMajor: 26)
    let m6Max = ChipProfile.make(brand: "Apple M6 Max", osMajor: 27)

    #expect(NativeMTPGeneration.effectivePlainFallbackPromptTokens(profile: m4Max) == 8192)
    #expect(NativeMTPGeneration.effectivePlainFallbackPromptTokens(profile: a18Pro) == 8192)
    #expect(NativeMTPGeneration.effectivePlainFallbackPromptTokens(profile: m5Max) == 32768)
    #expect(NativeMTPGeneration.effectivePlainFallbackPromptTokens(profile: m6Max) == 32768)

    // M1-M4 / A18 Pro keep the 8192 ceiling.
    #expect(!NativeMTPGeneration.prefersPlainDecoding(request(characters: 4_000), environment: [:], profile: m4Max))
    #expect(!NativeMTPGeneration.prefersPlainDecoding(request(characters: 4 * 8192), environment: [:], profile: m4Max))
    #expect(NativeMTPGeneration.prefersPlainDecoding(request(characters: 4 * 8192 + 8), environment: [:], profile: m4Max))
    #expect(NativeMTPGeneration.prefersPlainDecoding(request(characters: 4 * 8192 + 8), environment: [:], profile: a18Pro))

    // Apple M5 / M6 keep MTP active past 16K and fall back above 32768.
    #expect(!NativeMTPGeneration.prefersPlainDecoding(request(characters: 4 * 16_384), environment: [:], profile: m5Max))
    #expect(!NativeMTPGeneration.prefersPlainDecoding(request(characters: 4 * 32_768), environment: [:], profile: m5Max))
    #expect(NativeMTPGeneration.prefersPlainDecoding(request(characters: 4 * 32_768 + 8), environment: [:], profile: m5Max))
    #expect(!NativeMTPGeneration.prefersPlainDecoding(request(characters: 4 * 16_384), environment: [:], profile: m6Max))
    #expect(NativeMTPGeneration.prefersPlainDecoding(request(characters: 4 * 32_768 + 8), environment: [:], profile: m6Max))
  }

  @Test func environmentOverrideMovesOrDisablesTheLimit() {
    let m5Max = ChipProfile.make(brand: "Apple M5 Max", osMajor: 26)
    let long = request(characters: 200_000)
    #expect(!NativeMTPGeneration.prefersPlainDecoding(long, environment: ["ORVLET_MTP_MAX_PROMPT_TOKENS": "0"], profile: m5Max))
    #expect(!NativeMTPGeneration.prefersPlainDecoding(long, environment: ["ORVLET_MTP_MAX_PROMPT_TOKENS": "60000"], profile: m5Max))
    #expect(NativeMTPGeneration.prefersPlainDecoding(request(characters: 4_000),
      environment: ["ORVLET_MTP_MAX_PROMPT_TOKENS": "500"], profile: m5Max))
  }
}
