// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import Foundation
import XCTest
@testable import OrvletEngine

/// Pure generation bookkeeping tests; no trained-weight or native runtime acceptance.
final class NativeT5PolicyTests: XCTestCase {
  static func geometry() throws -> HF2000T5Geometry {
    try .init(json: ["model_type": "t5", "architectures": ["T5ForConditionalGeneration"],
      "is_encoder_decoder": true, "vocab_size": 8, "d_model": 8, "d_kv": 2,
      "d_ff": 16, "num_heads": 4, "num_layers": 1, "decoder_start_token_id": 0,
      "eos_token_id": 1, "pad_token_id": 0])
  }
  func testMinimumLengthBlocksEarlyEOS() throws {
    let policy = try NativeT5GenerationPolicy(json: ["min_length": 3, "max_length": 6], geometry: Self.geometry())
    let result = try NativeT5Generation.generate(policy: policy, vocabulary: 8, checkCancellation: {}) { _ in
      [-10, -0.1, -0.2, -4, -5, -6, -7, -8]
    }
    XCTAssertEqual(result.tokens, [0, 2, 2, 1])
    XCTAssertTrue(result.stoppedByEOS)
  }
  func testLengthBudgetEndsWithoutInventedEOS() throws {
    let policy = try NativeT5GenerationPolicy(json: ["min_length": 5, "max_length": 5], geometry: Self.geometry())
    let result = try NativeT5Generation.generate(policy: policy, vocabulary: 8, checkCancellation: {}) { _ in
      [-10, -0.1, -0.2, -4, -5, -6, -7, -8]
    }
    XCTAssertEqual(result.tokens, [0, 2, 2, 2, 2])
    XCTAssertFalse(result.stoppedByEOS)
  }
  func testOriginalDefaultResolvesToTwentyNewTokensWithoutChangingConfiguredPolicy() throws {
    let geometry = try Self.geometry()
    for generation: [String: Any] in [[:], ["max_length": 20]] {
      let configured = try NativeT5GenerationPolicy(json: generation, geometry: geometry)
      let resolved = try NativeT5GenerationPolicy.resolve(configuration: [:], generation: generation,
        task: nil, geometry: geometry)
      XCTAssertEqual(configured.maximumLength, 20)
      XCTAssertEqual(resolved.policy.maximumLength, 21)
      XCTAssertEqual(resolved.prefix, "")
      let result = try NativeT5Generation.generate(policy: resolved.policy, vocabulary: 8,
        checkCancellation: {}) { _ in [-10, -9, -0.1, -4, -5, -6, -7, -8] }
      XCTAssertEqual(result.tokens, [0] + Array(repeating: 2, count: 20))
      XCTAssertFalse(result.stoppedByEOS)
    }
  }
  func testOriginalTaskMaximumAndPrefixRemainIntact() throws {
    let geometry = try Self.geometry()
    for maximum in [20, 200, 300] {
      let configuration: [String: Any] = ["task_specific_params": ["original":
        ["prefix": "Original prefix: ", "max_length": maximum, "num_beams": 4]]]
      let resolved = try NativeT5GenerationPolicy.resolve(configuration: configuration,
        generation: [:], task: "original", geometry: geometry)
      XCTAssertEqual(resolved.policy.maximumLength, maximum == 20 ? 21 : maximum)
      XCTAssertEqual(resolved.policy.beams, 4)
      XCTAssertEqual(resolved.prefix, "Original prefix: ")
    }
  }
  func testDefaultLengthHonorsOnlyValidOriginalPositionLimits() throws {
    let geometry = try Self.geometry()
    for limit in [2, 19, 20, 21, 512, 65_536] {
      let resolved = try NativeT5GenerationPolicy.resolve(configuration: ["max_position_embeddings": limit],
        generation: [:], task: nil, geometry: geometry)
      XCTAssertEqual(resolved.policy.maximumLength, min(21, limit))
    }
    XCTAssertEqual(try NativeT5GenerationPolicy.resolve(configuration: ["max_position_embeddings": NSNull()],
      generation: [:], task: nil, geometry: geometry).policy.maximumLength, 21)
    XCTAssertEqual(try NativeT5GenerationPolicy.resolve(configuration: ["n_positions": 19],
      generation: [:], task: nil, geometry: geometry).policy.maximumLength, 21)
    for invalid: Any in [true, 20.5, 1, 65_537, "20", Double.infinity] {
      XCTAssertThrowsError(try NativeT5GenerationPolicy.resolve(configuration: ["max_position_embeddings": invalid],
        generation: [:], task: nil, geometry: geometry))
    }
    for invalid: Any in [true, 20.5, NSNull(), "20", Double.infinity] {
      XCTAssertThrowsError(try NativeT5GenerationPolicy.resolve(configuration: [:],
        generation: ["max_length": invalid], task: nil, geometry: geometry))
    }
    XCTAssertThrowsError(try NativeT5GenerationPolicy.resolve(configuration: ["max_position_embeddings": 2],
      generation: ["min_length": 3], task: nil, geometry: geometry))
  }
  func testBeamKeepsBestFinishedSequenceIncludingEOSLength() throws {
    let policy = try NativeT5GenerationPolicy(json: ["num_beams": 4, "early_stopping": true, "max_length": 8], geometry: Self.geometry())
    let result = try NativeT5Generation.generate(policy: policy, vocabulary: 8, checkCancellation: {}) { _ in
      [-10, -0.1, -3, -4, -5, -6, -7, -8]
    }
    XCTAssertEqual(result.tokens, [0, 1])
    XCTAssertEqual(result.score, -0.1, accuracy: 0.00001)
  }
  func testNGramUsesTheFullDecoderPrefix() {
    XCTAssertEqual(NativeT5Generation.bannedTokens(prefix: [0, 3, 4, 3], size: 2), [4])
    XCTAssertEqual(NativeT5Generation.bannedTokens(prefix: [0, 3, 4, 3, 4], size: 3), [3])
    XCTAssertEqual(NativeT5Generation.bannedTokens(prefix: [0, 3], size: 1), [0, 3])
    XCTAssertEqual(NativeT5Generation.bannedTokens(prefix: [0], size: 3), [])
  }
  func testCancellationAfterCallbackCannotReturnSuccess() throws {
    let policy = try NativeT5GenerationPolicy(json: [:], geometry: Self.geometry())
    var shouldCancel = false
    XCTAssertThrowsError(try NativeT5Generation.generate(policy: policy, vocabulary: 8,
      checkCancellation: { if shouldCancel { throw CancellationError() } }) { _ in
      shouldCancel = true
      return [-10, -0.1, -3, -4, -5, -6, -7, -8]
    }) { XCTAssertTrue($0 is CancellationError) }
  }
  func testAssistantScheduleRequiresTheExactNeutralString() throws {
    let geometry = try Self.geometry()
    for value: Any in [20, false, NSNull(), ["constant"], ["value": "constant"], "heuristic"] {
      XCTAssertThrowsError(try NativeT5GenerationPolicy(
        json: ["num_assistant_tokens_schedule": value], geometry: geometry))
    }
    XCTAssertEqual(try NativeT5GenerationPolicy(json: ["num_assistant_tokens_schedule": "constant"], geometry: geometry),
      try NativeT5GenerationPolicy(json: [:], geometry: geometry))
  }
  func testUnsupportedPoliciesAreRefusedBeforeCallback() throws {
    for policy: [String: Any] in [["do_sample": true], ["num_beams": 3], ["early_stopping": "never"],
      ["forced_eos_token_id": 1], ["stop_strings": ["end"]], ["max_new_tokens": 10],
      ["decoder_start_token_id": 2], ["min_length": true], ["length_penalty": Double.infinity]] {
      XCTAssertThrowsError(try NativeT5GenerationPolicy(json: policy, geometry: Self.geometry()))
    }
  }
}
