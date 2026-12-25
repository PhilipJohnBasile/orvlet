// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 2358: the hybrid MoE weight transform, independent of MLX
// (specs/orvlet-engine-hybrid-moe-lookaside.md, §1).
//
// The admitted manifest says which experts a pruned checkpoint keeps. Turning that into a weight
// dictionary is a decision per tensor: drop a pruned routed expert, gather a router's kept rows,
// slice a stacked expert bank along its expert axis, or pass the tensor through. That decision is
// pure name-and-shape arithmetic, so it lives here and the MLX loader only executes it. This is the
// half the row 2358 harness runs without a GPU.

import Foundation

/// The kept-expert map applied to tensor names and shapes, with no tensor data.
struct NativeHybridMoEPrune: Sendable, Equatable {
  enum Decision: Equatable, Sendable {
    case keep
    case drop
    /// Rows to gather along axis 0, in kept order.
    case gatherRows([Int])
    /// Expert-axis rows to slice out of a stacked bank, in kept order.
    case slice([Int])
  }

  enum PruneError: Error, LocalizedError, Equatable {
    case stackedExpertCountMismatch(tensor: String, found: Int, total: Int, kept: Int)
    case routerRowCountMismatch(tensor: String, found: Int, total: Int)
    case missingTensor(String)
    case missingKeptExpert(layer: Int, expert: Int)

    var errorDescription: String? {
      switch self {
      case .stackedExpertCountMismatch(let tensor, let found, let total, let kept):
        return "\(tensor) stacks \(found) experts; hybrid_moe.json declares \(total) and keeps \(kept)."
      case .routerRowCountMismatch(let tensor, let found, let total):
        return "\(tensor) has \(found) router rows; hybrid_moe.json declares \(total)."
      case .missingTensor(let name):
        return "The pruned checkpoint is missing tensor \(name)."
      case .missingKeptExpert(let layer, let expert):
        return "Layer \(layer) keeps expert \(expert) but the checkpoint ships no tensor for it."
      }
    }
  }

  let manifest: NativeHybridMoEManifest

  init(manifest: NativeHybridMoEManifest) {
    self.manifest = manifest
  }

  func keptExperts(layer: Int) -> [Int] { manifest.keptExperts(for: layer) }

  /// The decoder layer a tensor name belongs to, or nil for a non-layer tensor.
  static func layerIndex(in name: String) -> Int? {
    guard let range = name.range(of: #"(?:^|\.)layers\.(\d+)\."#, options: .regularExpression) else { return nil }
    let token = name[range].dropFirst(name[range].hasPrefix(".") ? 8 : 7)
    return Int(token.prefix { $0.isNumber })
  }

  /// The expert id in a per-expert routed tensor (`...experts.<n>.<role>`), or nil.
  static func expertID(in name: String) -> Int? {
    guard let range = name.range(of: ".experts.") else { return nil }
    let rest = name[range.upperBound...]
    guard let dot = rest.firstIndex(of: ".") else { return nil }
    return Int(rest[..<dot])
  }

  /// The role path after the expert id (`gate_proj.weight`), or nil for a non-expert tensor.
  static func expertRole(in name: String) -> String? {
    guard let id = expertID(in: name), let range = name.range(of: ".experts.") else { return nil }
    let afterID = name.index(range.upperBound, offsetBy: String(id).count)
    return String(name[name.index(afterID, offsetBy: 1)...])
  }

  /// A router tensor name: the last two components are a router or gate projection.
  static func looksLikeRouter(_ name: String) -> Bool {
    let last = name.split(separator: ".").suffix(2).joined(separator: ".")
    return last.hasSuffix("gate.weight") || last.hasSuffix("router.weight")
      || last.hasSuffix("gate_inp.weight") || last.hasSuffix("router.classifier.weight")
  }

  /// A stacked routed-expert bank: `...experts.<role>.weight` or `...switch_mlp.<role>.weight`
  /// with no expert id in the name.
  static func isStackedRoutedBank(_ name: String) -> Bool {
    guard name.contains(".experts.") || name.contains(".switch_mlp.") else { return false }
    guard expertID(in: name) == nil else { return false }
    let roles = ["gate_proj", "up_proj", "down_proj", "w1", "w2", "w3"]
    return roles.contains { name.contains("." + $0) }
  }

  /// The decision for one tensor. `dims` are the tensor's dimensions; a stacked bank's expert axis
  /// is axis 0.
  func decision(name: String, dims: [Int]) throws -> Decision {
    let layer = Self.layerIndex(in: name)
    let kept = layer.map(keptExperts(layer:)) ?? manifest.keptExperts
    if let expert = Self.expertID(in: name) {
      return kept.contains(expert) ? .keep : .drop
    }
    if Self.looksLikeRouter(name) {
      guard let first = dims.first, first == manifest.totalExperts else {
        throw PruneError.routerRowCountMismatch(
          tensor: name, found: dims.first ?? 0, total: manifest.totalExperts)
      }
      return .gatherRows(kept)
    }
    if dims.count >= 3, Self.isStackedRoutedBank(name) {
      if let first = dims.first, first == manifest.totalExperts, manifest.totalExperts != kept.count {
        return .slice(kept)
      }
      guard let first = dims.first, first == kept.count else {
        throw PruneError.stackedExpertCountMismatch(
          tensor: name, found: dims.first ?? 0, total: manifest.totalExperts, kept: kept.count)
      }
      return .keep
    }
    return .keep
  }

  /// True when a layer's dictionary carries every kept expert whole, either as per-expert tensors or
  /// as a stacked bank. Called after every tensor's decision so a missing expert, or a kept expert
  /// missing one of its projections, refuses the load instead of failing in the forward.
  func verifyCoverage(names: [String], decisions: [String: Decision]) throws {
    var layers = Set<Int>()
    for name in names where decisions[name] != .drop {
      let routed = Self.expertID(in: name) != nil || Self.isStackedRoutedBank(name)
      if routed, let layer = Self.layerIndex(in: name) {
        layers.insert(layer)
      }
    }
    for layer in layers.sorted() {
      let kept = keptExperts(layer: layer)
      let keptNames = names.filter {
        Self.layerIndex(in: $0) == layer && decisions[$0] != .drop
      }
      let stacked = keptNames.contains { Self.isStackedRoutedBank($0) }
      if stacked { continue }
      var rolesByExpert: [Int: Set<String>] = [:]
      for name in keptNames {
        guard let expert = Self.expertID(in: name), let role = Self.expertRole(in: name) else { continue }
        rolesByExpert[expert, default: []].insert(role)
      }
      let expected = rolesByExpert.max { $0.value.count < $1.value.count }?.value ?? []
      if expected.isEmpty, let expert = kept.first {
        throw PruneError.missingKeptExpert(layer: layer, expert: expert)
      }
      for expert in kept where rolesByExpert[expert] != expected {
        throw PruneError.missingKeptExpert(layer: layer, expert: expert)
      }
    }
  }
}
