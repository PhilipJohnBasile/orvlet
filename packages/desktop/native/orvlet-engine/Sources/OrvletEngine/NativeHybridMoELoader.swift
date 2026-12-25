// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 2358: the hybrid MoE manifest consumed by a loader
// (specs/orvlet-engine-hybrid-moe-lookaside.md, §1).
//
// `NativeHybridMoEManifest` is the admission contract: it validates `hybrid_moe.json` against the
// checkpoint's tensor names and computes the router remap. This file is the consuming half. It
// admits the manifest for a safetensors folder (hashing the index when the manifest pins one),
// turns the kept-expert map into the weight transform a pruned checkpoint needs (drop pruned routed
// experts, gather router rows, slice stacked banks), and loads the pruned checkpoint through the
// engine's ordinary MLX loader with that transform in place. Without a manifest nothing changes;
// a malformed or mismatched manifest refuses with a reason and never falls back silently.

import CryptoKit
import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN

/// The admitted hybrid manifest as an MLX loader uses it: the admission value plus the weight
/// transform. Built before any weight is mapped, so a bad prune refuses at inspection time.
struct NativeHybridMoEPlan: Sendable, Equatable {
  let admission: NativeHybridMoEAdmission

  var manifest: NativeHybridMoEManifest { admission.manifest }
  var sourceIndexSHA256: String? { admission.sourceIndexSHA256 }
  var tensorNames: [String] { admission.tensorNames }
  /// Every layer the manifest keeps experts for, sorted.
  var layers: [Int] { admission.layers }

  static func admit(directory: URL, config: [String: Any]? = nil) throws -> NativeHybridMoEPlan? {
    try NativeHybridMoEAdmission.admit(directory: directory, config: config).map(Self.init(admission:))
  }

  static func layerIndex(in name: String) -> Int? { NativeHybridMoEPrune.layerIndex(in: name) }

  // MARK: Weight transform

  var prune: NativeHybridMoEPrune { NativeHybridMoEPrune(manifest: manifest) }

  /// Applies the plan to one layer's loaded weights through `NativeHybridMoEPrune`: pruned routed
  /// experts are dropped, router rows are gathered into kept order, and a stacked expert bank that
  /// still carries the unpruned count is sliced along its expert axis. Every other tensor passes
  /// through untouched, including the shared expert. A kept expert missing from the dictionary is
  /// refused.
  func apply(to weights: [String: MLXArray], layer: Int) throws -> [String: MLXArray] {
    let prune = self.prune
    let kept = prune.keptExperts(layer: layer)
    let rowIndices = MLXArray(kept.map(Int32.init))
    var output: [String: MLXArray] = [:]
    var decisions: [String: NativeHybridMoEPrune.Decision] = [:]
    output.reserveCapacity(weights.count)
    for (name, value) in weights {
      let decision = try prune.decision(name: name, dims: value.shape)
      decisions[name] = decision
      switch decision {
      case .drop: continue
      case .keep: output[name] = value
      case .gatherRows(let rows): output[name] = value.take(MLXArray(rows.map(Int32.init)), axis: 0)
      case .slice(let rows): output[name] = value.take(MLXArray(rows.map(Int32.init)), axis: 0)
      }
    }
    try prune.verifyCoverage(names: Array(weights.keys), decisions: decisions)
    return output
  }

  /// `apply` for a whole checkpoint: each layer's kept map comes from the manifest, so a per-layer
  /// prune is honoured. Names that belong to no layer (embeddings, final norm, head) pass through.
  func applyPerLayer(to weights: [String: MLXArray]) throws -> [String: MLXArray] {
    var byLayer: [Int: [String: MLXArray]] = [:]
    var passthrough: [String: MLXArray] = [:]
    for (name, value) in weights {
      if let layer = Self.layerIndex(in: name) {
        byLayer[layer, default: [:]][name] = value
      } else {
        passthrough[name] = value
      }
    }
    var output = passthrough
    for (layer, values) in byLayer {
      let routed = values.keys.contains {
        NativeHybridMoEPrune.expertID(in: $0) != nil || NativeHybridMoEPrune.isStackedRoutedBank($0)
      }
      guard routed else {
        output.merge(values) { _, new in new }
        continue
      }
      output.merge(try apply(to: values, layer: layer)) { _, new in new }
    }
    return output
  }

  /// Loads an admitted pruned checkpoint through the engine's ordinary MLX loader, with the plan's
  /// transform applied between the safetensors read and the model update. The model is constructed
  /// from the pruned `config.json`, so `admit` has already refused a config that disagrees.
  static func load(_ selected: LocalMLXModel) async throws -> ModelContainer {
    let config = (try? Data(contentsOf: selected.directory.appendingPathComponent("config.json")))
      .flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } ?? [:]
    guard let plan = try admit(directory: selected.directory, config: config) else {
      return try await EngineVisionLoader.load(selected, loader: .language)
    }
    let loading = OrvletWeightLoading { model, weightURLs, perLayerQuantization in
      guard perLayerQuantization == nil else {
        throw CoreFailure(
          code: "unavailable_capability",
          message: "A hybrid MoE manifest cannot be combined with load-time weight quantization.")
      }
      var weights: [String: MLXArray] = [:]
      var metadata: [String: String] = [:]
      for url in weightURLs {
        let (arrays, fileMetadata) = try loadArraysAndMetadata(url: url, stream: .gpu)
        weights.merge(arrays) { _, new in new }
        metadata.merge(fileMetadata) { _, new in new }
      }
      weights = model.sanitize(weights: weights, metadata: metadata)
      weights = try plan.applyPerLayer(to: weights)
      try model.update(parameters: ModuleParameters.unflattened(weights), verify: [.all])
      weights = [:]
      try model.prepare()
      eval(model)
    }
    return try await LLMModelFactory.$orvletWeightLoading.withValue(loading) {
      try await EngineVisionLoader.load(selected, loader: .language)
    }
  }

}

// MARK: - Synthetic 4-expert -> 3-expert model

/// A tiny Mistral-style sparse MoE with per-expert tensors, for the row 2358 acceptance: four
/// experts, a router over four, a shared expert and a SwiGLU expert bank, all deterministic random
/// weights. It loads through the same plan transform a real pruned checkpoint uses, so the test can
/// compare its logits with a model built from an independently hand-pruned weight dictionary.
final class NativeHybridMoEMini {
  struct Config: Sendable {
    var vocabulary = 64
    var hidden = 16
    var intermediate = 12
    var experts = 4
    var topK = 2
    var sharedIntermediates = 8
  }

  let config: Config
  let embedding: MLXArray
  let router: MLXArray
  /// `[kept, hidden, intermediate]` in kept order.
  let gate: MLXArray
  let up: MLXArray
  let down: MLXArray
  let sharedGate: MLXArray
  let sharedUp: MLXArray
  let sharedDown: MLXArray
  let norm: MLXArray
  let head: MLXArray

  /// Deterministic weight dictionary with `experts` routed experts and one router over them.
  static func make(_ c: Config, seed: UInt64 = 2358) -> [String: MLXArray] {
    var state = seed &* 6_364_136_223_846_793_005 &+ 1_442_695_040_888_963_407
    func next() -> Float {
      state = state &* 6_364_136_223_846_793_005 &+ 1_442_695_040_888_963_407
      return Float(Int32(truncatingIfNeeded: state >> 33)) / Float(Int32.max) * 0.4 - 0.2
    }
    func array(_ shape: [Int]) -> MLXArray {
      let count = shape.reduce(1, *)
      return MLXArray((0..<count).map { _ in next() }).reshaped(shape)
    }
    var tensors: [String: MLXArray] = [
      "model.embed_tokens.weight": array([c.vocabulary, c.hidden]),
      "model.norm.weight": MLXArray([Float](repeating: 1, count: c.hidden)),
      "model.layers.0.router.weight": array([c.experts, c.hidden]),
      "model.layers.0.shared_expert.gate_proj.weight": array([c.hidden, c.sharedIntermediates]),
      "model.layers.0.shared_expert.up_proj.weight": array([c.hidden, c.sharedIntermediates]),
      "model.layers.0.shared_expert.down_proj.weight": array([c.sharedIntermediates, c.hidden]),
      "lm_head.weight": array([c.vocabulary, c.hidden]),
    ]
    for expert in 0..<c.experts {
      tensors["model.layers.0.experts.\(expert).gate_proj.weight"] = array([c.hidden, c.intermediate])
      tensors["model.layers.0.experts.\(expert).up_proj.weight"] = array([c.hidden, c.intermediate])
      tensors["model.layers.0.experts.\(expert).down_proj.weight"] = array([c.intermediate, c.hidden])
    }
    return tensors
  }

  /// Stacks a pruned per-expert dictionary into one model. `kept` orders the stacked bank, so the
  /// router's gathered rows and the bank stay aligned even when the kept ids are not 0..<n.
  init(config: Config, weights tensors: [String: MLXArray], kept: [Int]) throws {
    func tensor(_ name: String) throws -> MLXArray {
      guard let value = tensors[name] else {
        throw NativeHybridMoEPrune.PruneError.missingTensor(name)
      }
      return value
    }
    func stack(_ role: String) throws -> MLXArray {
      var rows: [MLXArray] = []
      for expert in kept {
        rows.append(try tensor("model.layers.0.experts.\(expert).\(role).weight")
          .expandedDimensions(axis: 0))
      }
      return concatenated(rows, axis: 0)
    }
    self.config = config
    embedding = try tensor("model.embed_tokens.weight")
    router = try tensor("model.layers.0.router.weight")
    gate = try stack("gate_proj"); up = try stack("up_proj"); down = try stack("down_proj")
    sharedGate = try tensor("model.layers.0.shared_expert.gate_proj.weight")
    sharedUp = try tensor("model.layers.0.shared_expert.up_proj.weight")
    sharedDown = try tensor("model.layers.0.shared_expert.down_proj.weight")
    norm = try tensor("model.norm.weight")
    head = try tensor("lm_head.weight")
  }

  /// One forward over `tokens`, returning the last position's logits. Routing is softmax over the
  /// model's own router rows (the pruned model's rows are the kept ones), top-k by partition, and
  /// the selected weights are renormalised when `renormalize` is set — the manifest's §1 rule.
  func logits(_ tokens: [Int], renormalize: Bool = true) -> MLXArray {
    let ids = MLXArray(tokens.map(Int32.init))
    let x = embedding.take(ids, axis: 0)
    let probabilities = softmax(matmul(rmsNorm(x), router.transposed(1, 0)), axis: -1)
    let k = config.topK
    let indices = argPartition(probabilities, kth: probabilities.dim(-1) - k, axis: -1)[
      .ellipsis, (probabilities.dim(-1) - k)...]
    var routeWeights = takeAlong(probabilities, indices, axis: -1)
    if renormalize { routeWeights = routeWeights / routeWeights.sum(axis: -1, keepDims: true) }
    // The mixture is summed over every kept expert with a per-token weight (zero for experts the
    // token did not route to), so a pruned model's bank needs no index arithmetic to compare.
    var routed: MLXArray?
    for expert in 0..<gate.dim(0) {
      let row = gate.take(MLXArray([Int32(expert)]), axis: 0).squeezed(axis: 0)
      let upRow = up.take(MLXArray([Int32(expert)]), axis: 0).squeezed(axis: 0)
      let downRow = down.take(MLXArray([Int32(expert)]), axis: 0).squeezed(axis: 0)
      let output = matmul(silu(matmul(x, row)) * matmul(x, upRow), downRow)
      let chosen = (indices .== Int32(expert)).asType(.float32)
      let weight = (chosen * routeWeights).sum(axis: -1)
      let contribution = output * weight.expandedDimensions(axis: -1)
      routed = routed.map { $0 + contribution } ?? contribution
    }
    let shared = matmul(
      silu(matmul(x, sharedGate)) * matmul(x, sharedUp), sharedDown)
    let y = x + (routed ?? MLXArray.zeros(x.shape)) + shared
    // The documented interface is the last position's vector, so a caller compares one vocabulary
    // row per prompt.
    let all = matmul(rmsNorm(y), head.transposed(1, 0))
    return all[tokens.count - 1]
  }

  private func rmsNorm(_ x: MLXArray) -> MLXArray {
    x * rsqrt((x * x).mean(axis: -1, keepDims: true) + 1e-6)
  }

  private func matmul(_ x: MLXArray, _ w: MLXArray) -> MLXArray { MLX.matmul(x, w) }
}
