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

/// Row 2225 (specs/orvlet-engine-dynamic-draft-trees.md, "Row 2225: schedule-independent
/// verification"): verifying the same tokens under three different draft-tree schedules gives
/// identical logits and identical per-layer hidden-state hashes — attention positions and masks
/// come from the tree's depths alone, and every routed expert runs row-independently. The fixture
/// test runs anywhere; the real gates are env-gated and never download:
///   ORVLET_DRAFT_TREE_TARGET=<installed Qwen3 target>       (no head needed)
///   ORVLET_ROW2225_MOE_FOLDER=<installed mixture-of-experts target>
struct NativeDraftTreeScheduleIndependenceRow2225Tests {
  private func log(_ value: [String: Any]) {
    let data = try! JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])
    print("[row2225] " + String(decoding: data, as: UTF8.self))
  }

  private static func sha(_ array: MLXArray) -> String {
    let values = array.asType(.float32)
    eval(values)
    let bytes = values.asArray(Float.self).withUnsafeBufferPointer { Data(buffer: $0) }
    return SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
  }

  /// The decoder-layer paths of `model.layers.*`, used to size the capture installation.
  private func layerPaths(_ model: Module) -> [Int] {
    model.namedModules().compactMap { entry -> Int? in
      let path = entry.0
      guard path.hasPrefix("model.layers."), path.hasSuffix(".input_layernorm") else { return nil }
      return Int(path.dropFirst("model.layers.".count).dropLast(".input_layernorm".count))
    }.sorted()
  }

  /// Replaces every decoder layer's input norm (and the final norm) with the DFlash capture norm,
  /// so each layer's output is recorded per forward: one hash per layer. The returned closure
  /// restores the originals.
  private func installCaptures(_ model: Module) throws -> (() -> Void) {
    let modules = Dictionary(model.namedModules(), uniquingKeysWith: { first, _ in first })
    var originals: [(owner: Module, key: String, norm: RMSNorm)] = []
    func replace(_ path: String, key: String, capturedLayer: Int) throws {
      guard let norm = modules[path] as? RMSNorm, !(norm is NativeDFlashCaptureNorm) else { return }
      let parts = path.split(separator: ".")
      let ownerPath = parts.dropLast().joined(separator: ".")
      guard !ownerPath.isEmpty, let owner = modules[String(ownerPath)] else { return }
      try owner.update(modules: ModuleChildren.unflattened(
        [(key, NativeDFlashCaptureNorm(replacing: norm, capturedLayer: capturedLayer))]), verify: .none)
      originals.append((owner, key, norm))
    }
    for id in layerPaths(model) {
      try replace("model.layers.\(id).input_layernorm", key: "input_layernorm", capturedLayer: id - 1)
    }
    // The final norm is a nice-to-have capture; some model roots expose it in a way that refuses
    // child updates, and the decoder-layer captures are the acceptance.
    try? replace("model.norm", key: "norm", capturedLayer: Int.max)
    return {
      for entry in originals {
        try? entry.owner.update(modules: ModuleChildren.unflattened([(entry.key, entry.norm)]), verify: .none)
      }
    }
  }

  private struct Schedule {
    let name: String
    let tree: NativeDraftTree
    var layout: NativeDraftTree.Layout { tree.layout(count: tree.nodes.count) }
  }

  /// Three schedules over the SAME path (tokens 11 → 12 → 13 at depths 1, 2, 3 under the root):
  /// only the co-batched sibling slots differ, and the decoys use disjoint token ids.
  private func schedules() -> [Schedule] {
    var chain = NativeDraftTree()
    let c1 = chain.add(token: 11, parent: nil, logProbability: -0.1)!
    let c2 = chain.add(token: 12, parent: c1, logProbability: -0.1)!
    _ = chain.add(token: 13, parent: c2, logProbability: -0.1)

    var star = NativeDraftTree()
    let s1 = star.add(token: 11, parent: nil, logProbability: -0.1)!
    let sx = star.add(token: 41, parent: nil, logProbability: -0.5)!
    let s2 = star.add(token: 12, parent: s1, logProbability: -0.1)!
    let sy = star.add(token: 42, parent: s1, logProbability: -0.6)!
    _ = star.add(token: 43, parent: sx, logProbability: -0.7)
    _ = star.add(token: 13, parent: s2, logProbability: -0.1)
    _ = star.add(token: 44, parent: sy, logProbability: -0.8)

    var wide = NativeDraftTree()
    let w1 = wide.add(token: 11, parent: nil, logProbability: -0.1)!
    let wa = wide.add(token: 51, parent: nil, logProbability: -0.4)!
    let wb = wide.add(token: 52, parent: nil, logProbability: -0.5)!
    let w2 = wide.add(token: 12, parent: w1, logProbability: -0.1)!
    _ = wide.add(token: 53, parent: wa, logProbability: -0.6)
    _ = wide.add(token: 54, parent: wb, logProbability: -0.7)
    _ = wide.add(token: 13, parent: w2, logProbability: -0.1)
    _ = wide.add(token: 55, parent: w2, logProbability: -0.6)

    return [Schedule(name: "chain", tree: chain), Schedule(name: "star", tree: star),
            Schedule(name: "wide", tree: wide)]
  }

  /// The path slots of a layout: (token, depth) identifies each row unambiguously because the
  /// decoys use disjoint token ids.
  private func pathSlots(_ layout: NativeDraftTree.Layout) -> [Int] {
    [11, 12, 13].enumerated().compactMap { index, token in
      layout.tokens.indices.first { layout.tokens[$0] == token && layout.depths[$0] == index + 1 }
    }
  }

  /// One prompt prefill, then this schedule's tree verify: the path rows' logits and every
  /// captured per-layer hidden hash.
  private func verify(_ model: any LanguageModel, prompt: [Int32], root: Int32, schedule: Schedule)
    throws -> (logits: [[Float]], hashes: [String: String]) {
    let cache = try model.newCache(parameters: nil)
    _ = model(LMInput.Text(tokens: MLXArray(prompt)[.newAxis, 0...]), cache: cache, state: nil)
    let plain = try #require(NativeDraftTreeTarget.plainCaches(cache), "the schedule gate needs plain caches")
    let layout = schedule.layout
    let sink = NativeDFlashCaptureSink()
    let verification = try NativeDFlashCapture.$sink.withValue(sink) {
      try NativeDraftTreeTarget.verify(model: model, cache: plain, root: root, layout: layout, gathered: true)
    }
    let slots = pathSlots(layout)
    guard slots.count == 3 else {
      throw CoreFailure(code: "provider_failure", message: "\(schedule.name): the three path rows were not found")
    }
    let rows = verification.logits.asType(.float32)
    eval(rows)
    let values = rows.asArray(Float.self)
    let rowCount = layout.count + 1
    let vocabulary = values.count / rowCount
    // Matrix row 0 is the round root; the layout's node i sits at matrix row i + 1.
    let logits: [[Float]] = slots.map { node -> [Float] in
      let row = node + 1
      return Array(values[(row * vocabulary) ..< ((row + 1) * vocabulary)])
    }
    // The row's claim is about the PATH rows: hash only the root plus the three path rows of
    // each captured layer — the decoy rows carry schedule-private tokens and can never match.
    let pathRows = [0] + slots.map { $0 + 1 }
    var hashes: [String: String] = [:]
    for (layer, capture) in sink.values {
      let flat = capture.asType(.float32)
      eval(flat)
      let buffer = flat.asArray(Float.self)
      let height = buffer.count / rowCount
      var sliced = [Float]()
      for row in pathRows { sliced.append(contentsOf: buffer[(row * height) ..< ((row + 1) * height)]) }
      hashes[String(layer)] = Self.sha(MLXArray(sliced))
    }
    return (logits, hashes)
  }

  private func assertThreeSchedulesIdentical(_ model: any LanguageModel, prompt: [Int32], root: Int32,
    label: String) throws -> (pathRows: Int, layers: Int) {
    var runs: [(name: String, logits: [[Float]], hashes: [String: String])] = []
    for schedule in schedules() {
      let result = try verify(model, prompt: prompt, root: root, schedule: schedule)
      let captured = result.hashes.count
      #expect(captured >= 8, "captured \(captured) layers on schedule \(schedule.name) under \(label)")
      runs.append((schedule.name, result.logits, result.hashes))
    }
    let reference = runs[0]
    for other in runs.dropFirst() {
      let names = reference.name + "/" + other.name
      #expect(reference.hashes.keys.sorted() == other.hashes.keys.sorted(), "captured layers differ: \(names)")
      for row in 0 ..< 3 {
        let equal = reference.logits[row] == other.logits[row]
        #expect(equal, "path row \(row) logits differ between \(names)")
      }
      for (layer, hash) in reference.hashes {
        let same = other.hashes[layer] == hash
        #expect(same, "layer \(layer) hidden hash differs between \(names)")
      }
    }
    return (3, reference.hashes.count)
  }

  @Test
  func threeSchedulesVerifyTheSameTokensIdenticallyOnTheFixture() throws {
    MetalLibraryAnchor.register
    let model = try SeededTreeFixture.target()
    let detach = try installCaptures(model)
    defer { detach() }
    let result = try assertThreeSchedulesIdentical(model, prompt: [3, 7, 11], root: 5, label: "fixture")
    log(["check": "schedules", "fixture": true, "pathRows": result.pathRows, "layers": result.layers,
      "identical": true])
  }

  // MARK: Real gates (env-gated, never download)

  @Test func realQwen3TargetThreeScheduleIdentity() async throws {
    guard let targetPath = ProcessInfo.processInfo.environment["ORVLET_DRAFT_TREE_TARGET"] else {
      print("skipped: set ORVLET_DRAFT_TREE_TARGET to an installed Qwen3 target folder")
      return
    }
    MetalLibraryAnchor.register
    let selection = try await LocalMLXModel.inspect(URL(fileURLWithPath: targetPath, isDirectory: true))
    let context = try await LLMModelFactory.shared._load(configuration: selection.loadConfiguration.resolved,
      tokenizerLoader: NativeMLXTokenizerLoader())
    guard let qwen = context.model as? Qwen3Model else {
      print("skipped: the schedule gate needs a Qwen3 text target")
      return
    }
    // The verify needs emitted features; any two decoder layers provide them and identity does not
    // depend on which two. No head is required.
    qwen.orvletAuxiliaryHiddenLayers = [1, 2]
    let detach = try installCaptures(qwen)
    defer { detach() }
    let result = try assertThreeSchedulesIdentical(qwen, prompt: [2, 4, 6], root: 5, label: "real")
    log(["check": "realSchedules", "model": selection.identity, "pathRows": result.pathRows,
      "layers": result.layers, "identical": true])
  }

  /// What the gathered verify costs against the masked one on a real plain target: the median of
  /// five nine-row tree verifies at each context. A measurement, not a gate.
  ///   ORVLET_ROW2225_TIMING_TARGET=<installed Qwen3 target> [ORVLET_ROW2225_TIMING_CONTEXTS=512,2048]
  @Test func gatheredVerifyCostOnARealQwen3Target() async throws {
    guard let targetPath = ProcessInfo.processInfo.environment["ORVLET_ROW2225_TIMING_TARGET"] else {
      print("skipped: set ORVLET_ROW2225_TIMING_TARGET to an installed Qwen3 target folder")
      return
    }
    MetalLibraryAnchor.register
    let selection = try await LocalMLXModel.inspect(URL(fileURLWithPath: targetPath, isDirectory: true))
    let context = try await LLMModelFactory.shared._load(configuration: selection.loadConfiguration.resolved,
      tokenizerLoader: NativeMLXTokenizerLoader())
    guard let qwen = context.model as? Qwen3Model else {
      print("skipped: the timing needs a Qwen3 text target")
      return
    }
    qwen.orvletAuxiliaryHiddenLayers = [1, 2]
    let layout = schedules()[2].layout
    let contexts = (ProcessInfo.processInfo.environment["ORVLET_ROW2225_TIMING_CONTEXTS"] ?? "512,2048")
      .split(separator: ",").compactMap { Int($0) }
    for length in contexts {
      let prompt = (0 ..< length).map { Int32(1000 + ($0 * 37) % 5000) }
      let cache = try qwen.newCache(parameters: nil)
      let warm = qwen(LMInput.Text(tokens: MLXArray(prompt)[.newAxis, 0...]), cache: cache, state: nil).logits
      eval(warm)
      let plain = try #require(NativeDraftTreeTarget.plainCaches(cache))
      func median(gathered: Bool) throws -> Double {
        var samples: [Double] = []
        for round in 0 ..< 7 {
          let start = DispatchTime.now().uptimeNanoseconds
          _ = try NativeDraftTreeTarget.verify(model: qwen, cache: plain, root: 5, layout: layout, gathered: gathered)
          let elapsed = Double(DispatchTime.now().uptimeNanoseconds - start) / 1e6
          NativeDraftTreeTarget.compact(plain, appended: layout.count + 1, keep: [])
          eval(plain.flatMap { $0.state })
          if round >= 2 { samples.append(elapsed) }
        }
        return samples.sorted()[samples.count / 2]
      }
      let masked = try median(gathered: false), exact = try median(gathered: true)
      log(["check": "gatheredCost", "model": selection.identity, "context": length, "rows": layout.count + 1,
        "maskedMilliseconds": masked, "gatheredMilliseconds": exact, "ratio": exact / masked])
    }
  }

  @Test func routedExpertsRunRowIndependentlyOnARealMoE() async throws {
    guard let folder = ProcessInfo.processInfo.environment["ORVLET_ROW2225_MOE_FOLDER"] else {
      print("skipped: set ORVLET_ROW2225_MOE_FOLDER to an installed mixture-of-experts target")
      return
    }
    MetalLibraryAnchor.register
    let selection = try await LocalMLXModel.inspect(URL(fileURLWithPath: folder, isDirectory: true))
    let context = try await LLMModelFactory.shared._load(configuration: selection.loadConfiguration.resolved,
      tokenizerLoader: NativeMLXTokenizerLoader())
    let model = context.model
    let tokens: [Int32] = [2, 4, 6, 8, 10, 12, 14, 16]

    // The reference for every row: plain decoding, one token at a time.
    let sequential = try model.newCache(parameters: nil)
    let references: [[Float]] = tokens.map { token in
      let row = model(LMInput.Text(tokens: MLXArray([token])[.newAxis]), cache: sequential, state: nil).logits[0, -1]
        .asType(.float32)
      eval(row)
      return row.asArray(Float.self)
    }

    // Row-independence: inside a width-w verify block, row i must equal the one-token decode of
    // the same token at the same position — later rows and extra width never change it, which is
    // what routed experts running row-independently means at model level. The block runs as the
    // engine's verify runs it: each row attends its own prefix (`NativeRowExactAttentionCache`)
    // and a recurrent layer steps one token at a time. (The earlier gate compared a plain prefill
    // chunk with prefix forwards of other widths and sliced one row into `width` pieces: it
    // measured the attention kernel's width switch, and could not pass.)
    for width in [2, 4, 8] {
      let cache = try model.newCache(parameters: nil)
      let output = OrvletGatedDeltaKernel.$sequentialSteps.withValue(true) {
        model(LMInput.Text(tokens: MLXArray(Array(tokens[0 ..< width]))[.newAxis]),
          cache: NativeRowExactAttentionCache.wrapping(cache), state: nil).logits[0]
      }
      eval(output)
      let values = output.asType(.float32).asArray(Float.self)
      let size = values.count / width
      var equalRows = 0
      for row in 0 ..< width {
        let slice = Array(values[(row * size) ..< ((row + 1) * size)])
        let equal = slice == references[row]
        #expect(equal, "row \(row) inside width \(width) must be bitwise equal to its one-token decode")
        if equal { equalRows += 1 }
      }
      log(["check": "rowIndependence", "width": width, "equalRows": equalRows])
    }
    log(["check": "moe", "model": selection.identity, "rows": tokens.count])
  }
}
