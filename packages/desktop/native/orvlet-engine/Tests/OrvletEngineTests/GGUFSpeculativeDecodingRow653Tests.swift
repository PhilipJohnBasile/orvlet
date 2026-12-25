// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CLabGGUF
import Foundation
import Testing
@testable import OrvletEngine

@Suite(.serialized) struct GGUFSpeculativeDecodingRow653Tests {
  @Test func localPairAndTokenBoundsAreExplicit() throws {
    let configuration = try NativeGGUFSpeculativeDraftV153Row653.configuration(
      targetIsGGUF: true, draftIsGGUF: true, targetIdentity: "target", draftIdentity: "draft",
      targetContextTokens: 4096, draftContextTokens: 8192,
      requestedTokens: nil, parallel: 1, contextShift: false)
    #expect(configuration.tokens == 3)
    #expect(throws: (any Error).self) {
      try NativeGGUFSpeculativeDraftV153Row653.configuration(
        targetIsGGUF: true, draftIsGGUF: true, targetIdentity: "target", draftIdentity: "draft",
        targetContextTokens: 4096, draftContextTokens: 8192,
        requestedTokens: 0, parallel: 1, contextShift: false)
    }
    #expect(throws: (any Error).self) {
      try NativeGGUFSpeculativeDraftV153Row653.configuration(
        targetIsGGUF: true, draftIsGGUF: true, targetIdentity: "target", draftIdentity: "draft",
        targetContextTokens: 4096, draftContextTokens: 8192,
        requestedTokens: 3, parallel: 2, contextShift: false)
    }
    #expect(throws: (any Error).self) {
      try NativeGGUFSpeculativeDraftV153Row653.configuration(
        targetIsGGUF: true, draftIsGGUF: true, targetIdentity: "target", draftIdentity: "target",
        targetContextTokens: 4096, draftContextTokens: 8192,
        requestedTokens: 3, parallel: 1, contextShift: false)
    }
    #expect(throws: (any Error).self) {
      try NativeGGUFSpeculativeDraftV153Row653.configuration(
        targetIsGGUF: true, draftIsGGUF: true, targetIdentity: "target", draftIdentity: "draft",
        targetContextTokens: 4096, draftContextTokens: 8192,
        requestedTokens: 3, parallel: 1, contextShift: true)
    }
    #expect(throws: (any Error).self) {
      try NativeGGUFSpeculativeDraftV153Row653.configuration(
        targetIsGGUF: true, draftIsGGUF: true, targetIdentity: "target", draftIdentity: "draft",
        targetContextTokens: 8192, draftContextTokens: 4096,
        requestedTokens: 3, parallel: 1, contextShift: false)
    }
  }

  @Test func proposalLimitLeavesRoomForCorrectionAndContext() {
    #expect(NativeGGUFSpeculativeDraftV153Row653.proposalLimit(
      configuredTokens: 3, remainingOutputAfterCurrentToken: 4, remainingContextTokens: 8) == 3)
    #expect(NativeGGUFSpeculativeDraftV153Row653.proposalLimit(
      configuredTokens: 8, remainingOutputAfterCurrentToken: 2, remainingContextTokens: 8) == 1)
    #expect(NativeGGUFSpeculativeDraftV153Row653.proposalLimit(
      configuredTokens: 8, remainingOutputAfterCurrentToken: 8, remainingContextTokens: 2) == 1)
    #expect(NativeGGUFSpeculativeDraftV153Row653.proposalLimit(
      configuredTokens: 3, remainingOutputAfterCurrentToken: 1, remainingContextTokens: 8) == 0)
  }

  @Test func acceptanceIsAggregateAndRejectsImpossibleCounts() throws {
    var acceptance = NativeGGUFSpeculativeDraftV153Row653.Acceptance()
    #expect(acceptance.ratio == nil)
    try acceptance.record(proposed: 3, accepted: 2)
    try acceptance.record(proposed: 2, accepted: 1)
    #expect(acceptance.accepted == 3)
    #expect(acceptance.proposed == 5)
    #expect(acceptance.ratio == 0.6)
    #expect(throws: (any Error).self) { try acceptance.record(proposed: 2, accepted: 3) }
  }

  @Test func draftModelModeNamesTheBridgeRequestAndItsLimit() throws {
    let mode = NativeGGUFSelfSpeculation.Mode.draftModel(id: "lmstudio/Qwen3-0.6B-GGUF", tokens: 5)
    #expect(mode.candidateLimit == 5)
    #expect(mode.method == "draft-model")
    let sampling = mode.sampling
    #expect(sampling["type"] as? String == "draft-model")
    #expect(sampling["max_tokens"] as? Int == 5)
    #expect(sampling.count == 2, "the bridge request carries only the strategy and its proposal count")
  }

  @Test func draftModelUsageReadsTheBridgeCountsAndFallbacks() throws {
    var usage = lab_gguf_usage()
    usage.spec_type = 5; usage.spec_fallback = 1
    usage.spec_rounds = 4; usage.spec_proposed = 12; usage.spec_accepted = 9
    usage.spec_target_calls = 5; usage.spec_verified_positions = 16; usage.spec_head_calls = 4
    usage.output_tokens = 14
    let read = try #require(NativeGGUFSelfSpeculation.Usage(usage))
    #expect(read.method == "draft-model")
    #expect(!read.fellBack && read.fallback == nil)
    let json = read.response.json
    #expect(json["method"] as? String == "draft-model")
    #expect(json["accepted_tokens"] as? Int == 9)
    #expect(json["rejected_tokens"] as? Int == 3)
    #expect(json["draft_model_calls"] as? Int == 4)
    #expect(json["fallback"] == nil)
    #expect(read.verification?.draftModelCallCount == 4)

    var mismatch = lab_gguf_usage()
    mismatch.spec_type = 0; mismatch.spec_fallback = 3; mismatch.output_tokens = 7
    let fellBack = try #require(NativeGGUFSelfSpeculation.Usage(mismatch))
    #expect(fellBack.method == nil && fellBack.fellBack && fellBack.fallback == .tokenizer)
    #expect(fellBack.response.json["fallback"] as? String == "tokenizer")
    #expect(fellBack.verification == nil)

    var shape = lab_gguf_usage()
    shape.spec_fallback = 2
    #expect(try #require(NativeGGUFSelfSpeculation.Usage(shape)).response.json["fallback"] as? String == "request_shape")
  }

  @Test func draftContextIsPricedFromTheDraftGeometry() throws {
    // Qwen3-0.6B: 28 layers x 8 KV heads x 128 x (K + V) x 2 bytes per token.
    let perToken: UInt64 = 28 * 8 * 128 * 2 * 2
    let bytes = try NativeGGUFSpeculativeDraftV153Row653.turnBytes(draftKVBytesPerToken: perToken, contextTokens: 4096)
    #expect(bytes == perToken * 4096 + (256 << 20))
    #expect(throws: (any Error).self) {
      try NativeGGUFSpeculativeDraftV153Row653.turnBytes(draftKVBytesPerToken: 0, contextTokens: 4096)
    }
    #expect(throws: (any Error).self) {
      try NativeGGUFSpeculativeDraftV153Row653.turnBytes(draftKVBytesPerToken: .max, contextTokens: 2)
    }
  }
}
