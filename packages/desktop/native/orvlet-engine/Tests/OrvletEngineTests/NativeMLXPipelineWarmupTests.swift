// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import MLXLMCommon
import Testing
@testable import OrvletEngine

private struct WarmupProbeTokenizer: Tokenizer {
  let pieces: [Int]
  func encode(text: String, addSpecialTokens: Bool) -> [Int] { pieces }
  func decode(tokenIds: [Int], skipSpecialTokens: Bool) -> String { "" }
  func convertTokenToId(_ token: String) -> Int? { nil }
  func convertIdToToken(_ id: Int) -> String? { nil }
  var bosToken: String? { nil }
  var eosToken: String? { nil }
  var unknownToken: String? { nil }
  func applyChatTemplate(messages: [[String: any Sendable]], tools: [[String: any Sendable]]?,
    additionalContext: [String: any Sendable]?) throws -> [Int] { [] }
}

/// Load-time pipeline warm inputs (specs/orvlet-engine-metal-pipeline-archives-v153-row-1208.md).
@Suite struct NativeMLXPipelineWarmupTests {
  @Test func warmPromptsCoverUnalignedAndAlignedLengths() {
    #expect(NativeMLXPipelineWarmup.promptLengths.contains { $0 % 32 != 0 })
    #expect(NativeMLXPipelineWarmup.promptLengths.contains { $0 % 64 == 0 })
    #expect(NativeMLXPipelineWarmup.decodeTokens > 0)
  }

  @Test func warmTokensRepeatOrdinaryTextToTheExactLength() {
    let tokenizer = WarmupProbeTokenizer(pieces: [5, 6, 7])
    #expect(NativeMLXPipelineWarmup.tokens(length: 7, tokenizer: tokenizer) == [5, 6, 7, 5, 6, 7, 5])
    #expect(NativeMLXPipelineWarmup.tokens(length: 64, tokenizer: tokenizer)?.count == 64)
    #expect(NativeMLXPipelineWarmup.tokens(length: 4, tokenizer: WarmupProbeTokenizer(pieces: [])) == nil)
    #expect(NativeMLXPipelineWarmup.tokens(length: 0, tokenizer: tokenizer) == nil)
  }

  @Test func onlyAnExplicitZeroDisablesTheWarm() {
    #expect(NativeMLXPipelineWarmup.enabled([:]))
    #expect(NativeMLXPipelineWarmup.enabled(["ORVLET_ENGINE_PIPELINE_WARMUP": "1"]))
    #expect(!NativeMLXPipelineWarmup.enabled(["ORVLET_ENGINE_PIPELINE_WARMUP": "0"]))
  }
}
