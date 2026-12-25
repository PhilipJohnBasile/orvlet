// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// Row 2125: the one-pass Flint tree forward (specs/orvlet-engine-flint-draft-tree-row-2125.md). The synthetic
/// suites run a small randomly initialised Flint with a 6-token sliding window, so the rotating caches wrap during
/// the prompt. The real-weight measurement is opt-in (`ORVLET_ENGINE_TEST_FLINT_FOLDER`,
/// `ORVLET_ENGINE_TEST_FLINT_TREE_WORKLOADS` and `ORVLET_ENGINE_TEST_FLINT_TREE_RECEIPT`) and never downloads anything.
@Suite(.serialized) struct NativeFlintTreeForwardRow2125Tests {
  init() { MetalLibraryAnchor.register }

  static func model(quantizedKV: Bool, seed: UInt64 = 2125) throws -> NativeFlintModel {
    let config = try NativeFlintConfiguration(data: NativeFlintArchitectureRow2036Tests.data(["head_dim": 64, "hidden_size": 128,
      "num_attention_heads": 4, "num_key_value_heads": 2, "vocab_size": 256, "num_hidden_layers": 4, "sliding_window": 6,
      "moe_intermediate_size": 64, "shared_expert_intermediate_size": 64, "intermediate_size": 128]))
    MLXRandom.seed(seed)
    let model = NativeFlintModel(config)
    model.quantizesFullAttentionKV = quantizedKV
    eval(model.parameters())
    return model
  }

  static func prefilled(_ model: NativeFlintModel, prompt: [Int32]) throws -> [KVCache] {
    let cache = try model.newCache(parameters: nil)
    eval(model(MLXArray(prompt)[.newAxis, .ellipsis], cache: cache))
    return cache
  }

  static func logits(_ model: NativeFlintModel, tokens: [Int32], cache: [KVCache]) -> [Float] {
    let out = model(MLXArray(tokens)[.newAxis, .ellipsis], cache: cache)[0, -1].asType(.float32)
    eval(out)
    return out.asArray(Float.self)
  }

  static func relativeDifference(_ a: [Float], _ b: [Float]) -> Float {
    let difference = zip(a, b).map { abs($0 - $1) }.max() ?? 0
    return difference / ((a.map { abs($0) }.max() ?? 1) + 1e-6)
  }

  // MARK: Candidate index

  @Test func theRollingIndexReturnsTheBranchesTheRescanFinds() {
    var state: UInt64 = 0x2125
    func next(_ bound: Int) -> Int {
      state = state &* 6364136223846793005 &+ 1442695040888963407
      return Int(state >> 33) % bound
    }
    for trial in 0..<200 {
      let count = 6 + next(60)
      let vocabulary = 2 + next(5)
      let history = (0..<count).map { _ in next(vocabulary) }
      var index = NativeFlintDraftTree.Index()
      for token in history { index.append(Int32(token)) }
      let expected = NativeFlintDraftTree.candidates(history: history)
      #expect(index.candidates() == expected, "trial \(trial) history \(history)")
    }
  }

  @Test func theIndexBoundsTheOccurrencesItExamines() {
    var index = NativeFlintDraftTree.Index(maximumExamined: 8)
    for _ in 0..<5000 { index.append(7) }
    // One distinct next token in a degenerate history: a single branch (only one token follows the most recent
    // occurrence), found without scanning 5,000 positions.
    #expect(index.candidates() == [[7]])
  }

  // MARK: One-pass forward

  /// Every block row of a branching tree equals plain decoding of that row's root-to-slot path, on a wrapped
  /// rotating cache and on both full-attention cache kinds.
  @Test(arguments: [(false, false), (false, true), (true, false), (true, true)])
  func everyRowOfATreeMatchesSequentialDecodingOfItsPath(quantizedKV: Bool, rowsOnBatchAxis: Bool) throws {
    let model = try Self.model(quantizedKV: quantizedKV)
    let prompt = (0..<23).map { Int32(($0 * 37 + 11) % 250 + 1) }
    let cache = try Self.prefilled(model, prompt: prompt)
    let tree = NativeFlintDraftTree.build(continuations: [[9, 40, 41, 42], [9, 50], [60, 61], [70]])
    let round = NativeFlintTreeRound(base: cache[0].offset, tree: tree)
    try round.validate(cacheOffset: cache[0].offset)
    #expect(cache[0].offset == 23 && (cache[1] as? RotatingKVCache)?.offset == 23)
    let root: Int32 = 5
    let rows = NativeFlintTreeGeneration.verify(model: model, cache: cache, round: round, root: root,
      rowsOnBatchAxis: rowsOnBatchAxis).logits.asType(.float32)
    eval(rows)
    #expect(rows.dim(0) == round.width)
    #expect(cache[0].offset == 23, "the verify forward must not write the cache")
    for slot in 0..<round.width {
      var path: [Int32] = []
      var current: Int? = slot == 0 ? nil : slot - 1
      while let node = current { path.insert(tree.nodes[node].token, at: 0); current = tree.nodes[node].parent }
      let sequential = Self.logits(model, tokens: [root] + path, cache: cache.map { $0.copy() })
      let treeRow = rows[slot].asArray(Float.self)
      #expect(Self.relativeDifference(sequential, treeRow) < 2e-3, "slot \(slot) (\(path)) quantized=\(quantizedKV) batchAxis=\(rowsOnBatchAxis)")
    }
  }

  /// After acceptance only the root and the path are in the caches, and the next steps match caches built one token at a time.
  @Test(arguments: [(false, false), (false, true), (true, false), (true, true)])
  func theCommittedCachesContinueExactlyLikeSequentialOnes(quantizedKV: Bool, rowsOnBatchAxis: Bool) throws {
    let model = try Self.model(quantizedKV: quantizedKV)
    let prompt = (0..<23).map { Int32(($0 * 29 + 3) % 250 + 1) }
    let sequential = try Self.prefilled(model, prompt: prompt)
    // The model's own next four tokens give an accepted path of three nodes.
    var token: Int32 = 5
    var own: [Int32] = []
    let probe = sequential.map { $0.copy() }
    for _ in 0..<4 {
      let row = Self.logits(model, tokens: [token], cache: probe)
      token = Int32(row.indices.max { row[$0] < row[$1] } ?? 0)
      own.append(token)
    }
    let cache = try Self.prefilled(model, prompt: prompt)
    let tree = NativeFlintDraftTree.build(continuations: [[own[0], own[1], own[2]], [own[0], 200], [199, 198]])
    let round = NativeFlintTreeRound(base: cache[0].offset, tree: tree)
    let verified = NativeFlintTreeGeneration.verify(model: model, cache: cache, round: round, root: 5, rowsOnBatchAxis: rowsOnBatchAxis)
    let views = verified.views
    let greedy = argMax(verified.logits, axis: -1).asType(.int32)
    eval(greedy)
    let choices = greedy.asArray(Int32.self)
    let accepted = round.accept { choices[$0] }
    #expect(accepted.path.count == 3, "the model's own tokens are accepted: \(accepted.path)")
    #expect(accepted.bonus == own[3])
    for view in views { view.commit(slots: round.commitSlots(path: accepted.path)) }
    #expect(cache[0].offset == 23 + 4 && (cache[2] as? RotatingKVCache)?.offset == 23 + 4)
    // Reference: the same four tokens, one at a time.
    for step in [5, own[0], own[1], own[2]] { _ = Self.logits(model, tokens: [step], cache: sequential) }
    for follow in [own[3], 17, 90] as [Int32] {
      let a = Self.logits(model, tokens: [follow], cache: sequential)
      let b = Self.logits(model, tokens: [follow], cache: cache)
      #expect(Self.relativeDifference(a, b) < 2e-3, "after the commit, token \(follow), quantized=\(quantizedKV) batchAxis=\(rowsOnBatchAxis)")
    }
  }

  @Test func aMissCommitsOnlyTheRoot() throws {
    let model = try Self.model(quantizedKV: true)
    let prompt = (0..<15).map { Int32(($0 * 13 + 7) % 250 + 1) }
    let cache = try Self.prefilled(model, prompt: prompt)
    let tree = NativeFlintDraftTree.build(continuations: [[201, 202], [203]])
    let round = NativeFlintTreeRound(base: cache[0].offset, tree: tree)
    let verified = NativeFlintTreeGeneration.verify(model: model, cache: cache, round: round, root: 5, rowsOnBatchAxis: true)
    eval(verified.logits)
    for view in verified.views { view.commit(slots: round.commitSlots(path: [])) }
    #expect(cache[0].offset == 16 && (cache[1] as? RotatingKVCache)?.offset == 16)
  }

  /// The decode loop: identical tokens to plain decoding, and the cache is left at the same position.
  @Test(arguments: [(false, false), (false, true), (true, false), (true, true)])
  func treeDecodingEmitsThePlainGreedyTokens(quantizedKV: Bool, rowsOnBatchAxis: Bool) throws {
    let model = try Self.model(quantizedKV: quantizedKV)
    // A repeating prompt, so continuations exist from the first round.
    let unit: [Int32] = [12, 99, 41, 7, 63, 5, 120, 33, 18]
    let prompt = Array((0..<4).map { _ in unit }.joined()) + [12, 99]
    let plain = try NativeFlintTreeGeneration.decodePlain(model: model, prompt: prompt, maximumTokens: 40, stop: [], pipelined: false)
    let pipelined = try NativeFlintTreeGeneration.decodePlain(model: model, prompt: prompt, maximumTokens: 40, stop: [], pipelined: true)
    var options = NativeFlintTreeGeneration.Options()
    options.rowsOnBatchAxis = rowsOnBatchAxis
    let tree = try NativeFlintTreeGeneration.decodeTree(model: model, prompt: prompt, maximumTokens: 40, stop: [], options: options)
    #expect(plain.tokens.count == 40 && tree.tokens.count == 40)
    #expect(pipelined.tokens == plain.tokens)
    #expect(tree.tokens == plain.tokens, "tree \(tree.tokens) plain \(plain.tokens)")
    #expect(tree.statistics.treeRounds > 0, "the repeating prompt must produce tree rounds")
  }

  @Test func theLoopStopsAtAStopTokenAndAtTheTokenLimit() throws {
    let model = try Self.model(quantizedKV: true)
    let unit: [Int32] = [12, 99, 41, 7, 63, 5, 120, 33, 18]
    let prompt = Array((0..<3).map { _ in unit }.joined()) + [12]
    let plain = try NativeFlintTreeGeneration.decodePlain(model: model, prompt: prompt, maximumTokens: 30, stop: [], pipelined: false)
    let stopToken = plain.tokens[11]
    let first = plain.tokens.firstIndex(of: stopToken) ?? 11
    let plainStopped = try NativeFlintTreeGeneration.decodePlain(model: model, prompt: prompt, maximumTokens: 30, stop: [stopToken], pipelined: false)
    let treeStopped = try NativeFlintTreeGeneration.decodeTree(model: model, prompt: prompt, maximumTokens: 30, stop: [stopToken])
    #expect(plainStopped.tokens == Array(plain.tokens[...first]))
    #expect(treeStopped.tokens == plainStopped.tokens)
    let short = try NativeFlintTreeGeneration.decodeTree(model: model, prompt: prompt, maximumTokens: 3, stop: [])
    #expect(short.tokens == Array(plain.tokens.prefix(3)))
  }

  // MARK: Real checkpoint

  struct Fidelity: Codable {
    var workload: String
    var kind: String
    var rows: Int
    var bitwiseEqualRows: Int
    var maximumAbsoluteDifference: Float
    var maximumTopDifference: Float
    var argmaxMismatches: Int
    var mismatchMargins: [Float]
  }

  /// How closely a tree round's rows reproduce plain one-token decoding on the real weights: teacher-forced along the
  /// model's own greedy tokens, each round forwards a chain plus two unrelated siblings and compares every chain row's
  /// logits with the logits plain decoding computes for the same token at the same position.
  @Test(.enabled(if: NativeFlintLongContextRow2037Tests.folder != nil && NativeFlintTreeForwardRow2125Tests.workloadDirectory != nil
    && ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_FLINT_TREE_FIDELITY"] == "1"), .flintCheckpoint)
  func realWeightsRowFidelity() async throws {
    let directory = URL(fileURLWithPath: try #require(NativeFlintLongContextRow2037Tests.folder))
    let workloads = URL(fileURLWithPath: try #require(Self.workloadDirectory))
    await NativeQwenArchitectureRegistration.register()
    let container = try await LLMModelFactory.shared.loadContainer(from: directory, using: NativeMLXTokenizerLoader())
    let reports: [Fidelity] = try await container.perform { context in
      let model = try #require(context.model as? NativeFlintModel)
      var reports: [Fidelity] = []
      for name in ["prose.txt", "records.txt"] {
        let text = try String(contentsOf: workloads.appendingPathComponent(name), encoding: .utf8)
        var ids = context.tokenizer.encode(text: text, addSpecialTokens: false).map(Int32.init)
        if ids.count > 4096 { ids = Array(ids.suffix(4096)) }
        let plain = try NativeFlintTreeGeneration.decodePlain(model: model, prompt: ids, maximumTokens: 49, stop: [], pipelined: false)
        let tokens = plain.tokens
        for kind in ["tree/block", "tree/batchAxis", "standardBlock"] {
          let sequential = try model.newCache(parameters: nil), other = try model.newCache(parameters: nil)
          _ = NativeFlintTreeGeneration.prefill(model: model, prompt: ids, cache: sequential, chunk: 2048)
          _ = NativeFlintTreeGeneration.prefill(model: model, prompt: ids, cache: other, chunk: 2048)
          var report = Fidelity(workload: name, kind: kind, rows: 0, bitwiseEqualRows: 0, maximumAbsoluteDifference: 0,
            maximumTopDifference: 0, argmaxMismatches: 0, mismatchMargins: [])
          var position = 0
          while position + 8 <= tokens.count {
            let chain = Array(tokens[(position + 1)..<(position + 7)])
            let rows: MLXArray
            var views: [NativeFlintTreeCacheView] = []
            var round: NativeFlintTreeRound?
            if kind == "standardBlock" {
              // The engine's ordinary multi-token forward over the same seven tokens (causal, cache written).
              rows = model(MLXArray([tokens[position]] + chain)[.newAxis, .ellipsis], cache: other)[0].asType(.float32)
            } else {
              let tree = NativeFlintDraftTree.build(continuations: [chain, [Int32(9_000 + position)], [Int32(9_100 + position)]],
                maximumDepth: 6, maximumNodes: 12)
              let planned = NativeFlintTreeRound(base: other[0].offset, tree: tree)
              let verified = NativeFlintTreeGeneration.verify(model: model, cache: other, round: planned, root: tokens[position],
                rowsOnBatchAxis: kind == "tree/batchAxis")
              rows = verified.logits.asType(.float32)
              views = verified.views
              round = planned
            }
            eval(rows)
            var input = tokens[position]
            for slot in 0...6 {
              let single = model(MLXArray([input])[.newAxis, .ellipsis], cache: sequential)[0, -1].asType(.float32)
              eval(single)
              let reference = single.asArray(Float.self), row = rows[slot].asArray(Float.self)
              let difference = zip(reference, row).map { abs($0 - $1) }.max() ?? 0
              report.rows += 1
              if difference == 0 { report.bitwiseEqualRows += 1 }
              report.maximumAbsoluteDifference = max(report.maximumAbsoluteDifference, difference)
              let order = reference.indices.sorted { reference[$0] > reference[$1] }
              let topDifference = order.prefix(20).map { abs(reference[$0] - row[$0]) }.max() ?? 0
              report.maximumTopDifference = max(report.maximumTopDifference, topDifference)
              let rowBest = row.indices.max { row[$0] < row[$1] } ?? 0
              if order[0] != rowBest {
                report.argmaxMismatches += 1
                report.mismatchMargins.append(reference[order[0]] - reference[order[1]])
              }
              if slot < 6 { input = chain[slot] }
            }
            if let round { for view in views { view.commit(slots: round.commitSlots(path: Array(1...6))) } }
            position += 7
          }
          reports.append(report)
          print("FLINT_TREE_FIDELITY \(report)")
        }
      }
      return reports
    }
    if let receipt = Self.environment["ORVLET_ENGINE_TEST_FLINT_TREE_FIDELITY_RECEIPT"] {
      let encoder = JSONEncoder()
      encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
      try encoder.encode(reports).write(to: URL(fileURLWithPath: receipt))
    }
    #expect(!reports.isEmpty)
  }

  struct Workload: Codable {
    var name: String
    var configuration: String
    var promptTokens: Int
    var newTokens: Int
    var plainSynced: Double
    var plainPipelined: Double
    var tree: Double
    var speedupVsPipelined: Double
    var speedupVsSynced: Double
    var identical: Bool
    var firstDifference: Int?
    var treeRounds: Int
    var plainStepsInTreeRun: Int
    var nodesVerified: Int
    var nodesAccepted: Int
    var tokensPerForward: Double
  }

  static var environment: [String: String] { ProcessInfo.processInfo.environment }
  static var workloadDirectory: String? { environment["ORVLET_ENGINE_TEST_FLINT_TREE_WORKLOADS"] }

  /// Tokens identical to plain decoding and tokens per second, on the real weights at about 4K tokens of context.
  /// Workloads are text files `<name>.txt` in the directory; the prompt is cut to `ORVLET_ENGINE_TEST_FLINT_TREE_CONTEXT`
  /// tokens (default 4096) from the front, keeping the end, so every workload runs at the same context length.
  @Test(.enabled(if: NativeFlintLongContextRow2037Tests.folder != nil && NativeFlintTreeForwardRow2125Tests.workloadDirectory != nil), .flintCheckpoint)
  func realWeightsAtAboutFourThousandTokens() async throws {
    let directory = URL(fileURLWithPath: try #require(NativeFlintLongContextRow2037Tests.folder))
    let workloads = URL(fileURLWithPath: try #require(Self.workloadDirectory))
    let contextTokens = Self.environment["ORVLET_ENGINE_TEST_FLINT_TREE_CONTEXT"].flatMap(Int.init) ?? 4096
    let newTokens = Self.environment["ORVLET_ENGINE_TEST_FLINT_TREE_NEW"].flatMap(Int.init) ?? 192
    let repeats = Self.environment["ORVLET_ENGINE_TEST_FLINT_TREE_REPEATS"].flatMap(Int.init) ?? 2
    // `nodes:depth:branches:batchAxis` entries, comma separated; each runs against the same plain measurement.
    let configurations: [(label: String, options: NativeFlintTreeGeneration.Options)] =
      (Self.environment["ORVLET_ENGINE_TEST_FLINT_TREE_CONFIGS"] ?? "12:4:4:1").split(separator: ",").map { entry in
        let parts = entry.split(separator: ":").compactMap { Int($0) }
        var options = NativeFlintTreeGeneration.Options()
        if parts.count > 0 { options.maximumNodes = parts[0] }
        if parts.count > 1 { options.maximumDepth = parts[1] }
        if parts.count > 2 { options.maximumBranches = parts[2] }
        if parts.count > 3 { options.rowsOnBatchAxis = parts[3] != 0 }
        if parts.count > 4 { options.cooldownAfterMiss = parts[4] }
        return (String(entry), options)
      }
    await NativeQwenArchitectureRegistration.register()
    let container = try await LLMModelFactory.shared.loadContainer(from: directory, using: NativeMLXTokenizerLoader())
    let names = try FileManager.default.contentsOfDirectory(atPath: workloads.path).filter { $0.hasSuffix(".txt") }.sorted()
    #expect(!names.isEmpty)
    let results: [Workload] = try await container.perform { context in
      let model = try #require(context.model as? NativeFlintModel)
      var results: [Workload] = []
      for name in names {
        let text = try String(contentsOf: workloads.appendingPathComponent(name), encoding: .utf8)
        var ids = context.tokenizer.encode(text: text, addSpecialTokens: false).map(Int32.init)
        if ids.count > contextTokens { ids = Array(ids.suffix(contextTokens)) }
        let stop: Set<Int32> = [150001, 150003, 150005, 150018]
        var synced: [Double] = [], pipelined: [Double] = []
        var plainTokens: [Int32] = []
        func median(_ values: [Double]) -> Double { values.sorted()[values.count / 2] }
        let base = configurations[0].options
        // A warm-up run per path first (kernel compilation, allocator), then the measured repeats.
        _ = try NativeFlintTreeGeneration.decodePlain(model: model, prompt: ids, maximumTokens: 16, stop: stop, pipelined: true, options: base)
        for _ in 0..<repeats {
          let a = try NativeFlintTreeGeneration.decodePlain(model: model, prompt: ids, maximumTokens: newTokens, stop: stop, pipelined: false, options: base)
          let b = try NativeFlintTreeGeneration.decodePlain(model: model, prompt: ids, maximumTokens: newTokens, stop: stop, pipelined: true, options: base)
          synced.append(a.statistics.tokensPerSecond); pipelined.append(b.statistics.tokensPerSecond)
          plainTokens = a.tokens
          #expect(b.tokens == a.tokens, "\(name): pipelined plain decoding differs from synced plain decoding")
        }
        for (label, options) in configurations {
          _ = try NativeFlintTreeGeneration.decodeTree(model: model, prompt: ids, maximumTokens: 16, stop: stop, options: options)
          var tree: [Double] = []
          var treeTokens: [Int32] = [], treeStatistics = NativeFlintTreeGeneration.Statistics()
          for _ in 0..<repeats {
            let c = try NativeFlintTreeGeneration.decodeTree(model: model, prompt: ids, maximumTokens: newTokens, stop: stop, options: options)
            tree.append(c.statistics.tokensPerSecond)
            treeTokens = c.tokens; treeStatistics = c.statistics
          }
          let difference = zip(plainTokens, treeTokens).enumerated().first { $0.element.0 != $0.element.1 }?.offset
            ?? (plainTokens.count == treeTokens.count ? nil : min(plainTokens.count, treeTokens.count))
          let result = Workload(name: name, configuration: label, promptTokens: ids.count, newTokens: treeTokens.count,
            plainSynced: median(synced), plainPipelined: median(pipelined), tree: median(tree),
            speedupVsPipelined: median(tree) / median(pipelined), speedupVsSynced: median(tree) / median(synced),
            identical: difference == nil, firstDifference: difference, treeRounds: treeStatistics.treeRounds,
            plainStepsInTreeRun: treeStatistics.plainSteps, nodesVerified: treeStatistics.nodesVerified,
            nodesAccepted: treeStatistics.nodesAccepted, tokensPerForward: treeStatistics.tokensPerForward)
          results.append(result)
          print("FLINT_TREE \(result)")
          if let at = difference, at < plainTokens.count, at < treeTokens.count {
            // Where plain decoding stood when the two paths split: the logits it saw there.
            let cache = try model.newCache(parameters: nil)
            var logits = NativeFlintTreeGeneration.prefill(model: model, prompt: ids, cache: cache, chunk: options.prefillChunk)
            for token in plainTokens.prefix(at) { logits = model(MLXArray([token])[.newAxis, .ellipsis], cache: cache)[0, -1] }
            let row = logits.asType(.float32).asArray(Float.self)
            let top = row.indices.sorted { row[$0] > row[$1] }.prefix(4).map { "\($0):\(row[$0])" }
            print("FLINT_TREE_DIVERGENCE \(name) \(label) index \(at) plain \(plainTokens[at]) tree \(treeTokens[at]) plainLogit \(row[Int(plainTokens[at])]) treeLogit \(row[Int(treeTokens[at])]) top4 \(top)")
          }
        }
      }
      return results
    }
    if let receipt = Self.environment["ORVLET_ENGINE_TEST_FLINT_TREE_RECEIPT"] {
      let encoder = JSONEncoder()
      encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
      try encoder.encode(results).write(to: URL(fileURLWithPath: receipt))
    }
    // The measurement reports identity per workload; it is not asserted here because a batched verify forward is not
    // bit-identical to one-token decoding on this model (specs/orvlet-engine-flint-draft-tree-row-2125.md, Executed).
    #expect(!results.isEmpty)
  }
}
