// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Hybrid MoE admission contract (specs/orvlet-engine-hybrid-moe-lookaside.md). A pruned
// checkpoint carries `hybrid_moe.json`; this type validates it against the checkpoint's tensor
// names and computes the router remap. It is deliberately independent of any loader so the
// contract can be tested with synthetic tensors and reused by MLX and GGUF loaders.

import Foundation

struct NativeHybridMoEManifest: Codable, Sendable, Equatable {
  struct QuantizationStep: Codable, Sendable, Equatable {
    var bits: Int
    var groupSize: Int?
  }

  struct QuantizationOverride: Codable, Sendable, Equatable {
    var pattern: String
    var bits: Int
    var groupSize: Int?
  }

  struct Quantization: Codable, Sendable, Equatable {
    var `default`: QuantizationStep
    var overrides: [QuantizationOverride]?
  }

  var version: Int
  var baseArch: String?
  var totalExperts: Int
  var keptExperts: [Int]
  /// Optional non-uniform pruning: layer -> kept expert ids. When present for a layer it wins
  /// over `keptExperts`.
  var perLayerKeptExperts: [String: [Int]]?
  var renormalizeRouter: Bool
  var topK: Int
  var sharedExperts: Int?
  var quantization: Quantization?
  var sourceSHA256: String?

  enum ManifestError: Error, LocalizedError, Equatable {
    case unsupportedVersion(Int)
    case emptyKeptExperts
    case keptExpertsNotSortedUnique
    case keptExpertOutOfRange(Int)
    case topKExceedsKeptExperts(topK: Int, kept: Int)
    case topKNotPositive
    case layerExpertMismatch(layer: Int, missing: [Int])
    case layerKeptOutOfRange(layer: Int, expert: Int)
    case expertCountMismatch(declared: Int, found: Int)
    case unmatchedQuantizationOverride(String)
    case invalidQuantizationBits(Int)
    case sourceMismatch(declared: String, actual: String)

    var errorDescription: String? {
      switch self {
      case .unsupportedVersion(let v): return "hybrid manifest version \(v) is not supported"
      case .emptyKeptExperts: return "hybrid manifest keeps no experts"
      case .keptExpertsNotSortedUnique: return "hybrid manifest keptExperts must be strictly increasing and unique"
      case .keptExpertOutOfRange(let e): return "hybrid manifest kept expert \(e) is out of range"
      case .topKExceedsKeptExperts(let k, let n): return "hybrid manifest topK \(k) exceeds the \(n) kept experts"
      case .topKNotPositive: return "hybrid manifest topK must be positive"
      case .layerExpertMismatch(let layer, let missing):
        return "hybrid manifest layer \(layer) is missing kept expert tensors \(missing)"
      case .layerKeptOutOfRange(let layer, let e):
        return "hybrid manifest layer \(layer) keeps expert \(e) out of range"
      case .expertCountMismatch(let declared, let found):
        return "hybrid manifest declares \(declared) experts but the checkpoint has \(found)"
      case .unmatchedQuantizationOverride(let pattern):
        return "hybrid manifest quantization override '\(pattern)' matches no tensor"
      case .invalidQuantizationBits(let bits):
        return "hybrid manifest quantization bits \(bits) is not supported"
      case .sourceMismatch(let declared, let actual):
        return "hybrid manifest source \(declared.prefix(12)) does not match checkpoint \(actual.prefix(12))"
      }
    }
  }

  /// Parses and validates a manifest; the caller supplies the checkpoint's tensor names (for
  /// example the safetensors index keys) and, when known, the source index hash.
  static func load(
    data: Data,
    tensorNames: [String],
    sourceIndexSHA256: String? = nil
  ) throws -> NativeHybridMoEManifest {
    let manifest = try JSONDecoder().decode(NativeHybridMoEManifest.self, from: data)
    try manifest.validate(tensorNames: tensorNames, sourceIndexSHA256: sourceIndexSHA256)
    return manifest
  }

  func validate(tensorNames: [String], sourceIndexSHA256: String? = nil) throws {
    guard version == 1 else { throw ManifestError.unsupportedVersion(version) }
    guard topK > 0 else { throw ManifestError.topKNotPositive }
    guard !keptExperts.isEmpty else { throw ManifestError.emptyKeptExperts }
    guard keptExperts == keptExperts.sorted(), Set(keptExperts).count == keptExperts.count else {
      throw ManifestError.keptExpertsNotSortedUnique
    }
    guard totalExperts > 0 else { throw ManifestError.expertCountMismatch(declared: totalExperts, found: 0) }
    for expert in keptExperts where expert < 0 || expert >= totalExperts {
      throw ManifestError.keptExpertOutOfRange(expert)
    }
    guard topK <= keptExperts.count else {
      throw ManifestError.topKExceedsKeptExperts(topK: topK, kept: keptExperts.count)
    }
    if let quantization {
      guard (1...16).contains(quantization.default.bits) else {
        throw ManifestError.invalidQuantizationBits(quantization.default.bits)
      }
      for step in quantization.overrides ?? [] {
        guard (1...16).contains(step.bits) else { throw ManifestError.invalidQuantizationBits(step.bits) }
        guard tensorNames.contains(where: { Self.glob(step.pattern, matches: $0) }) else {
          throw ManifestError.unmatchedQuantizationOverride(step.pattern)
        }
      }
    }
    if let declared = sourceSHA256, let actual = sourceIndexSHA256, declared != actual {
      throw ManifestError.sourceMismatch(declared: declared, actual: actual)
    }

    let layers = Self.layerIndices(in: tensorNames)
    for layer in layers {
      let kept = keptExperts(for: layer)
      guard !kept.isEmpty else { throw ManifestError.emptyKeptExperts }
      for expert in kept where expert < 0 || expert >= totalExperts {
        throw ManifestError.layerKeptOutOfRange(layer: layer, expert: expert)
      }
      let found = Self.expertIndices(in: tensorNames, layer: layer)
      // A checkpoint that ships experts must contain every kept one; a layer with no expert
      // tensors is the dense layer and is skipped.
      guard !found.isEmpty else { continue }
      let missing = kept.filter { !found.contains($0) }
      if !missing.isEmpty { throw ManifestError.layerExpertMismatch(layer: layer, missing: missing) }
      if found.count > 0 {
        let highest = found.max() ?? 0
        if highest + 1 > totalExperts {
          throw ManifestError.expertCountMismatch(declared: totalExperts, found: highest + 1)
        }
      }
    }
  }

  func keptExperts(for layer: Int) -> [Int] {
    perLayerKeptExperts?[String(layer)] ?? keptExperts
  }

  /// Gathers a router row (`[totalExperts]`) down to the kept experts, preserving their order.
  func gatheredRouterLogits(_ logits: [Float], layer: Int) throws -> [Float] {
    let kept = keptExperts(for: layer)
    guard logits.count == totalExperts else {
      throw ManifestError.expertCountMismatch(declared: totalExperts, found: logits.count)
    }
    return kept.map { logits[$0] }
  }

  /// Softmax over the kept experts only when `renormalizeRouter` is set; otherwise the gathered
  /// logits are returned unchanged for the caller's normal sampler.
  func routerProbabilities(_ logits: [Float], layer: Int) throws -> [Float] {
    let gathered = try gatheredRouterLogits(logits, layer: layer)
    guard renormalizeRouter else { return gathered }
    let maxValue = gathered.max() ?? 0
    let exps = gathered.map { Foundation.exp($0 - maxValue) }
    let sum = exps.reduce(0, +)
    guard sum > 0 else { return gathered.map { _ in 0 } }
    return exps.map { $0 / sum }
  }

  /// First matching override wins; unmatched tensors use the default step.
  func quantizationStep(for tensor: String) -> QuantizationStep? {
    guard let quantization else { return nil }
    if let step = quantization.overrides?.first(where: { Self.glob($0.pattern, matches: tensor) }) {
      return QuantizationStep(bits: step.bits, groupSize: step.groupSize)
    }
    return quantization.default
  }

  // MARK: - Tensor-name parsing

  static func layerIndices(in names: [String]) -> [Int] {
    Set(names.compactMap { name -> Int? in
      guard let range = name.range(of: #"(?:^|\.)layers\.(\d+)\."#, options: .regularExpression) else { return nil }
      let token = name[range].dropFirst(name[range].hasPrefix(".") ? 8 : 7)
      return Int(token.prefix { $0.isNumber })
    }).sorted()
  }

  static func expertIndices(in names: [String], layer: Int) -> Set<Int> {
    let marker = "layers.\(layer).experts."
    var found = Set<Int>()
    for name in names {
      guard let range = name.range(of: marker) else { continue }
      let rest = name[range.upperBound...]
      guard let dot = rest.firstIndex(of: ".") else { continue }
      if let expert = Int(rest[..<dot]) { found.insert(expert) }
    }
    return found
  }

  /// `*` matches any run (including empty), `?` matches one character; everything else is literal.
  static func glob(_ pattern: String, matches name: String) -> Bool {
    let p = Array(pattern), n = Array(name)
    var pi = 0, ni = 0, star = -1, mark = 0
    while ni < n.count {
      if pi < p.count, p[pi] == n[ni] {
        pi += 1; ni += 1
      } else if pi < p.count, p[pi] == "?" {
        pi += 1; ni += 1
      } else if pi < p.count, p[pi] == "*" {
        star = pi; mark = ni; pi += 1
      } else if star >= 0 {
        pi = star + 1; mark += 1; ni = mark
      } else {
        return false
      }
    }
    while pi < p.count, p[pi] == "*" { pi += 1 }
    return pi == p.count
  }
}
