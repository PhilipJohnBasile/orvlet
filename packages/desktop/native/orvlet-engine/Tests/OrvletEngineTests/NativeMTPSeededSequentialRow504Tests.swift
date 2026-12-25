// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// Row 504, seeded-sequential verification (specs/orvlet-engine-mtp-speculation.md,
/// "Seeded-sequential verification"). A request carrying a seed verifies its MTP candidates with
/// single-token target forwards on the main cache, so every sampled logit row is the one ordinary
/// decoding computes and seeded output is token-for-token identical to plain decoding of the same
/// seed. Unseeded requests keep the one batched verify forward per round.
private enum SeededFixture {
  static let promptTokens: [Int32] = [5, 11, 60, 2, 33, 19]

  static func configuration(mtpLayers: Int = 0) throws -> Qwen35TextConfiguration {
    let json = """
      {"model_type":"qwen3_5_text","hidden_size":64,"num_hidden_layers":8,"intermediate_size":128,
       "num_attention_heads":2,"num_key_value_heads":1,"head_dim":32,"linear_num_value_heads":2,
       "linear_num_key_heads":2,"linear_key_head_dim":32,"linear_value_head_dim":32,
       "linear_conv_kernel_dim":4,"rms_norm_eps":1e-6,"vocab_size":96,"rope_theta":10000,
       "partial_rotary_factor":0.25,"max_position_embeddings":4096,"tie_word_embeddings":false,
       "full_attention_interval":4,"mtp_num_hidden_layers":\(mtpLayers)}
      """
    return try JSONDecoder().decode(Qwen35TextConfiguration.self, from: Data(json.utf8))
  }

  static func model(seed: UInt64 = 1504) throws -> Qwen35TextModel {
    MLXRandom.seed(seed)
    let model = Qwen35TextModel(try configuration())
    model.update(parameters: model.parameters().mapValues { $0.asType(.bfloat16) })
    eval(model.parameters())
    return model
  }

  static func head(seed: UInt64) throws -> Qwen35MTPDraftModel {
    MLXRandom.seed(seed)
    let head = Qwen35MTPDraftModel(try configuration(mtpLayers: 1))
    head.update(parameters: head.parameters().mapValues { $0.asType(.bfloat16) })
    eval(head.parameters())
    return head
  }

  static func ordinaryTokens(_ model: Qwen35TextModel, parameters: GenerateParameters) throws -> [Int] {
    var iterator = try TokenIterator(
      input: LMInput(tokens: MLXArray(promptTokens)), model: model,
      cache: model.newCache(parameters: parameters), parameters: parameters)
    var tokens: [Int] = []
    while let token = iterator.next() { tokens.append(token) }
    return tokens
  }

  static func mtpTokens(_ model: Qwen35TextModel, drafter: any MTPDrafterModel, depth: Int,
    parameters: GenerateParameters) throws -> (tokens: [Int], iterator: MTPSpeculativeTokenIterator) {
    var iterator = try MTPSpeculativeTokenIterator(
      input: LMInput(tokens: MLXArray(promptTokens)), mainModel: model, drafter: drafter,
      mainCache: model.newCache(parameters: parameters), parameters: parameters, blockSize: depth + 1)
    var tokens: [Int] = []
    while let token = iterator.next() { tokens.append(token) }
    return (tokens, iterator)
  }
}

/// Proposes a known continuation, corrupted at chosen absolute positions, so a round can accept
/// every candidate, a prefix of them, or none.
private final class SeededScriptedHead: Module, MTPDrafterModel {
  let reference: [Int]
  let corrupt: @Sendable (Int) -> Bool

  init(reference: [Int], corrupt: @escaping @Sendable (Int) -> Bool) {
    self.reference = reference
    self.corrupt = corrupt
    super.init()
  }

  var requiresSharedTargetKV: Bool { false }

  func draftBlock(target: any LanguageModel, lastToken: MLXArray, lastHidden: MLXArray,
    sharedKV: [String: (MLXArray, MLXArray)], positionDeltas: MLXArray?, queryOffset: Int,
    blockSize: Int, sampler: any LogitSampler) -> MLXArray {
    let proposals = (1 ..< blockSize).map { step -> Int32 in
      let index = queryOffset + step - SeededFixture.promptTokens.count
      let truth = index < reference.count ? reference[index] : 0
      return Int32(corrupt(queryOffset + step) ? (truth + 1) % 96 : truth)
    }
    return MLXArray(proposals, [1, blockSize - 1])
  }
}

@Suite(.serialized)
struct NativeMTPSeededSequentialRow504Tests {
  @Test func thePinnedIteratorCarriesTheSeededSequentialPatch() {
    #expect(MTPSpeculativeTokenIterator.orvletSeededSequentialVerifyRevision == 1)
  }

  /// Every accept/reject pattern at depths 1-3, sampled and seeded: identical to plain decoding,
  /// and the telemetry shows one target forward per position it verified (accepted + 1 per round).
  @Test func seededSampledRoundsVerifySequentiallyAndMatchPlainDecoding() throws {
    MetalLibraryAnchor.register
    let model = try SeededFixture.model()
    let patterns: [(String, @Sendable (Int) -> Bool)] = [
      ("all accepted", { _ in false }),
      ("all rejected", { _ in true }),
      ("every third", { $0 % 3 == 0 }),
      ("sparse", { ($0 * 7) % 11 < 3 }),
    ]
    for seed in [UInt64(3), 504] {
      let parameters = GenerateParameters(maxTokens: 40, temperature: 0.9, topP: 0.95, seed: seed)
      let reference = try SeededFixture.ordinaryTokens(model, parameters: parameters)
      #expect(reference.count == 40)
      #expect(try SeededFixture.ordinaryTokens(model, parameters: parameters) == reference,
        "plain seeded decoding repeats in-process")
      for depth in 1 ... 3 {
        for (name, corrupt) in patterns {
          let head = SeededScriptedHead(reference: reference, corrupt: corrupt)
          let run = try SeededFixture.mtpTokens(model, drafter: head, depth: depth, parameters: parameters)
          #expect(run.iterator.passthroughReason == nil)
          #expect(run.tokens == reference, "seed \(seed), depth \(depth), pattern \(name)")
          let telemetry = try #require(run.iterator.speculativeDecodingTelemetry)
          #expect(telemetry.emittedTokenCount == reference.count)
          #expect(telemetry.targetVerifiedTokenCount == telemetry.acceptedDraftTokenCount + telemetry.roundCount,
            "a seeded round verifies accepted + 1 positions")
          #expect(telemetry.targetModelCallCount == telemetry.targetVerifiedTokenCount,
            "a seeded round runs one single-token target forward per verified position")
          if name == "all rejected" { #expect(telemetry.acceptedDraftTokenCount == 0) }
          if name == "all accepted" { #expect(telemetry.rejectedDraftTokenCount == 0) }
        }
      }
    }
  }

  /// A seed at temperature zero also takes the sequential path and stays exact; an unseeded greedy
  /// request keeps the batched pass (one target call per round, depth + 1 verified positions).
  @Test func seededGreedyIsSequentialAndUnseededGreedyStaysBatched() throws {
    MetalLibraryAnchor.register
    let model = try SeededFixture.model()
    let unseeded = GenerateParameters(maxTokens: 36, temperature: 0)
    let seeded = GenerateParameters(maxTokens: 36, temperature: 0, seed: 9)
    let reference = try SeededFixture.ordinaryTokens(model, parameters: unseeded)
    for depth in 1 ... 3 {
      let head = SeededScriptedHead(reference: reference, corrupt: { $0 % 4 == 1 })
      let batched = try SeededFixture.mtpTokens(model, drafter: head, depth: depth, parameters: unseeded)
      let sequential = try SeededFixture.mtpTokens(model, drafter: head, depth: depth, parameters: seeded)
      #expect(batched.tokens == reference, "unseeded depth \(depth)")
      #expect(sequential.tokens == reference, "seeded depth \(depth)")
      let b = try #require(batched.iterator.speculativeDecodingTelemetry)
      let s = try #require(sequential.iterator.speculativeDecodingTelemetry)
      #expect(b.targetModelCallCount == b.roundCount)
      #expect(b.targetVerifiedTokenCount == b.draftTokenCount + b.roundCount)
      #expect(s.targetModelCallCount == s.acceptedDraftTokenCount + s.roundCount)
      #expect(s.rejectedDraftTokenCount > 0, "depth \(depth) must exercise rejection")
    }
  }

  /// Output budgets that end inside a round: the seeded path emits exactly plain decoding's prefix.
  @Test func seededOutputBudgetsMatchPlainPrefixes() throws {
    MetalLibraryAnchor.register
    let model = try SeededFixture.model()
    let full = try SeededFixture.ordinaryTokens(model,
      parameters: GenerateParameters(maxTokens: 16, temperature: 0.8, seed: 77))
    for depth in 1 ... 3 {
      for budget in 1 ... 12 {
        let parameters = GenerateParameters(maxTokens: budget, temperature: 0.8, seed: 77)
        let head = SeededScriptedHead(reference: full, corrupt: { $0 % 5 == 3 })
        let run = try SeededFixture.mtpTokens(model, drafter: head, depth: depth, parameters: parameters)
        #expect(run.tokens == Array(full.prefix(budget)), "depth \(depth), budget \(budget)")
      }
    }
  }

  /// The pinned Qwen3.5 MTP head (private cache re-run over verified tokens with the per-position
  /// hidden states the sequential forwards emitted) stays on the verifier and exact when seeded.
  @Test func pinnedQwen35HeadSeededSampledIsExactAtDepthsOneToThree() throws {
    MetalLibraryAnchor.register
    let model = try SeededFixture.model()
    let head = try SeededFixture.head(seed: 3504)
    for seed in [UInt64(1), 7, 42] {
      let parameters = GenerateParameters(maxTokens: 32, temperature: 0.9, topP: 0.95, seed: seed)
      let reference = try SeededFixture.ordinaryTokens(model, parameters: parameters)
      for depth in 1 ... 3 {
        let first = try SeededFixture.mtpTokens(model, drafter: head, depth: depth, parameters: parameters)
        let second = try SeededFixture.mtpTokens(model, drafter: head, depth: depth, parameters: parameters)
        #expect(first.iterator.passthroughReason == nil, "seeded requests stay on the verifier")
        #expect(first.tokens == reference, "seed \(seed), depth \(depth)")
        #expect(second.tokens == first.tokens, "seeded MTP output repeats")
        let telemetry = try #require(first.iterator.speculativeDecodingTelemetry)
        #expect(telemetry.draftTokenCount > 0)
        #expect(telemetry.targetModelCallCount == telemetry.acceptedDraftTokenCount + telemetry.roundCount)
      }
    }
  }
}
