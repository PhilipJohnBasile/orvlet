// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// Rows 2225 and 2166 on hybrid (Gated-DeltaNet) targets
/// (specs/orvlet-engine-hybrid-row-exact-verify-row-2225.md, "Exact speculative recurrence" and
/// "Tree verification on a hybrid target"): a speculative verify row must equal the one-token
/// decode of the same token at the end of the same path, bit for bit, whatever other rows share
/// its forward. The kernel and fixture tests run anywhere with a GPU; the real gate is env-gated
/// and never downloads:
///   ORVLET_ROW2225_HYBRID_TREE_FOLDER=<installed Qwen3.5/3.6/3.8 MLX folder>
struct NativeHybridTreeVerifyRow2225Tests {
  private func log(_ value: [String: Any]) {
    let data = try! JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])
    print("[row2225-hybrid-tree] " + String(decoding: data, as: UTF8.self))
  }

  private static func same(_ a: MLXArray, _ b: MLXArray) -> Bool {
    a.shape == b.shape && arrayEqual(a.asType(.float32), b.asType(.float32)).item(Bool.self)
  }

  // MARK: Recurrence kernel

  private struct RecurrenceInputs {
    let q: MLXArray, k: MLXArray, v: MLXArray, a: MLXArray, b: MLXArray
    let aLog: MLXArray, dtBias: MLXArray, state: MLXArray
    let steps: Int

    init(steps: Int, keyHeads: Int, valueHeads: Int, keyDim: Int, valueDim: Int, seed: UInt64) {
      let keys = MLXRandom.split(key: MLXRandom.key(seed), into: 8)
      func normal(_ shape: [Int], _ key: MLXArray, scale: Float = 1) -> MLXArray {
        (MLXRandom.normal(shape, key: key) * scale).asType(.bfloat16)
      }
      self.steps = steps
      q = normal([1, steps, keyHeads, keyDim], keys[0], scale: 0.09)
      k = normal([1, steps, keyHeads, keyDim], keys[1], scale: 0.09)
      v = normal([1, steps, valueHeads, valueDim], keys[2])
      a = normal([1, steps, valueHeads], keys[3])
      b = normal([1, steps, valueHeads], keys[4])
      aLog = normal([valueHeads], keys[5])
      dtBias = normal([valueHeads], keys[6])
      state = MLXRandom.normal([1, valueHeads, valueDim, keyDim], key: keys[7])
      eval(q, k, v, a, b, aLog, dtBias, state)
    }

    /// One plain one-token step: what a decode step runs for this head layout.
    func step(_ index: Int, from state: MLXArray) -> (y: MLXArray, state: MLXArray) {
      let range = index ..< (index + 1)
      let (y, next, _) = gatedDeltaUpdate(q: q[0..., range], k: k[0..., range], v: v[0..., range],
        a: a[0..., range], b: b[0..., range], aLog: aLog, dtBias: dtBias, state: state)
      eval(y, next)
      return (y, next)
    }
  }

  /// The head layouts the tests cover: mlx core's fused layouts of the shipped checkpoints
  /// (2B, 35B-A3B, 27B), an Orvlet-kernel layout and an ops-fallback layout.
  private static let layouts: [(name: String, keyHeads: Int, valueHeads: Int, keyDim: Int, valueDim: Int)] = [
    ("fused-16x16", 16, 16, 128, 128), ("fused-16x32", 16, 32, 128, 128), ("fused-16x48", 16, 48, 128, 128),
    ("orvlet-2x2x32", 2, 2, 32, 32), ("ops-2x2x24", 2, 2, 24, 24),
  ]

  @Test func coreOrderKernelReproducesTheFusedOneTokenStep() {
    MetalLibraryAnchor.register
    for layout in Self.layouts where layout.keyDim == 128 {
      let exact = orvletGatedDeltaCoreOrderKernelIsExact(Hk: layout.keyHeads, Hv: layout.valueHeads)
      log(["check": "coreOrderKernel", "layout": layout.name, "exact": exact])
      #expect(exact, "\(layout.name): the one-launch verify kernel must reproduce the fused step (the split recurrence is the fallback)")
    }
  }

  @Test func prefixStatesAndLongBlocksEqualOneTokenSteps() {
    MetalLibraryAnchor.register
    for layout in Self.layouts {
      let inputs = RecurrenceInputs(steps: 12, keyHeads: layout.keyHeads, valueHeads: layout.valueHeads,
        keyDim: layout.keyDim, valueDim: layout.valueDim, seed: 2166)
      var outputs: [MLXArray] = [], states: [MLXArray] = [], current = inputs.state
      for index in 0 ..< inputs.steps {
        let step = inputs.step(index, from: current)
        outputs.append(step.y); states.append(step.state); current = step.state
      }
      let reference = concatenated(outputs, axis: 1)

      // A speculative verify pass: the state after each of the first five tokens.
      let snapped = gatedDeltaUpdate(q: inputs.q, k: inputs.k, v: inputs.v, a: inputs.a, b: inputs.b,
        aLog: inputs.aLog, dtBias: inputs.dtBias, state: inputs.state, snapshots: 5)
      let outputEqual = Self.same(snapped.0, reference), finalEqual = Self.same(snapped.1, current)
      #expect(outputEqual, "\(layout.name): verify outputs equal one-token steps")
      #expect(finalEqual, "\(layout.name): verify final state equals one-token steps")
      if let prefixStates = snapped.2 {
        for index in 0 ..< 5 {
          let equal = Self.same(prefixStates[index], states[index])
          #expect(equal, "\(layout.name): prefix state \(index + 1) equals the state after \(index + 1) one-token steps")
        }
      } else if layout.keyDim % 32 == 0 {
        Issue.record("\(layout.name): the verify pass returned no prefix states")
      }

      // A verify block past the fused primitive's sequential limit, marked as speculative.
      let long = OrvletGatedDeltaKernel.$sequentialSteps.withValue(true) {
        gatedDeltaUpdate(q: inputs.q, k: inputs.k, v: inputs.v, a: inputs.a, b: inputs.b,
          aLog: inputs.aLog, dtBias: inputs.dtBias, state: inputs.state)
      }
      let longEqual = Self.same(long.0, reference) && Self.same(long.1, current)
      #expect(longEqual, "\(layout.name): a 12-step verify block equals one-token steps")

      // Unmarked, the same block is a prefill chunk; record whether it rounds differently.
      let chunk = gatedDeltaUpdate(q: inputs.q, k: inputs.k, v: inputs.v, a: inputs.a, b: inputs.b,
        aLog: inputs.aLog, dtBias: inputs.dtBias, state: inputs.state)
      log(["check": "recurrence", "layout": layout.name, "verifyEqual": outputEqual && finalEqual,
        "longBlockEqual": longEqual, "unmarkedLongBlockEqual": Self.same(chunk.0, reference) && Self.same(chunk.1, current)])
    }
  }

  @Test func treeStepsEqualOneTokenStepsAlongEveryPath() {
    MetalLibraryAnchor.register
    //            0
    //          1   2
    //         3 4   5
    //        6 7
    let parents: [Int32] = [-1, 0, 0, 1, 1, 2, 3, 3]
    for layout in Self.layouts {
      let inputs = RecurrenceInputs(steps: parents.count, keyHeads: layout.keyHeads, valueHeads: layout.valueHeads,
        keyDim: layout.keyDim, valueDim: layout.valueDim, seed: 2225)
      let tree = gatedDeltaUpdate(q: inputs.q, k: inputs.k, v: inputs.v, a: inputs.a, b: inputs.b,
        aLog: inputs.aLog, dtBias: inputs.dtBias, state: inputs.state, treeParents: parents)
      guard let slotStates = tree.2 else {
        Issue.record("\(layout.name): the tree recurrence returned no slot states")
        continue
      }
      var states: [MLXArray] = []
      var equalSlots = 0
      for slot in parents.indices {
        let parent = parents[slot] < 0 ? inputs.state : states[Int(parents[slot])]
        let step = inputs.step(slot, from: parent)
        states.append(step.state)
        let equal = Self.same(tree.0[0..., slot ..< (slot + 1)], step.y) && Self.same(slotStates[slot], step.state)
        #expect(equal, "\(layout.name): slot \(slot) equals a one-token step from its parent's state")
        if equal { equalSlots += 1 }
      }
      log(["check": "treeRecurrence", "layout": layout.name, "slots": parents.count, "equalSlots": equalSlots])
    }
  }

  // MARK: Model fixtures

  /// A tiny seeded Qwen3.5 hybrid in the shipped dtype: 6 Gated-DeltaNet layers beside 2 attention layers.
  private static func fixture(seed: UInt64 = 2225) throws -> Qwen35TextModel {
    let json = """
      {"model_type":"qwen3_5_text","hidden_size":64,"num_hidden_layers":8,"intermediate_size":128,
       "num_attention_heads":2,"num_key_value_heads":1,"head_dim":32,"linear_num_value_heads":2,
       "linear_num_key_heads":2,"linear_key_head_dim":32,"linear_value_head_dim":32,
       "linear_conv_kernel_dim":4,"rms_norm_eps":1e-6,"vocab_size":96,"rope_theta":10000,
       "partial_rotary_factor":0.25,"max_position_embeddings":4096,"tie_word_embeddings":false,
       "full_attention_interval":4,"mtp_num_hidden_layers":0}
      """
    MLXRandom.seed(seed)
    let model = Qwen35TextModel(try JSONDecoder().decode(Qwen35TextConfiguration.self, from: Data(json.utf8)))
    model.update(parameters: model.parameters().mapValues { $0.asType(.bfloat16) })
    eval(model.parameters())
    return model
  }

  private struct Schedule {
    let name: String
    let tree: NativeDraftTree
    var layout: NativeDraftTree.Layout { tree.layout(count: tree.nodes.count) }
  }

  /// Three schedules over the same path `path[0] -> path[1] -> path[2]`; only the co-batched
  /// sibling slots differ. `decoys` are eight token ids none of which is on the path.
  private func schedules(path: [Int32], decoys: [Int32]) -> [Schedule] {
    var chain = NativeDraftTree()
    let c1 = chain.add(token: path[0], parent: nil, logProbability: -0.1)!
    let c2 = chain.add(token: path[1], parent: c1, logProbability: -0.1)!
    _ = chain.add(token: path[2], parent: c2, logProbability: -0.1)

    var star = NativeDraftTree()
    let s1 = star.add(token: path[0], parent: nil, logProbability: -0.1)!
    let sx = star.add(token: decoys[0], parent: nil, logProbability: -0.5)!
    let s2 = star.add(token: path[1], parent: s1, logProbability: -0.1)!
    let sy = star.add(token: decoys[1], parent: s1, logProbability: -0.6)!
    _ = star.add(token: decoys[2], parent: sx, logProbability: -0.7)
    _ = star.add(token: path[2], parent: s2, logProbability: -0.1)
    _ = star.add(token: decoys[3], parent: sy, logProbability: -0.8)

    var wide = NativeDraftTree()
    let w1 = wide.add(token: path[0], parent: nil, logProbability: -0.1)!
    let wa = wide.add(token: decoys[4], parent: nil, logProbability: -0.4)!
    let wb = wide.add(token: decoys[5], parent: nil, logProbability: -0.5)!
    let w2 = wide.add(token: path[1], parent: w1, logProbability: -0.1)!
    _ = wide.add(token: decoys[6], parent: wa, logProbability: -0.6)
    _ = wide.add(token: decoys[7], parent: wb, logProbability: -0.7)
    _ = wide.add(token: path[2], parent: w2, logProbability: -0.1)
    _ = wide.add(token: decoys[0], parent: w2, logProbability: -0.6)

    return [Schedule(name: "chain", tree: chain), Schedule(name: "star", tree: star), Schedule(name: "wide", tree: wide)]
  }

  private func decode(_ model: any LanguageModel, _ cache: [KVCache], _ token: Int32) -> [Float] {
    let logits = model(LMInput.Text(tokens: MLXArray([token])[.newAxis, 0...]), cache: cache, state: nil).logits[0, -1]
    let row = logits.asType(.float32)
    eval(row)
    return row.asArray(Float.self)
  }

  private func prefilled(_ model: any LanguageModel, _ prompt: [Int32]) throws -> [KVCache] {
    let cache = try model.newCache(parameters: nil)
    let output = model(LMInput.Text(tokens: MLXArray(prompt)[.newAxis, 0...]), cache: cache, state: nil).logits
    eval(output)
    eval(cache.flatMap { $0.state })
    return cache
  }

  /// Replaces every decoder layer's input norm with the capture norm, wherever the layers sit in
  /// the module tree. The returned closure restores the originals.
  private func installCaptures(_ model: Module) throws -> (count: Int, detach: () -> Void) {
    let modules = Dictionary(model.namedModules(), uniquingKeysWith: { first, _ in first })
    var originals: [(owner: Module, norm: RMSNorm)] = []
    for (path, module) in modules {
      let parts = path.split(separator: ".")
      guard parts.count >= 3, parts.last == "input_layernorm", parts[parts.count - 3] == "layers",
        let layer = Int(parts[parts.count - 2]), let norm = module as? RMSNorm, !(norm is NativeDFlashCaptureNorm),
        let owner = modules[parts.dropLast().joined(separator: ".")] else { continue }
      try owner.update(modules: ModuleChildren.unflattened(
        [("input_layernorm", NativeDFlashCaptureNorm(replacing: norm, capturedLayer: layer - 1))]), verify: .none)
      originals.append((owner, norm))
    }
    return (originals.count, {
      for entry in originals {
        try? entry.owner.update(modules: ModuleChildren.unflattened([("input_layernorm", entry.norm)]), verify: .none)
      }
    })
  }

  private static func sha(_ values: [Float]) -> String {
    let bytes = values.withUnsafeBufferPointer { Data(buffer: $0) }
    return SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
  }

  private struct Outcome {
    var schedules = 0, pathRowsEqualToDecoding = 0, pathRows = 0, layers = 0, hashesIdentical = true
    var compactedStateEqual = true, nextTokenEqual = true
  }

  /// The gate: for each schedule, the root and path rows of one tree verify equal plain one-token
  /// decoding bit for bit; the per-layer hidden hashes of those rows are identical across the
  /// schedules; and after keeping the path the cache equals the sequentially decoded cache.
  private func assertSchedules(_ model: any LanguageModel & Module, prompt: [Int32], root: Int32, path: [Int32],
    decoys: [Int32], follow: Int32, label: String) throws -> Outcome {
    // Plain decoding first, on the model's own compiled one-token path.
    let sequential = try prefilled(model, prompt)
    var reference = [decode(model, sequential, root)]
    for token in path { reference.append(decode(model, sequential, token)) }
    let sequentialState = sequential.map { $0.state }
    eval(sequentialState.flatMap { $0 })
    let sequentialNext = decode(model, sequential, follow)

    let captures = try installCaptures(model)
    defer { captures.detach() }
    var outcome = Outcome()
    var hashes: [[Int: String]] = []
    for schedule in schedules(path: path, decoys: decoys) {
      let cache = try prefilled(model, prompt)
      let hybrid = try #require(NativeDraftTreeTarget.hybridCaches(cache), "\(label): the gate needs a hybrid cache")
      let layout = schedule.layout
      let sink = NativeDFlashCaptureSink()
      let verification = try NativeDFlashCapture.$sink.withValue(sink) {
        try NativeDraftTreeTarget.verify(model: model, cache: hybrid, root: root, layout: layout)
      }
      let slots: [Int] = [0] + path.enumerated().compactMap { index, token in
        layout.tokens.indices.first { layout.tokens[$0] == token && layout.depths[$0] == index + 1 }.map { $0 + 1 }
      }
      #expect(slots.count == path.count + 1, "\(label)/\(schedule.name): the path rows were found")
      let rows = verification.logits.asType(.float32)
      eval(rows)
      let values = rows.asArray(Float.self), rowCount = layout.count + 1
      let vocabulary = values.count / rowCount
      var rowReport: [String] = []
      for (index, slot) in slots.enumerated() {
        let candidate = Array(values[(slot * vocabulary) ..< ((slot + 1) * vocabulary)])
        let equal = candidate == reference[index]
        #expect(equal, "\(label)/\(schedule.name): path row \(index) equals plain one-token decoding")
        outcome.pathRows += 1
        if equal { outcome.pathRowsEqualToDecoding += 1 }
        let worst = zip(candidate, reference[index]).map { abs($0 - $1) }.max() ?? 0
        rowReport.append("\(index):slot\(slot):\(equal ? "equal" : "maxdiff \(worst)")")
      }
      log(["check": "scheduleRows", "label": label, "schedule": schedule.name, "rows": rowCount, "pathRows": rowReport])
      var layerHashes: [Int: String] = [:]
      for (layer, capture) in sink.values {
        let flat = capture.asType(.float32)
        eval(flat)
        let buffer = flat.asArray(Float.self), height = buffer.count / rowCount
        var sliced: [Float] = []
        for slot in slots { sliced.append(contentsOf: buffer[(slot * height) ..< ((slot + 1) * height)]) }
        layerHashes[layer] = Self.sha(sliced)
      }
      hashes.append(layerHashes)
      outcome.layers = max(outcome.layers, layerHashes.count)

      // Keep the path: the cache must be the sequentially decoded cache.
      try NativeDraftTreeTarget.compact(hybrid, layout: layout, keep: slots)
      for (layer, (left, right)) in zip(cache.map { $0.state }, sequentialState).enumerated() {
        let equal = left.count == right.count && zip(left, right).allSatisfy { Self.same($0, $1) }
        #expect(equal, "\(label)/\(schedule.name): layer \(layer) state after keeping the path equals plain decoding")
        if !equal { outcome.compactedStateEqual = false }
      }
      captures.detach()
      let next = decode(model, cache, follow) == sequentialNext
      #expect(next, "\(label)/\(schedule.name): the next token's logits after the kept path equal plain decoding")
      if !next { outcome.nextTokenEqual = false }
      _ = try installCaptures(model)
      outcome.schedules += 1
    }
    for other in hashes.dropFirst() {
      let same = other == hashes[0] && !other.isEmpty
      #expect(same, "\(label): per-layer hidden hashes of the path rows are identical across schedules")
      if !same { outcome.hashesIdentical = false }
    }
    return outcome
  }

  /// The shipped dtype. A float32 model decodes its one-token steps on another conv kernel and a
  /// compiled trace whose float32 rounding differs from the multi-row forward by design.
  @Test func threeSchedulesEqualPlainDecodingOnTheHybridFixture() throws {
    MetalLibraryAnchor.register
    let model = try Self.fixture()
    let outcome = try assertSchedules(model, prompt: [3, 17, 42, 8, 29, 6], root: 5, path: [11, 12, 13],
      decoys: [41, 42, 43, 44, 51, 52, 53, 54], follow: 14, label: "fixture")
    log(["check": "hybridSchedules", "fixture": true, "schedules": outcome.schedules, "pathRows": outcome.pathRows,
      "pathRowsEqualToDecoding": outcome.pathRowsEqualToDecoding, "layers": outcome.layers,
      "hashesIdentical": outcome.hashesIdentical, "compactedStateEqual": outcome.compactedStateEqual,
      "nextTokenEqual": outcome.nextTokenEqual])
  }

  // MARK: Real gate (env-gated, never downloads)

  @Test func threeSchedulesEqualPlainDecodingOnARealHybridTarget() async throws {
    guard let folder = ProcessInfo.processInfo.environment["ORVLET_ROW2225_HYBRID_TREE_FOLDER"] else {
      print("skipped: set ORVLET_ROW2225_HYBRID_TREE_FOLDER to an installed hybrid (Gated-DeltaNet) MLX folder")
      return
    }
    MetalLibraryAnchor.register
    let selection = try await LocalMLXModel.inspect(URL(fileURLWithPath: folder, isDirectory: true))
    let context = try await LLMModelFactory.shared._load(configuration: selection.loadConfiguration.resolved,
      tokenizerLoader: NativeMLXTokenizerLoader())
    let model = try #require(context.model as? (any LanguageModel & Module))
    let text = ProcessInfo.processInfo.environment["ORVLET_ROW2225_PROMPT"]
      ?? "def lru_cache(maxsize):\n    \"\"\"Return a decorator that caches results using a least recently used policy.\"\"\"\n    cache = {}\n    order = []\n"
    let encoded = context.tokenizer.encode(text: text, addSpecialTokens: false).map(Int32.init)
    let prompt = Array(encoded.dropLast()), root = encoded.last!

    // The path is the model's own greedy continuation; the decoys are its runner-up tokens.
    func ranked(_ row: [Float]) -> [Int32] {
      row.indices.sorted { row[$0] > row[$1] }.prefix(12).map(Int32.init)
    }
    let probe = try prefilled(model, prompt)
    var path: [Int32] = [], decoys: [Int32] = []
    var row = decode(model, probe, root)
    for _ in 0 ..< 3 {
      let order = ranked(row)
      path.append(order[0])
      decoys.append(contentsOf: order[1 ... 4])
      row = decode(model, probe, order[0])
    }
    let follow = ranked(row)[0]
    decoys = Array(decoys.filter { !path.contains($0) }.uniqued().prefix(8))
    try #require(decoys.count == 8, "eight decoy tokens off the path")

    let outcome = try assertSchedules(model, prompt: prompt, root: root, path: path, decoys: decoys, follow: follow,
      label: "real")
    let recurrentLayers = try model.newCache(parameters: nil).filter { type(of: $0) == MambaCache.self }.count
    log(["check": "realHybridSchedules", "model": selection.identity, "promptTokens": prompt.count + 1,
      "recurrentLayers": recurrentLayers, "schedules": outcome.schedules, "pathRows": outcome.pathRows,
      "pathRowsEqualToDecoding": outcome.pathRowsEqualToDecoding, "layers": outcome.layers,
      "hashesIdentical": outcome.hashesIdentical, "compactedStateEqual": outcome.compactedStateEqual,
      "nextTokenEqual": outcome.nextTokenEqual, "path": path.map(Int.init), "decoys": decoys.map(Int.init)])
  }
}

private extension Array where Element: Hashable {
  func uniqued() -> [Element] {
    var seen = Set<Element>()
    return filter { seen.insert($0).inserted }
  }
}
