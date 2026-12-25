// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// Dynamic draft trees (specs/orvlet-engine-dynamic-draft-trees.md) on a tiny randomly initialised
/// Qwen3 target and EAGLE-3 head: tree attention equals sequential decoding, tree decoding equals
/// plain greedy decoding token for token, and the planner, store and routing rules hold.
private enum TreeFixture {
  static let vocabulary = 96
  static let draftVocabulary = 48

  static func target(seed: UInt64 = 1688) throws -> Qwen3Model {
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

  static func head(seed: UInt64 = 2688) throws -> NativeEagle3Drafter {
    MLXRandom.seed(seed)
    let head = NativeEagle3Drafter(NativeEagle3Configuration(hiddenSize: 64, intermediateSize: 128, attentionHeads: 2,
      kvHeads: 1, headDimension: 32, rmsNormEps: 1e-6, ropeTheta: 1_000_000, targetVocabularySize: vocabulary,
      draftVocabularySize: draftVocabulary, targetHiddenSize: 64, normBeforeResidual: true, auxiliaryLayers: [2, 4, 5]))
    eval(head.parameters())
    // Draft id d maps to target id 2d.
    try head.setDraftToTarget(MLXArray((0 ..< Int32(draftVocabulary)).map { $0 }))
    return head
  }

  /// Cheap verification, so the planner builds wide, deep trees.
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

  static func tree(_ model: Qwen3Model, _ head: NativeEagle3Drafter, prompt: [Int32], maxTokens: Int,
    bounds: NativeDraftTreePlanner.Bounds, costs: NativeDraftTreeCostTable = cheapCosts())
    throws -> (tokens: [Int], iterator: NativeDraftTreeIterator) {
    var iterator = try NativeDraftTreeIterator(input: LMInput(tokens: MLXArray(prompt)), model: model, drafter: head,
      cache: model.newCache(parameters: nil), maxTokens: maxTokens, costs: costs,
      acceptance: NativeDraftTreeAcceptance(), bounds: bounds, exactWidth: false)
    var tokens: [Int] = []
    while let token = iterator.next() { tokens.append(token) }
    return (tokens, iterator)
  }

  static func logits(_ model: Qwen3Model, _ tokens: [Int32], cache: [KVCache]) -> MLXArray {
    let output = model(LMInput.Text(tokens: MLXArray(tokens)[.newAxis, 0...]), cache: cache, state: nil).logits
    eval(output)
    return output[0].asType(.float32)
  }
}

@Suite(.serialized)
struct NativeDraftTreeTests {
  @Test func treeAttentionScoresEachBranchAsSequentialDecodingDoes() throws {
    MetalLibraryAnchor.register
    let model = try TreeFixture.target()
    let prompt: [Int32] = [5, 11, 23, 2, 40, 7]
    // Root 9 with children 12 and 30; 30 has child 44.
    var tree = NativeDraftTree()
    let aIndex = tree.add(token: 12, parent: nil, logProbability: -0.1)
    let a = try #require(aIndex)
    let bIndex = tree.add(token: 30, parent: nil, logProbability: -0.5)
    let b = try #require(bIndex)
    let cIndex = tree.add(token: 44, parent: b, logProbability: -0.2)
    _ = try #require(cIndex)
    let duplicate = tree.add(token: 12, parent: nil, logProbability: -0.3)
    #expect(duplicate == nil, "siblings are distinct")
    let layout = tree.layout(count: 3)
    #expect(layout.nodes == [a, b, 2])
    #expect(layout.parentSlots == [0, 0, 2])
    #expect(layout.depths == [1, 1, 2])

    let cache = try #require(NativeDraftTreeTarget.plainCaches(try model.newCache(parameters: nil)))
    _ = TreeFixture.logits(model, prompt, cache: cache)
    var emit = LMOutput.State()
    emit[mtpEmitFlagKey] = true
    let length = cache[0].offset
    let positions = MLXArray([Int32(length), Int32(length + 1), Int32(length + 1), Int32(length + 2)])
    let mask = NativeDraftTreeTarget.mask(cacheLength: length, ancestors: layout.ancestorMask, slots: 4)
    let views: [KVCache] = cache.map { NativeDraftTreeCacheView($0, positions: positions, mask: mask) }
    let treeLogits = model(LMInput.Text(tokens: MLXArray([Int32(9), 12, 30, 44])[.newAxis, 0...]), cache: views,
      state: emit).logits[0].asType(.float32)
    eval(treeLogits)

    func sequential(_ tokens: [Int32]) throws -> MLXArray {
      let reference = try model.newCache(parameters: nil)
      _ = TreeFixture.logits(model, prompt, cache: reference)
      return TreeFixture.logits(model, tokens, cache: reference)
    }
    let pathA = try sequential([9, 12]), pathB = try sequential([9, 30, 44])
    let pairs: [(MLXArray, MLXArray)] = [(treeLogits[0], pathA[0]), (treeLogits[1], pathA[1]), (treeLogits[0], pathB[0]),
      (treeLogits[2], pathB[1]), (treeLogits[3], pathB[2])]
    for (index, (tree, chain)) in pairs.enumerated() {
      let difference = abs(tree - chain).max().item(Float.self)
      #expect(difference < 3e-3, "slot pair \(index) differs by \(difference)")
    }
    #expect(cache[0].offset == length + 4)
  }

  @Test func compactionKeepsTheAcceptedPathOnly() throws {
    MetalLibraryAnchor.register
    let model = try TreeFixture.target()
    let prompt: [Int32] = [3, 8, 13, 21]
    let cache = try #require(NativeDraftTreeTarget.plainCaches(try model.newCache(parameters: nil)))
    _ = TreeFixture.logits(model, prompt, cache: cache)
    var tree = NativeDraftTree()
    _ = tree.add(token: 10, parent: nil, logProbability: -0.1)
    let bIndex = tree.add(token: 20, parent: nil, logProbability: -0.2)
    let b = try #require(bIndex)
    _ = tree.add(token: 22, parent: 0, logProbability: -0.3)
    _ = tree.add(token: 26, parent: b, logProbability: -0.3)
    let layout = tree.layout(count: 4)
    _ = try NativeDraftTreeTarget.verify(model: model, cache: cache, root: 6, layout: layout)
    // Keep the root and the path 20 -> 26 (slots 2 and 4), which is not a prefix of the slots.
    let slotB = 1 + layout.nodes.firstIndex(of: b)!, slotChild = 1 + layout.nodes.firstIndex(of: 3)!
    NativeDraftTreeTarget.compact(cache, appended: 5, keep: [0, slotB, slotChild])
    #expect(cache[0].offset == prompt.count + 3)
    let compacted = TreeFixture.logits(model, [40], cache: cache)

    let reference = try model.newCache(parameters: nil)
    _ = TreeFixture.logits(model, prompt + [6, 20, 26], cache: reference)
    let expected = TreeFixture.logits(model, [40], cache: reference)
    #expect(abs(compacted - expected).max().item(Float.self) < 1e-4)
  }

  @Test func treeDecodingEqualsPlainGreedyDecoding() throws {
    MetalLibraryAnchor.register
    let model = try TreeFixture.target()
    let head = try TreeFixture.head()
    let prompts: [[Int32]] = [[5, 11, 23, 2, 40, 7], [1, 2, 3], [60, 61, 62, 63, 64, 65, 66, 67, 68], [17]]
    let bounds = [
      NativeDraftTreePlanner.Bounds(childrenPerNode: 24, maximumExpanded: 8, maximumDepth: 4, maximumNodes: 48),
      NativeDraftTreePlanner.Bounds(childrenPerNode: 4, maximumExpanded: 2, maximumDepth: 6, maximumNodes: 12),
      NativeDraftTreePlanner.Bounds(childrenPerNode: 1, maximumExpanded: 1, maximumDepth: 3, maximumNodes: 3),
    ]
    var accepted = 0, gathered = 0, deep = 0
    for prompt in prompts {
      for budget in [1, 7, 40] {
        let reference = try TreeFixture.plain(model, prompt: prompt, maxTokens: budget)
        for bound in bounds {
          let run = try TreeFixture.tree(model, head, prompt: prompt, maxTokens: budget, bounds: bound)
          #expect(run.tokens == reference, "prompt \(prompt), budget \(budget), bounds \(bound)")
          #expect(run.iterator.passthroughReason == nil)
          let telemetry = try #require(run.iterator.speculativeDecodingTelemetry)
          // A round whose block is wider than the exact width, or whose accepted path is off-prefix, is
          // re-verified by one more (chain) forward.
          #expect(telemetry.targetModelCallCount == run.iterator.rounds.count + run.iterator.rounds.filter(\.reverified).count)
          for round in run.iterator.rounds where round.gathered || round.verified + 1 > run.iterator.exactRows {
            #expect(round.reverified)
          }
          #expect(telemetry.acceptedDraftTokenCount <= telemetry.draftTokenCount)
          accepted += run.iterator.rounds.reduce(0) { $0 + $1.accepted }
          gathered += run.iterator.rounds.filter(\.gathered).count
          deep += run.iterator.rounds.filter { $0.depth > 1 }.count
          for round in run.iterator.rounds { #expect(round.verified <= bound.maximumNodes && round.depth <= bound.maximumDepth) }
        }
      }
    }
    // The random head still matches the target often enough to exercise acceptance, deep trees
    // and off-prefix compaction.
    #expect(accepted > 0)
    #expect(gathered > 0)
    #expect(deep > 0)
  }

  @Test func plannerWidthAndDepthFollowTheMeasuredCosts() {
    let probabilities = [0.9, 0.6, 0.3, 0.1, 0.05, 0.01]
    func table(verify: [Double], draft: Double) -> NativeDraftTreeCostTable {
      NativeDraftTreeCostTable(version: NativeDraftTreeCostTable.currentVersion, chip: "c", targetIdentity: "t",
        headIdentity: "h", contexts: [100, 1000], verifyWidths: [1, 2, 4, 8], verifyMilliseconds: [verify, verify],
        draftWidths: [1, 8], draftMilliseconds: [[draft, draft * 2], [draft, draft * 2]], measuredAt: 0, engineVersion: "v")
    }
    // Flat verification cost: verify everything worth anything.
    let flat = NativeDraftTreePlanner(costs: table(verify: [10, 10, 10, 10], draft: 1), bounds: .init(), scale: 1, context: 100)
    #expect(flat.bestWidth(probabilities: probabilities, draftMilliseconds: 2).count == 6)
    // Steep verification cost: only the most likely node pays for itself.
    let steep = NativeDraftTreePlanner(costs: table(verify: [10, 18, 34, 66], draft: 1), bounds: .init(), scale: 1, context: 100)
    #expect(steep.bestWidth(probabilities: probabilities, draftMilliseconds: 2).count == 1)
    // A low acceptance scale shrinks the tree.
    let doubtful = NativeDraftTreePlanner(costs: table(verify: [10, 12, 16, 24], draft: 1), bounds: .init(), scale: 0.25, context: 100)
    let confident = NativeDraftTreePlanner(costs: table(verify: [10, 12, 16, 24], draft: 1), bounds: .init(), scale: 1.5, context: 100)
    #expect(doubtful.bestWidth(probabilities: probabilities, draftMilliseconds: 2).count
      < confident.bestWidth(probabilities: probabilities, draftMilliseconds: 2).count)
    // Depth: an expensive head step stops expansion; a cheap one continues.
    let best = flat.bestWidth(probabilities: probabilities, draftMilliseconds: 2)
    #expect(flat.shouldDeepen(currentMass: flat.mass(probabilities, count: best.count), best: best, expanded: [0.9, 0.6],
      draftMilliseconds: 2))
    let slowHead = NativeDraftTreePlanner(costs: table(verify: [10, 10, 10, 10], draft: 50), bounds: .init(), scale: 1, context: 100)
    let slowBest = slowHead.bestWidth(probabilities: probabilities, draftMilliseconds: 50)
    #expect(!slowHead.shouldDeepen(currentMass: slowHead.mass(probabilities, count: slowBest.count), best: slowBest,
      expanded: [0.05], draftMilliseconds: 50))
    // Width per depth: nodes too unlikely to pay for a verify slot are not expanded.
    let expandSteep = steep.bestWidth(probabilities: probabilities, draftMilliseconds: 2)
    #expect(steep.expansionCount(frontier: probabilities, best: expandSteep) < probabilities.count)
    // Interpolation in width and context.
    let costs = table(verify: [10, 12, 16, 24], draft: 1)
    #expect(abs(costs.verify(3, context: 100) - 14) < 1e-9)
    #expect(abs(costs.verify(16, context: 100) - 40) < 1e-9)
    #expect(costs.verify(1, context: 10) == costs.verify(1, context: 100))
  }

  @Test func acceptanceScaleTracksAcceptedOverPredicted() {
    let acceptance = NativeDraftTreeAcceptance()
    #expect(acceptance.scale == 1)
    for _ in 0 ..< 60 { acceptance.record(accepted: 1, predicted: 2) }
    #expect(abs(acceptance.scale - 0.5) < 0.01)
    for _ in 0 ..< 200 { acceptance.record(accepted: 0, predicted: 3) }
    #expect(acceptance.scale == NativeDraftTreeAcceptance.range.lowerBound)
  }

  @Test func costTablesRoundTripPerPairAndChip() throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-draft-tree-" + UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: root) }
    let store = NativeDraftTreeCostStore(stateDirectory: root)
    var table = TreeFixture.cheapCosts()
    table.chip = "Apple M-test"
    let url = try store.save(table)
    #expect(url.lastPathComponent == table.key + ".json")
    let attributes = try FileManager.default.attributesOfItem(atPath: url.path)
    #expect((attributes[.posixPermissions] as? NSNumber)?.intValue == 0o600)
    #expect(store.load(target: "t", head: "h", chip: "Apple M-test") == table)
    #expect(store.load(target: "t", head: "h", chip: "Apple M-other") == nil)
    #expect(store.load(target: "t", head: "other", chip: "Apple M-test") == nil)
    // A file whose contents describe another pair is ignored even under the right name.
    var other = table
    other.headIdentity = "other"
    try JSONEncoder().encode(other).write(to: url)
    #expect(store.load(target: "t", head: "h", chip: "Apple M-test") == nil)
    var malformed = table
    malformed.verifyMilliseconds = [[1]]
    #expect(throws: CoreFailure.self) { try store.save(malformed) }
  }

  @Test func calibrationMeasuresBothTablesThroughTheTreePaths() throws {
    MetalLibraryAnchor.register
    let model = try TreeFixture.target()
    let head = try TreeFixture.head()
    let settings = NativeDraftTreeCalibration.Settings(contexts: [8, 40], verifyWidths: [1, 3, 9], draftWidths: [1, 4],
      repeats: 1)
    let table = try NativeDraftTreeCalibration.measure(model: model, drafter: head, vocabulary: TreeFixture.vocabulary,
      settings: settings, targetIdentity: "t", headIdentity: "h", chip: "fixture", engineVersion: "test")
    #expect(table.verifyMilliseconds.count == 2 && table.verifyMilliseconds.allSatisfy { $0.count == 3 })
    #expect(table.draftMilliseconds.count == 2 && table.draftMilliseconds.allSatisfy { $0.count == 2 })
    #expect(throws: CoreFailure.self) {
      try NativeDraftTreeCalibration.Settings(contexts: [40, 8]).validated()
    }
  }

  @Test func admissionAdmitsSeededGreedyAndSampledAndRefusesUnseededOrFiltered() {
    func request(temperature: Double, seed: UInt64? = nil, topP: Double? = nil) -> LocalInferenceRequest {
      var value = LocalInferenceRequest(messages: [.init(role: .user, content: "hi")], tools: [], toolChoice: .none,
        parallelTools: false, maxTokens: 8, temperature: temperature)
      value.sampling.seed = seed
      value.sampling.topP = topP
      return value
    }
    #expect(NativeMTPGeneration.acceptsDraftTree(request(temperature: 0)))
    // Row 2137: greedy output is the target's argmax, which never reads the sampler, so a seed
    // admits the tree; the reply must still equal plain decoding's (proved on real weights).
    #expect(NativeMTPGeneration.acceptsDraftTree(request(temperature: 0, seed: 7)))
    #expect(!NativeMTPGeneration.acceptsDraftTree(request(temperature: 0.8)))
    // Row 2138: a seeded sampled request takes the tree — the seeded exact acceptance replays
    // plain decoding's (seed, position)-keyed draws (NativeSeededAcceptanceRow2138Tests).
    #expect(NativeMTPGeneration.acceptsDraftTree(request(temperature: 0.8, seed: 7)))
    #expect(!NativeMTPGeneration.acceptsDraftTree(request(temperature: 0, topP: 0.9)))
  }

  @Test func iteratorRefusesNonPlainCachesBeforeAnyOutput() throws {
    MetalLibraryAnchor.register
    let model = try TreeFixture.target()
    let head = try TreeFixture.head()
    #expect(throws: CoreFailure.self) {
      _ = try NativeDraftTreeIterator(input: LMInput(tokens: MLXArray([Int32(1), 2])), model: model, drafter: head,
        cache: [QuantizedKVCache(groupSize: 32, bits: 4)], maxTokens: 4, costs: TreeFixture.cheapCosts(),
        acceptance: NativeDraftTreeAcceptance())
    }
    // A target with no feature layers attached emits nothing for the head: refused, cache left empty.
    model.orvletAuxiliaryHiddenLayers = nil
    let cache = try model.newCache(parameters: nil)
    #expect(throws: CoreFailure.self) {
      _ = try NativeDraftTreeIterator(input: LMInput(tokens: MLXArray([Int32(1), 2])), model: model, drafter: head,
        cache: cache, maxTokens: 4, costs: TreeFixture.cheapCosts(), acceptance: NativeDraftTreeAcceptance())
    }
    #expect(cache.allSatisfy { $0.offset == 0 })
  }
}

/// Tree verification's per-token rotation and array mask are bitwise identical to the scalar RoPE
/// and causal attention the chain and plain decoding use (measured 2026-10-21; see the receipt).
@Suite(.serialized)
struct NativeDraftTreeNumericsTests {
  /// A tree mask hides siblings: SDPA with it must equal the explicit masked softmax.
  @Test func treeMaskHidesSiblingsInScaledDotProductAttention() throws {
    MetalLibraryAnchor.register
    // Root, two siblings (slots 1 and 2), and slot 2's child.
    let ancestors: [Bool] = [true, false, false, false, true, true, false, false, true, false, true, false,
      true, false, true, true]
    for (dtype, dim, cache) in [(DType.float32, 32, 6), (DType.bfloat16, 128, 300), (DType.float16, 128, 40)] {
      MLXRandom.seed(4)
      let q = MLXRandom.normal([1, 4, 4, dim]).asType(dtype)
      let k = MLXRandom.normal([1, 2, cache + 4, dim]).asType(dtype)
      let v = MLXRandom.normal([1, 2, cache + 4, dim]).asType(dtype)
      let mask = NativeDraftTreeTarget.mask(cacheLength: cache, ancestors: ancestors, slots: 4)
      let scale = 1 / Float(dim).squareRoot()
      let fast = MLXFast.scaledDotProductAttention(queries: q, keys: k, values: v, scale: scale, mask: .array(mask))
      let qf = q.asType(.float32)
      let kf = repeated(k.asType(.float32), count: 2, axis: 1), vf = repeated(v.asType(.float32), count: 2, axis: 1)
      let scores = MLX.where(mask, matmul(qf, kf.transposed(0, 1, 3, 2)) * scale, MLXArray(-Float.infinity))
      let reference = matmul(softmax(scores, axis: -1), vf)
      let difference = abs(fast.asType(.float32) - reference).max().item(Float.self)
      print("[probe] tree-mask sdpa \(dtype) dim \(dim) cache \(cache): \(difference)")
      #expect(difference < 3e-3, "\(dtype) dim \(dim)")
      // Exact isolation: changing a hidden sibling's key and value must not change a slot's output.
      var perturbedK = k, perturbedV = v
      perturbedK[0..., 0..., (cache + 1) ..< (cache + 2), 0...] = MLXArray.ones([1, 2, 1, dim]).asType(dtype) * 50
      perturbedV[0..., 0..., (cache + 1) ..< (cache + 2), 0...] = MLXArray.ones([1, 2, 1, dim]).asType(dtype) * 50
      let isolated = MLXFast.scaledDotProductAttention(queries: q, keys: perturbedK, values: perturbedV, scale: scale,
        mask: .array(mask))
      // Slot 1 is hidden from slots 2 and 3 (rows 2 and 3).
      let leak = abs(isolated[0..., 0..., 2..., 0...].asType(.float32) - fast[0..., 0..., 2..., 0...].asType(.float32)).max()
        .item(Float.self)
      print("[probe] tree-mask sibling leak \(dtype): \(leak)")
      #expect(leak == 0, "a hidden sibling changed the output (\(dtype))")
    }
  }

  @Test func perTokenRotationAndTreeMaskAreBitwiseIdenticalToTheChainForms() throws {
    MetalLibraryAnchor.register
    let rope = RoPE(dimensions: 128, traditional: false, base: 1_000_000)
    for (offset, length) in [(5, 4), (3000, 4), (3000, 1), (40000, 3)] {
      MLXRandom.seed(1)
      let x = MLXRandom.normal([1, 8, length, 128]).asType(.bfloat16)
      let scalar = rope(x, offset: offset)
      let rotated = OrvletTokenPositions.rotate(rope, x, positions: MLXArray((0 ..< length).map { Int32(offset + $0) }))
      #expect(abs(scalar.asType(.float32) - rotated.asType(.float32)).max().item(Float.self) == 0, "offset \(offset)")
    }
    for (cache, length) in [(100, 4), (3000, 4)] {
      MLXRandom.seed(2)
      let q = MLXRandom.normal([1, 32, length, 128]).asType(.bfloat16)
      let k = MLXRandom.normal([1, 8, cache + length, 128]).asType(.bfloat16)
      let v = MLXRandom.normal([1, 8, cache + length, 128]).asType(.bfloat16)
      let causal = MLXFast.scaledDotProductAttention(queries: q, keys: k, values: v, scale: 0.088, mask: .causal)
      var bools = [Bool]()
      for row in 0 ..< length { for column in 0 ..< length { bools.append(column <= row) } }
      let mask = NativeDraftTreeTarget.mask(cacheLength: cache, ancestors: bools, slots: length)
      let arrayed = MLXFast.scaledDotProductAttention(queries: q, keys: k, values: v, scale: 0.088, mask: .array(mask))
      #expect(abs(causal.asType(.float32) - arrayed.asType(.float32)).max().item(Float.self) == 0, "cache \(cache)")
    }
  }
}
