// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXNN

/// Mixed-precision MLX checkpoint quantization profiles documented by vMLX.
/// This produces standard MLX affine tensors plus an Orvlet-owned profile record; it does not
/// implement JANGTQ/codebook layouts or claim activation-calibration parity.
enum EngineJANGQuantizer {
  enum Profile: String, CaseIterable, Sendable {
    case jang2M = "JANG_2M"
    case jang2L = "JANG_2L"
    case jang3M = "JANG_3M"
    case jang4M = "JANG_4M"
    case jang6M = "JANG_6M"

    var attentionBits: Int { 8 }

    var embeddingBits: Int {
      switch self {
      case .jang2M: 4
      case .jang2L: 6
      case .jang3M: 3
      case .jang4M: 4
      case .jang6M: 6
      }
    }

    var mlpBits: Int {
      switch self {
      case .jang2M, .jang2L: 2
      case .jang3M: 3
      case .jang4M: 4
      case .jang6M: 6
      }
    }
  }

  enum LayerKind: String, Sendable {
    case attention
    case embedding
    case mlp
  }

  struct LayerPlan: Sendable {
    let path: String
    let kind: LayerKind
    let bits: Int
    let weightCount: Int
  }

  struct Result: Sendable {
    let profile: Profile
    let layerPlans: [LayerPlan]
    let skippedPaths: [String]
    let effectiveBitsPerWeight: Double

    /// `BaseConfiguration`'s public per-layer shape. The root's 8-bit default is overridden for
    /// every quantizable module; unknown and unsupported modules are explicit `false` skips.
    var configuration: [String: Any] {
      var value: [String: Any] = ["group_size": groupSize, "bits": 8]
      for plan in layerPlans {
        value[plan.path] = ["group_size": groupSize, "bits": plan.bits]
      }
      for path in skippedPaths { value[path] = false }
      return value
    }
  }

  static let groupSize = 64

  static func kind(for rawPath: String) -> LayerKind? {
    let path = rawPath.lowercased()
    let components = path.split(separator: ".").map(String.init)

    // Keep the router in full precision; its output decides which expert modules run.
    if components.contains(where: { $0.contains("router") || $0 == "gate" }) { return nil }
    if components.contains(where: { $0.contains("embed") || $0 == "lm_head" }) { return .embedding }
    if components.contains(where: { ["self_attn", "attention", "attn", "mha", "linear_attn"].contains($0) }) {
      return .attention
    }
    if components.contains(where: { ["mlp", "experts", "switch_mlp", "feed_forward", "ffn"].contains($0) }) {
      return .mlp
    }
    return nil
  }

  static func bits(for kind: LayerKind, profile: Profile) -> Int {
    switch kind {
    case .attention: profile.attentionBits
    case .embedding: profile.embeddingBits
    case .mlp: profile.mlpBits
    }
  }

  /// Quantize only reviewed Linear, Embedding and SwitchLinear paths. The caller must reject
  /// unsupported already-quantized modules before invoking this method. Every other quantizable
  /// path is explicitly marked skipped so the checkpoint reader cannot apply the root default to it.
  static func quantize(model: Module, profile: Profile) throws -> Result {
    var candidates: [LayerPlan] = []
    var skips: [String] = []

    for (path, module) in model.leafModules().flattened().sorted(by: { $0.0 < $1.0 }) {
      guard module is any Quantizable else { continue }
      guard let kind = kind(for: path) else {
        skips.append(path)
        continue
      }
      guard let weights = module.parameters().flattened().first(where: { $0.0 == "weight" })?.1,
        weights.ndim > 0, weights.dim(-1) % groupSize == 0
      else {
        skips.append(path)
        continue
      }
      candidates.append(LayerPlan(path: path, kind: kind, bits: bits(for: kind, profile: profile), weightCount: weights.size))
    }

    guard !candidates.isEmpty else {
      throw CoreFailure(code: "invalid_input", message: "No linear, embedding or expert layer can be quantized with group size \(groupSize).")
    }

    var failedPaths: [String] = []
    let plansByPath = Dictionary(uniqueKeysWithValues: candidates.map { ($0.path, $0) })
    try EnginePartialQuantization.quantize(model: model, filter: { path, module in
      guard plansByPath[path] != nil, module is any Quantizable else { return nil }
      return (groupSize: groupSize, bits: plansByPath[path]!.bits, mode: .affine)
    }, apply: { module, size, bits, mode in
      guard let quantized = quantizeSingle(layer: module, groupSize: size, bits: bits, mode: mode) else {
        return nil
      }
      return quantized
    })

    let resulting = Dictionary(uniqueKeysWithValues: model.leafModules().flattened().map { ($0.0, $0.1) })
    for plan in candidates {
      guard let layer = resulting[plan.path] as? any Quantized,
        layer.bits == plan.bits, layer.groupSize == groupSize
      else { failedPaths.append(plan.path); continue }
    }
    guard failedPaths.isEmpty else {
      throw CoreFailure(code: "unavailable_capability", message: "The MLX runtime could not write JANG-profile tensors for \(failedPaths.prefix(3).joined(separator: ", ")).")
    }

    let parameterBytes = candidates.reduce(0) { total, plan in
      guard let module = resulting[plan.path] else { return total }
      return total + module.parameters().flattened().reduce(0) { $0 + $1.1.nbytes }
    }
    let weightCount = candidates.reduce(0) { $0 + $1.weightCount }
    let effectiveBits = Double(parameterBytes * 8) / Double(weightCount)
    guard effectiveBits.isFinite, effectiveBits > 0 else {
      throw CoreFailure(code: "invalid_input", message: "The JANG profile produced an invalid effective bit count.")
    }
    return Result(profile: profile, layerPlans: candidates, skippedPaths: skips,
      effectiveBitsPerWeight: effectiveBits)
  }
}
