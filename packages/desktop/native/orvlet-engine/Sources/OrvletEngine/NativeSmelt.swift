// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import MLXNN

/// Smelt: a load profile that keeps a fixed share of each sparse layer's experts resident
/// (specs/vmlx-model-conversions.md, "Smelt partial-expert loading").
///
/// After the checkpoint loads, every mixture-of-experts block (`mlp.gate` router plus `mlp.switch_mlp`
/// expert stacks) keeps the experts with the largest router-row norms, ties broken by index, and
/// drops the others' weights. The router keeps only the matching rows, so routing chooses among
/// resident experts only: the dropped experts are removed, never treated as zero-valued weights.
/// The checkpoint on disk is unchanged; a full load is the default.
enum NativeSmelt {
  static let shares: Set<Int> = [25, 50]
  /// Model types whose sparse blocks are a `gate` router over a `switch_mlp` expert stack and whose
  /// routing takes the top-k of the router's own outputs (no expert-count constant in the graph).
  static let modelTypes: Set<String> = ["olmoe", "qwen3_moe"]

  struct Report: Codable, Equatable, Sendable {
    let share: Int
    let sparseLayers: Int
    let totalExperts: Int
    let residentExperts: Int
    let expertsPerToken: Int
    /// Resident expert indices of the first sparse layer (each layer has its own subset).
    let firstLayerExperts: [Int]
    let droppedBytes: Int
  }

  /// Checks the profile against the checkpoint's own configuration before anything loads, so a
  /// refusal leaves the resident model untouched.
  static func validate(configuration: [String: Any]?, share: Int) throws -> (experts: Int, perToken: Int) {
    guard shares.contains(share) else {
      throw CoreFailure(code: "invalid_input", message: "expertShare must be 25 or 50 (percent of each layer's experts).")
    }
    guard let configuration, let type = configuration["model_type"] as? String, modelTypes.contains(type) else {
      throw CoreFailure(code: "unavailable_capability",
        message: "Partial-expert loading is available for verified MLX text mixture-of-experts models (OLMoE, Qwen3 MoE) only.")
    }
    guard let experts = configuration["num_experts"] as? Int, let perToken = configuration["num_experts_per_tok"] as? Int,
      experts > 1, perToken > 0 else {
      throw CoreFailure(code: "unavailable_capability", message: "The model configuration does not declare its experts.")
    }
    if let only = configuration["mlp_only_layers"] as? [Int], !only.isEmpty {
      throw CoreFailure(code: "unavailable_capability", message: "Models with dense-only layers are not qualified for partial-expert loading.")
    }
    guard resident(experts: experts, share: share) >= perToken else {
      throw CoreFailure(code: "unavailable_capability",
        message: "\(share)% of \(experts) experts is fewer than the \(perToken) experts each token uses.")
    }
    return (experts, perToken)
  }

  static func resident(experts: Int, share: Int) -> Int { max(1, experts * share / 100) }

  /// The resident subset for one router: the `count` rows with the largest L2 norm, in index order.
  static func subset(rowNorms: [Float], count: Int) -> [Int] {
    let ranked = rowNorms.indices.sorted { rowNorms[$0] != rowNorms[$1] ? rowNorms[$0] > rowNorms[$1] : $0 < $1 }
    return Array(ranked.prefix(count)).sorted()
  }

  /// Applies the profile to a loaded model in place and reports what is resident.
  static func apply(to model: Module, share: Int, experts: Int, perToken: Int) throws -> Report {
    let keep = resident(experts: experts, share: share)
    let modules = Dictionary(model.namedModules(), uniquingKeysWith: { first, _ in first })
    let blocks = modules.keys.filter { $0.hasSuffix(".mlp") && modules[$0 + ".gate"] != nil && modules[$0 + ".switch_mlp"] != nil }
      .sorted { lhs, rhs in layerIndex(lhs) < layerIndex(rhs) }
    guard !blocks.isEmpty else {
      throw CoreFailure(code: "unavailable_capability", message: "The loaded model has no router and expert stack to reduce.")
    }
    let parameters = Dictionary(model.parameters().flattened(), uniquingKeysWith: { first, _ in first })
    var updates: [String: MLXArray] = [:]
    var firstLayer: [Int] = []
    var dropped = 0
    for block in blocks {
      let gatePath = block + ".gate"
      let router: MLXArray
      if let quantized = modules[gatePath] as? QuantizedLinear {
        router = dequantized(quantized.weight, scales: quantized.scales, biases: quantized.biases,
          groupSize: quantized.groupSize, bits: quantized.bits, mode: quantized.mode)
      } else if let linear = modules[gatePath] as? Linear {
        router = linear.weight
      } else {
        throw CoreFailure(code: "unavailable_capability", message: "\(gatePath) is not a linear router.")
      }
      guard router.dim(0) == experts else {
        throw CoreFailure(code: "unavailable_capability", message: "\(gatePath) has \(router.dim(0)) outputs, not \(experts) experts.")
      }
      let norms = sqrt((router.asType(.float32) * router.asType(.float32)).sum(axis: -1)).asArray(Float.self)
      let chosen = subset(rowNorms: norms, count: keep)
      if firstLayer.isEmpty { firstLayer = chosen }
      let indices = MLXArray(chosen.map(Int32.init))
      let prefixes = [gatePath + ".", block + ".switch_mlp."]
      for (key, value) in parameters where prefixes.contains(where: key.hasPrefix) {
        guard value.ndim >= 1, value.dim(0) == experts else {
          throw CoreFailure(code: "unavailable_capability", message: "\(key) is not laid out by expert.")
        }
        let reduced = take(value, indices, axis: 0)
        dropped += value.nbytes - reduced.nbytes
        updates[key] = reduced
      }
    }
    try model.update(parameters: ModuleParameters.unflattened(updates), verify: [.noUnusedKeys])
    eval(Array(updates.values))
    MLX.GPU.clearCache()
    return Report(share: share, sparseLayers: blocks.count, totalExperts: experts, residentExperts: keep,
      expertsPerToken: perToken, firstLayerExperts: firstLayer, droppedBytes: dropped)
  }

  private static func layerIndex(_ path: String) -> Int {
    guard let range = path.range(of: "layers.") else { return Int.max }
    return Int(path[range.upperBound...].prefix { $0.isNumber }) ?? Int.max
  }
}
