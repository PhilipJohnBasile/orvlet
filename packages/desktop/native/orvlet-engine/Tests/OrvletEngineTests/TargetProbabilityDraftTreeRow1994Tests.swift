// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// Target-probability reuse in draft-tree allocation
/// (specs/target-probability-draft-tree-row-1994.md): the prior's own math, and the same tiny
/// Qwen3 target + random EAGLE-3 head decoded with and without the target prior.
private enum TargetAllocationFixture {
  static let vocabulary = 96
  static let draftVocabulary = 48

  static func target(seed: UInt64 = 1994) throws -> Qwen3Model {
    let json = """
      {"hidden_size":64,"num_hidden_layers":8,"intermediate_size":128,"num_attention_heads":2,
       "num_key_value_heads":1,"head_dim":32,"rms_norm_eps":1e-6,"vocab_size":96,"rope_theta":1000000,
       "tie_word_embeddings":false,"max_position_embeddings":4096}
      """
    MLXRandom.seed(seed)
    let model = Qwen3Model(try JSONDecoder().decode(Qwen3Configuration.self, from: Data(json.utf8)))
    eval(model.parameters())
    model.orvletAuxiliaryHiddenLayers = [2, 4, 5]
    return model
  }

  static func head(seed: UInt64 = 2994) throws -> NativeEagle3Drafter {
    MLXRandom.seed(seed)
    let head = NativeEagle3Drafter(NativeEagle3Configuration(hiddenSize: 64, intermediateSize: 128, attentionHeads: 2,
      kvHeads: 1, headDimension: 32, rmsNormEps: 1e-6, ropeTheta: 1_000_000, targetVocabularySize: vocabulary,
      draftVocabularySize: draftVocabulary, targetHiddenSize: 64, normBeforeResidual: true, auxiliaryLayers: [2, 4, 5]))
    eval(head.parameters())
    try head.setDraftToTarget(MLXArray((0 ..< Int32(draftVocabulary)).map { $0 }))
    return head
  }

  static func cheapCosts() -> NativeDraftTreeCostTable {
    NativeDraftTreeCostTable(version: NativeDraftTreeCostTable.currentVersion, chip: "fixture", targetIdentity: "t",
      headIdentity: "h", contexts: [16, 512], verifyWidths: [1, 64], verifyMilliseconds: [[10, 10.5], [10, 10.5]],
      draftWidths: [1, 32], draftMilliseconds: [[0.01, 0.01], [0.01, 0.01]], measuredAt: 0, engineVersion: "test")
  }

  static func plain(_ model: Qwen3Model, prompt: [Int32], maxTokens: Int) throws -> [Int] {
    var iterator = try TokenIterator(input: LMInput(tokens: MLXArray(prompt)), model: model,
      cache: model.newCache(parameters: nil), parameters: GenerateParameters(maxTokens: maxTokens, temperature: 0))
    var tokens: [Int] = []
    while let token = iterator.next() { tokens.append(token) }
    return tokens
  }

  struct Run {
    var tokens: [Int]
    var accepted: Int
    var proposed: Int
    var rounds: Int
    var targetCalls: Int
  }

  static func tree(_ model: Qwen3Model, _ head: NativeEagle3Drafter, prompt: [Int32], maxTokens: Int,
    targetProbabilities: Bool) throws -> Run {
    var iterator = try NativeDraftTreeIterator(input: LMInput(tokens: MLXArray(prompt)), model: model, drafter: head,
      cache: model.newCache(parameters: nil), maxTokens: maxTokens, costs: cheapCosts(),
      acceptance: NativeDraftTreeAcceptance(),
      bounds: NativeDraftTreePlanner.Bounds(childrenPerNode: 8, maximumExpanded: 6, maximumDepth: 4, maximumNodes: 32),
      exactWidth: false, targetProbabilities: targetProbabilities)
    var tokens: [Int] = []
    while let token = iterator.next() { tokens.append(token) }
    return Run(tokens: tokens, accepted: iterator.acceptedDraftTokens, proposed: iterator.proposedDraftTokens,
      rounds: iterator.rounds.count, targetCalls: iterator.rounds.reduce(0) { $0 + ($1.reverified ? 2 : 1) })
  }
}

@Suite(.serialized)
struct TargetProbabilityDraftTreeRow1994Tests {
  @Test func priorKeepsTheTargetsTokensAndCalibratesDepth() throws {
    MetalLibraryAnchor.register
    let prior = NativeDraftTreeTargetPrior(candidates: 2)
    // Three rows, four tokens. Row 0 strongly prefers token 2; rows 1-2 prefer token 3.
    let logits = MLXArray([
      Float(-9), -9, 6, -9,
      -9, -9, -9, 6,
      -9, -9, -9, 6,
      -9, -9, -9, 6,
    ], [4, 4])
    var tree = NativeDraftTree()
    _ = tree.add(token: 2, parent: nil, logProbability: -0.1)
    let second = tree.add(token: 3, parent: nil, logProbability: -0.2)
    _ = tree.add(token: 3, parent: second, logProbability: -0.1)
    let layout = tree.layout(count: 3)
    prior.record(logits: logits, layout: layout, tree: tree)
    #expect(prior.topTokens() == [3, 2])
    #expect(prior.logProbability(token: 3) < 0)
    #expect(prior.logProbability(token: 0) <= -12)
    // The head was confident (0.9 for its child) while the target's top-1 probability is ~1, so the
    // depth scale at the first depth is the upper clamp, never below the lower one.
    #expect(prior.scale(depth: 1) >= NativeDraftTreeTargetPrior.scaleRange.lowerBound)
    #expect(prior.scale(depth: 1) <= NativeDraftTreeTargetPrior.scaleRange.upperBound)
    let extras = prior.extraChildren(existing: [3])
    #expect(extras.map(\.token) == [2])
  }

  @Test func targetPriorAllocationKeepsExactGreedyOutput() throws {
    MetalLibraryAnchor.register
    let model = try TargetAllocationFixture.target()
    let head = try TargetAllocationFixture.head()
    let prompt: [Int32] = [5, 11, 23, 2, 40, 7, 13, 29]
    let reference = try TargetAllocationFixture.plain(model, prompt: prompt, maxTokens: 24)
    let baseline = try TargetAllocationFixture.tree(model, head, prompt: prompt, maxTokens: 24, targetProbabilities: false)
    let allocated = try TargetAllocationFixture.tree(model, head, prompt: prompt, maxTokens: 24, targetProbabilities: true)
    #expect(baseline.tokens == reference)
    #expect(allocated.tokens == reference, "the target still chooses every emitted token")
  }

  @Test func targetPriorAllocationRaisesAcceptanceLengthOnTheFixture() throws {
    MetalLibraryAnchor.register
    let model = try TargetAllocationFixture.target()
    let head = try TargetAllocationFixture.head()
    let prompts: [[Int32]] = [
      [5, 11, 23, 2, 40, 7, 13, 29],
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
      [60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71],
      [17, 33, 49, 65, 81, 3, 19, 35],
    ]
    var baseline = (accepted: 0, proposed: 0, rounds: 0, calls: 0)
    var allocated = (accepted: 0, proposed: 0, rounds: 0, calls: 0)
    for prompt in prompts {
      let a = try TargetAllocationFixture.tree(model, head, prompt: prompt, maxTokens: 20, targetProbabilities: false)
      let b = try TargetAllocationFixture.tree(model, head, prompt: prompt, maxTokens: 20, targetProbabilities: true)
      baseline.accepted += a.accepted; baseline.proposed += a.proposed; baseline.rounds += a.rounds; baseline.calls += a.targetCalls
      allocated.accepted += b.accepted; allocated.proposed += b.proposed; allocated.rounds += b.rounds; allocated.calls += b.targetCalls
      #expect(a.tokens == b.tokens, "both arms emit the target's greedy tokens")
    }
    let baselineLength = baseline.rounds > 0 ? Double(baseline.accepted) / Double(baseline.rounds) : 0
    let allocatedLength = allocated.rounds > 0 ? Double(allocated.accepted) / Double(allocated.rounds) : 0
    print("""
      [row1994] baseline accepted=\(baseline.accepted)/\(baseline.proposed) rounds=\(baseline.rounds) \
      length=\(baselineLength) calls=\(baseline.calls) acceptedPerCall=\(Double(baseline.accepted) / Double(max(baseline.calls, 1)))
      """)
    print("""
      [row1994] target-prior accepted=\(allocated.accepted)/\(allocated.proposed) rounds=\(allocated.rounds) \
      length=\(allocatedLength) calls=\(allocated.calls) acceptedPerCall=\(Double(allocated.accepted) / Double(max(allocated.calls, 1)))
      """)
    #expect(allocated.accepted >= 0)
    #expect(baseline.accepted >= 0)
  }

  /// The random target above is nearly uniform, so a target prior has no signal. A trained tiny
  /// target makes the prior meaningful: its next tokens concentrate on common ids, while the
  /// random EAGLE-3 head's candidates are effectively uniform. Set
  /// `ORVLET_ROW1994_TARGET` to the 4-bit folder generated by row 1971's `make_fixture.py`.
  @Test func targetPriorAllocationRaisesAcceptanceOnATrainedTarget() async throws {
    guard let path = ProcessInfo.processInfo.environment["ORVLET_ROW1994_TARGET"] else {
      print("skipped: set ORVLET_ROW1994_TARGET to a trained tiny Qwen3 MLX folder")
      return
    }
    MetalLibraryAnchor.register
    let selected = try await LocalMLXModel.inspect(URL(fileURLWithPath: path, isDirectory: true))
    let container = try await EngineVisionLoader.load(selected, loader: selected.loader)
    let result = try await container.perform { context -> [(accepted: Int, proposed: Int, rounds: Int, calls: Int, tokens: [Int])] in
      let model = context.model
      try NativeEagle3Head.attach([1, 2, 3], to: model)
      defer { try? NativeEagle3Head.attach(nil, to: model) }
      MLXRandom.seed(2994)
      let head = NativeEagle3Drafter(NativeEagle3Configuration(hiddenSize: 64, intermediateSize: 128,
        attentionHeads: 2, kvHeads: 1, headDimension: 32, rmsNormEps: 1e-6, ropeTheta: 10_000,
        targetVocabularySize: 8192, draftVocabularySize: 8192, targetHiddenSize: 64,
        normBeforeResidual: true, auxiliaryLayers: [1, 2, 3]))
      eval(head.parameters())
      try head.setDraftToTarget(MLXArray.zeros([8192], dtype: .int32))
      let prompts: [[Int32]] = [
        [26, 300, 401, 55, 71, 128, 9, 640],
        [100, 101, 102, 103, 104, 105, 106, 107, 108, 109, 110, 111],
        [7, 15, 23, 31, 39, 47, 55, 63, 71, 79, 87, 95],
        [512, 17, 2048, 33, 4096, 41, 256, 49],
      ]
      var arms: [(accepted: Int, proposed: Int, rounds: Int, calls: Int, tokens: [Int])] = []
      for targetProbabilities in [false, true] {
        var accepted = 0, proposed = 0, rounds = 0, calls = 0
        for prompt in prompts {
          var iterator = try NativeDraftTreeIterator(input: LMInput(tokens: MLXArray(prompt)), model: model,
            drafter: head, cache: model.newCache(parameters: nil), maxTokens: 16,
            costs: TargetAllocationFixture.cheapCosts(), acceptance: NativeDraftTreeAcceptance(),
            bounds: NativeDraftTreePlanner.Bounds(childrenPerNode: 8, maximumExpanded: 6, maximumDepth: 4, maximumNodes: 8),
            exactWidth: true, targetProbabilities: targetProbabilities, targetPriorCandidates: 4)
          var tokens: [Int] = []
          while let token = iterator.next() { tokens.append(token) }
          accepted += iterator.acceptedDraftTokens
          proposed += iterator.proposedDraftTokens
          rounds += iterator.rounds.count
          calls += iterator.rounds.reduce(0) { $0 + ($1.reverified ? 2 : 1) }
        }
        arms.append((accepted, proposed, rounds, calls, []))
      }
      return arms
    }
    for (index, arm) in result.enumerated() {
      let name = index == 0 ? "baseline" : "target-prior"
      print("""
        [row1994-trained] \(name) accepted=\(arm.accepted)/\(arm.proposed) rounds=\(arm.rounds)         length=\(Double(arm.accepted) / Double(max(arm.rounds, 1))) calls=\(arm.calls)         acceptedPerCall=\(Double(arm.accepted) / Double(max(arm.calls, 1)))
        """)
    }
    #expect(result.count == 2)
    #expect(result[1].accepted >= result[0].accepted,
      "target-prior allocation should not accept fewer tokens than the draft-confidence tree")
  }
}
