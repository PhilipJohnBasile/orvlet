// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// Rows 1688 and 1689 (specs/orvlet-engine-eagle4-speculation-rows-1688-1690.md): Orvlet's shortlist
/// drafter on a tiny random Qwen3 target. The shortlist head matches a reference computation, the
/// window mask matches a brute-force reference, chain and tree decoding equal ordinary decoding, the
/// branching rule follows the measured verify cost, and admission refuses anything off-contract.
private enum ShortlistFixture {
  static let vocabulary = 96
  static let prompt: [Int32] = [5, 11, 23, 2, 40, 7, 19, 33, 8, 71, 12, 3, 55, 60, 9, 1, 44, 28]

  static func target(seed: UInt64 = 1688) throws -> Qwen3Model {
    let json = """
      {"hidden_size":64,"num_hidden_layers":8,"intermediate_size":128,"num_attention_heads":2,
       "num_key_value_heads":1,"head_dim":32,"rms_norm_eps":1e-6,"vocab_size":96,"rope_theta":1000000,
       "tie_word_embeddings":false,"max_position_embeddings":4096}
      """
    MLXRandom.seed(seed)
    let model = Qwen3Model(try JSONDecoder().decode(Qwen3Configuration.self, from: Data(json.utf8)))
    eval(model.parameters())
    return model
  }

  static func configuration(rank: Int? = 8, candidates: Int? = 12, window: Int = 16, featureNorm: Bool = true)
    -> NativeShortlistConfiguration {
    NativeShortlistConfiguration(
      layer: NativeEagle3Configuration(hiddenSize: 64, intermediateSize: 128, attentionHeads: 2, kvHeads: 1,
        headDimension: 32, rmsNormEps: 1e-6, ropeTheta: 1_000_000, targetVocabularySize: vocabulary,
        draftVocabularySize: vocabulary, targetHiddenSize: 64, normBeforeResidual: true, auxiliaryLayers: [2, 4, 5]),
      window: window, rank: rank, candidates: candidates, featureNorm: featureNorm)
  }

  static func drafter(_ configuration: NativeShortlistConfiguration = configuration(), seed: UInt64 = 2688)
    -> NativeShortlistDrafter {
    MLXRandom.seed(seed)
    let drafter = NativeShortlistDrafter(configuration)
    eval(drafter.parameters())
    return drafter
  }

  static func ordinary(_ model: Qwen3Model, _ parameters: GenerateParameters, prompt: [Int32] = prompt) throws -> [Int] {
    var iterator = try TokenIterator(input: LMInput(tokens: MLXArray(prompt)), model: model,
      cache: model.newCache(parameters: parameters), parameters: parameters)
    var tokens: [Int] = []
    while let token = iterator.next() { tokens.append(token) }
    return tokens
  }

  static func chain(_ model: Qwen3Model, _ drafter: NativeShortlistDrafter, depth: Int, _ parameters: GenerateParameters)
    throws -> (tokens: [Int], iterator: MTPSpeculativeTokenIterator) {
    var iterator = try MTPSpeculativeTokenIterator(input: LMInput(tokens: MLXArray(prompt)), mainModel: model,
      drafter: drafter, mainCache: model.newCache(parameters: parameters), parameters: parameters, blockSize: depth + 1)
    var tokens: [Int] = []
    while let token = iterator.next() { tokens.append(token) }
    return (tokens, iterator)
  }

  static func flatCosts() -> NativeDraftTreeCostTable {
    table(verify: [10, 10.5])
  }

  static func table(verify: [Double], widths: [Int] = [1, 64]) -> NativeDraftTreeCostTable {
    NativeDraftTreeCostTable(version: NativeDraftTreeCostTable.currentVersion, chip: "fixture", targetIdentity: "t",
      headIdentity: "h", contexts: [16, 512], verifyWidths: widths, verifyMilliseconds: [verify, verify],
      draftWidths: [1, 32], draftMilliseconds: [[0.01, 0.01], [0.01, 0.01]], measuredAt: 0, engineVersion: "test")
  }
}

@Suite(.serialized)
struct NativeShortlistDrafterTests {
  @Test func shortlistHeadMatchesTheReferenceFormula() throws {
    MetalLibraryAnchor.register
    let drafter = ShortlistFixture.drafter()
    MLXRandom.seed(7)
    let n = MLXRandom.normal([5, 64])
    let (ids, logits) = drafter.scored(n)
    eval(ids, logits)
    #expect(ids.shape == [5, 12] && logits.shape == [5, 12])
    let shortlist = try #require(drafter.shortlist)
    // Reference: preview scores by explicit matrix products, top-K on the host, exact rows by the
    // full output matrix.
    let preview = matmul(matmul(n, shortlist.down.weight.transposed()), shortlist.up.weight.transposed())
    let full = matmul(n, drafter.output.weight.transposed())
    eval(preview, full)
    let previewRows = preview.asType(.float32).asArray(Float.self), fullRows = full.asType(.float32).asArray(Float.self)
    let gotIDs = ids.asArray(Int32.self), gotLogits = logits.asArray(Float.self)
    let V = ShortlistFixture.vocabulary
    for row in 0 ..< 5 {
      let expected = Set((0 ..< V).sorted { previewRows[row * V + $0] > previewRows[row * V + $1] }.prefix(12))
      let got = Array(gotIDs[(row * 12) ..< ((row + 1) * 12)])
      #expect(Set(got.map(Int.init)) == expected, "row \(row) shortlist ids")
      for (slot, id) in got.enumerated() {
        #expect(abs(gotLogits[row * 12 + slot] - fullRows[row * V + Int(id)]) < 5e-3, "row \(row) exact logit")
      }
    }
    // Dense heads score every id.
    let dense = ShortlistFixture.drafter(ShortlistFixture.configuration(rank: nil, candidates: nil))
    let (denseIDs, denseLogits) = dense.scored(n)
    #expect(denseIDs.shape == [5, V] && denseLogits.shape == [5, V])
  }

  @Test func windowMaskMatchesABruteForceReference() {
    MetalLibraryAnchor.register
    #expect(NativeShortlistDrafter.windowMask(start: 0, count: 10, window: 16) == nil)
    for (start, count, window) in [(0, 20, 16), (30, 1, 16), (14, 5, 16), (40, 3, 7)] {
      let mask = try! #require(NativeShortlistDrafter.windowMask(start: start, count: count, window: window))
      let values = mask.asArray(Bool.self)
      let keys = start + count
      #expect(mask.shape == [count, keys])
      for q in 0 ..< count {
        for k in 0 ..< keys {
          let position = start + q
          #expect(values[q * keys + k] == (k <= position && k > position - window), "q \(q) k \(k)")
        }
      }
    }
    // Tree masks keep their ancestor pattern and lose only out-of-window columns.
    let tree = MLXArray.ones([2, 24], dtype: .bool)
    let narrowed = NativeShortlistDrafter.windowed(tree, positions: [20, 21], window: 16).asArray(Bool.self)
    for column in 0 ..< 24 {
      #expect(narrowed[column] == (column > 4))
      #expect(narrowed[24 + column] == (column > 5))
    }
  }

  @Test func chainSpeculationAtDepthsOneToThreeMatchesOrdinaryDecoding() throws {
    MetalLibraryAnchor.register
    let model = try ShortlistFixture.target()
    model.orvletAuxiliaryHiddenLayers = [2, 4, 5]
    defer { model.orvletAuxiliaryHiddenLayers = nil }
    for configuration in [ShortlistFixture.configuration(), ShortlistFixture.configuration(rank: nil, candidates: nil,
      featureNorm: false)] {
      let drafter = ShortlistFixture.drafter(configuration)
      // The window (16) is shorter than prompt plus output, so masked entries are exercised.
      let greedy = GenerateParameters(maxTokens: 40, temperature: 0)
      let reference = try ShortlistFixture.ordinary(model, greedy)
      for depth in 1 ... 3 {
        let run = try ShortlistFixture.chain(model, drafter, depth: depth, greedy)
        let telemetry = try #require(run.iterator.speculativeDecodingTelemetry)
        #expect(run.iterator.passthroughReason == nil)
        #expect(run.tokens == reference, "greedy, depth \(depth), shortlist \(configuration.rank != nil)")
        #expect(telemetry.draftTokenCount > 0)
      }
      for seed in [UInt64(3), 9] {
        let sampled = GenerateParameters(maxTokens: 24, temperature: 0.9, topP: 0.95, seed: seed)
        let reference = try ShortlistFixture.ordinary(model, sampled)
        for depth in 1 ... 3 {
          #expect(try ShortlistFixture.chain(model, drafter, depth: depth, sampled).tokens == reference,
            "seed \(seed), depth \(depth)")
        }
      }
    }
  }

  @Test func treeDecodingWithTheShortlistDrafterEqualsPlainGreedyDecoding() throws {
    MetalLibraryAnchor.register
    let model = try ShortlistFixture.target()
    model.orvletAuxiliaryHiddenLayers = [2, 4, 5]
    defer { model.orvletAuxiliaryHiddenLayers = nil }
    let drafter = ShortlistFixture.drafter()
    let prompts: [[Int32]] = [ShortlistFixture.prompt, [1, 2, 3], [17]]
    let bounds = [
      NativeDraftTreePlanner.Bounds(childrenPerNode: 8, maximumExpanded: 8, maximumDepth: 6, maximumNodes: 16),
      NativeDraftTreePlanner.Bounds(childrenPerNode: 2, adaptiveBranching: false, maximumExpanded: 2, maximumDepth: 6,
        maximumNodes: 6),
    ]
    var accepted = 0, gathered = 0, deep = 0
    for prompt in prompts {
      for budget in [1, 9, 40] {
        let reference = try ShortlistFixture.ordinary(model, GenerateParameters(maxTokens: budget, temperature: 0),
          prompt: prompt)
        for bound in bounds {
          var iterator = try NativeDraftTreeIterator(input: LMInput(tokens: MLXArray(prompt)), model: model,
            drafter: drafter, cache: model.newCache(parameters: nil), maxTokens: budget,
            costs: ShortlistFixture.flatCosts(), acceptance: NativeDraftTreeAcceptance(), bounds: bound)
          var tokens: [Int] = []
          while let token = iterator.next() { tokens.append(token) }
          #expect(tokens == reference, "prompt \(prompt), budget \(budget), bounds \(bound)")
          #expect(iterator.passthroughReason == nil)
          accepted += iterator.rounds.reduce(0) { $0 + $1.accepted }
          gathered += iterator.rounds.filter(\.gathered).count
          deep += iterator.rounds.filter { $0.depth > 1 }.count
          for round in iterator.rounds {
            #expect(round.verified <= bound.maximumNodes && round.depth <= bound.maximumDepth)
            #expect(round.branching <= bound.childrenPerNode)
          }
        }
      }
    }
    #expect(accepted > 0)
    #expect(deep > 0)
    _ = gathered
  }

  @Test func branchingFollowsTheMeasuredVerifyCost() {
    func planner(_ verify: [Double], bounds: NativeDraftTreePlanner.Bounds = .init()) -> NativeDraftTreePlanner {
      NativeDraftTreePlanner(costs: ShortlistFixture.table(verify: verify, widths: [1, 9]), bounds: bounds, scale: 1,
        context: 100)
    }
    #expect(planner([10, 14]).childrenPerNode == 8, "verification nearly free: branch wide")
    #expect(planner([10, 30]).childrenPerNode == 4, "moderate cost")
    #expect(planner([10, 60]).childrenPerNode == 2, "steep cost: narrow")
    #expect(planner([10, 14], bounds: .init(childrenPerNode: 3)).childrenPerNode == 3, "never above the bound")
    #expect(planner([10, 60], bounds: .init(childrenPerNode: 6, adaptiveBranching: false)).childrenPerNode == 6)
  }

  @Test func admissionChecksTargetLayerShortlistAndTensors() throws {
    MetalLibraryAnchor.register
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-shortlist-" + UUID().uuidString)
    let target = root.appendingPathComponent("target"), head = root.appendingPathComponent("head")
    try FileManager.default.createDirectory(at: target, withIntermediateDirectories: true)
    try FileManager.default.createDirectory(at: head, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: root) }
    func write(_ object: [String: Any], _ url: URL) throws {
      try JSONSerialization.data(withJSONObject: object).write(to: url)
    }
    try write(["model_type": "qwen3", "hidden_size": 64, "num_hidden_layers": 8, "vocab_size": 96],
      target.appendingPathComponent("config.json"))
    try Data([1, 2, 3, 4]).write(to: target.appendingPathComponent("model.safetensors"))
    let files = try ["config.json", "model.safetensors"].map { try LocalMLXModel.fileIdentity(target.appendingPathComponent($0)) }
    let selection = LocalMLXModel(directory: target, identity: String(repeating: "c", count: 64), label: "fixture",
      contextTokens: 512, weightsBytes: 4, kvBytesPerToken: 8, files: files, loader: .language,
      loadConfiguration: NativeModelLoadConfiguration(directory: target, label: "fixture", family: "qwen3"))
    let valid: [String: Any] = [
      "model_type": "orvlet_shortlist_drafter", "orvlet_drafter_format": 1,
      "target": ["model_type": "qwen3", "hidden_size": 64, "num_hidden_layers": 8, "vocab_size": 96],
      "feature_layers": [2, 4, 5], "feature_norm": true,
      "layer": ["hidden_size": 64, "intermediate_size": 128, "num_attention_heads": 2, "num_key_value_heads": 1,
        "head_dim": 32, "rms_norm_eps": 1e-6, "rope_theta": 1_000_000, "attention_window": 16],
      "shortlist": ["rank": 8, "candidates": 12],
    ]
    try write(valid, head.appendingPathComponent("config.json"))
    let weights = Dictionary(ShortlistFixture.drafter().parameters().flattened(), uniquingKeysWith: { a, _ in a })
    try MLX.save(arrays: weights, url: head.appendingPathComponent("model.safetensors"))

    #expect(NativeShortlistHead.declaresShortlist(head))
    #expect(!NativeShortlistHead.declaresForeignExport(head))
    #expect(HubModelFiles.complete(head), "a drafter ships no tokenizer yet is a complete folder")
    let prepared = try NativeShortlistHead.prepare(directory: head, target: selection)
    #expect(prepared.configuration == ShortlistFixture.configuration())
    let loaded = try NativeShortlistHead.load(prepared)
    #expect(loaded.shortlist != nil)

    func refuses(_ change: (inout [String: Any]) -> Void, _ reason: String) throws {
      var config = valid
      change(&config)
      try write(config, head.appendingPathComponent("config.json"))
      #expect(throws: CoreFailure.self, "\(reason)") { try NativeShortlistHead.prepare(directory: head, target: selection) }
    }
    try refuses({ $0["target"] = ["model_type": "qwen3", "hidden_size": 64, "num_hidden_layers": 8, "vocab_size": 100] },
      "wrong vocabulary")
    try refuses({ $0["target"] = ["model_type": "qwen3", "hidden_size": 32, "num_hidden_layers": 8, "vocab_size": 96] },
      "wrong target hidden size")
    try refuses({ $0["target"] = ["model_type": "qwen3", "hidden_size": 64, "num_hidden_layers": 9, "vocab_size": 96] },
      "wrong layer count")
    try refuses({ $0["shortlist"] = ["rank": 0, "candidates": 12] }, "rank out of range")
    try refuses({ $0["shortlist"] = ["rank": 8, "candidates": 2000] }, "candidates out of range")
    try refuses({ $0["shortlist"] = "low_rank" }, "malformed shortlist")
    try refuses({ $0["orvlet_drafter_format"] = 2 }, "unknown format")
    try refuses({ $0["feature_layers"] = [2, 4, 9] }, "feature layer outside the target")
    try refuses({ $0["layer"] = ["hidden_size": 64, "intermediate_size": 128, "num_attention_heads": 2,
      "num_key_value_heads": 1, "head_dim": 32, "attention_window": 4] }, "window too small")
    try refuses({ $0["architectures"] = ["LlamaForCausalLMEagle4"] }, "EAGLE-4 export")
    try refuses({ $0["license_name"] = "eagle-4" }, "EAGLE-4 license")
    try write(["architectures": ["LlamaForCausalLMEagle4"], "efficient_lm_head_config": ["type": "low_rank"]],
      head.appendingPathComponent("config.json"))
    #expect(NativeShortlistHead.declaresForeignExport(head))
    #expect(!NativeShortlistHead.declaresShortlist(head))

    // Tensor checks: a missing factor, a mis-shaped factor and an unexpected tensor are refused.
    var missing = weights
    missing.removeValue(forKey: "shortlist.up.weight")
    #expect(throws: CoreFailure.self) { try NativeShortlistHead.build(ShortlistFixture.configuration(), arrays: missing) }
    var misShaped = weights
    misShaped["shortlist.down.weight"] = MLXArray.zeros([4, 64])
    #expect(throws: CoreFailure.self) { try NativeShortlistHead.build(ShortlistFixture.configuration(), arrays: misShaped) }
    var extra = weights
    extra["d2t"] = MLXArray.zeros([96], dtype: .int32)
    #expect(throws: CoreFailure.self) { try NativeShortlistHead.build(ShortlistFixture.configuration(), arrays: extra) }
    // A dense drafter carries no factors; factors on a dense config are unexpected.
    #expect(throws: CoreFailure.self) {
      try NativeShortlistHead.build(ShortlistFixture.configuration(rank: nil, candidates: nil), arrays: weights)
    }
  }
}
