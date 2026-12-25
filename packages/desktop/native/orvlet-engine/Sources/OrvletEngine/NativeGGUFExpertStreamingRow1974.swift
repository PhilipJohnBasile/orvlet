// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// A GGUF mixture of experts' routing geometry from its shard headers only (row 1974,
/// specs/orvlet-engine-memory-mapped-weights-v153-row-1116.md, "GGUF mixture-of-experts beyond the
/// resident budget"). Nothing here reads a weight byte or needs the GPU.
struct NativeGGUFMoEGeometry: Equatable, Sendable {
  let architecture: String
  let expertCount: Int
  let expertUsedCount: Int
  let blockCount: Int
  let leadingDenseBlocks: Int
  /// Every routed-expert tensor's bytes (gate, up, down and fused gate/up).
  let expertBytes: UInt64
  /// Every other tensor: embeddings, attention, norms, router, shared expert and output.
  let denseBytes: UInt64
  /// Routed-expert bytes of each decoder layer, 0 for a dense (leading or non-MoE) layer.
  let layerExpertBytes: [UInt64]

  /// The cache floor: a prefill chunk can route to every expert of one layer, so at least one whole
  /// layer must fit the device cache or the load cannot make progress.
  var largestLayerExpertBytes: UInt64 { layerExpertBytes.max() ?? 0 }

  var isMoE: Bool { expertCount > 1 && expertBytes > 0 && largestLayerExpertBytes > 0 }

  /// Routed-expert tensors of a GGUF. The shared expert (`ffn_*_shexp`) and the router
  /// (`ffn_gate_inp`) stay dense: they are read by every token and must not stream.
  static func isRoutedExpertTensor(_ name: String) -> Bool {
    guard !name.contains("_shexp") else { return false }
    return [".ffn_gate_exps.", ".ffn_up_exps.", ".ffn_down_exps.", ".ffn_gate_up_exps."].contains {
      name.contains($0)
    }
  }

  /// The decoder layer a tensor belongs to (`blk.12.…`), or nil for a non-layer tensor.
  static func layerIndex(_ name: String) -> Int? {
    guard name.hasPrefix("blk.") else { return nil }
    let rest = name.dropFirst(4)
    guard let dot = rest.firstIndex(of: "."), let index = Int(rest[..<dot]), index >= 0, index < 4096 else { return nil }
    return index
  }

  /// Geometry from the architecture's own keys and every shard's tensor list; nil when the
  /// checkpoint declares no routed experts. A mixture of experts whose expert tensors are missing
  /// is refused rather than treated as dense.
  static func make(architecture: String, numbers: [String: UInt64], tensorBytes: [String: UInt64]) throws -> Self? {
    let declared = Int(numbers[architecture + ".expert_count"] ?? numbers[architecture + ".n_expert"] ?? 0)
    guard declared > 1 else { return nil }
    guard declared <= 1024 else {
      throw CoreFailure(code: "invalid_input", message: "GGUF expert count \(declared) is beyond the supported maximum.")
    }
    let blocks = Int(numbers[architecture + ".block_count"] ?? 0)
    guard blocks > 0, blocks <= 512 else {
      throw CoreFailure(code: "invalid_input", message: "GGUF block count \(blocks) is outside the supported range.")
    }
    let dense = Int(numbers[architecture + ".leading_dense_block_count"] ?? 0)
    guard dense >= 0, dense < blocks else {
      throw CoreFailure(code: "invalid_input", message: "GGUF leading dense block count \(dense) does not fit \(blocks) layers.")
    }
    var expert: UInt64 = 0, other: UInt64 = 0, layers = [UInt64](repeating: 0, count: blocks)
    for (name, bytes) in tensorBytes {
      guard isRoutedExpertTensor(name) else {
        let sum = other.addingReportingOverflow(bytes)
        guard !sum.overflow else { throw CoreFailure(code: "invalid_input", message: "GGUF tensor bytes overflow.") }
        other = sum.partialValue
        continue
      }
      guard let layer = layerIndex(name), layer < blocks else {
        throw CoreFailure(code: "invalid_input", message: "GGUF expert tensor \(name) names no decoder layer.")
      }
      guard layer >= dense else {
        throw CoreFailure(code: "invalid_input", message: "GGUF names routed experts on dense layer \(layer).")
      }
      let sum = expert.addingReportingOverflow(bytes)
      let layerSum = layers[layer].addingReportingOverflow(bytes)
      guard !sum.overflow, !layerSum.overflow else {
        throw CoreFailure(code: "invalid_input", message: "GGUF expert tensor bytes overflow.")
      }
      expert = sum.partialValue
      layers[layer] = layerSum.partialValue
    }
    guard expert > 0, layers.contains(where: { $0 > 0 }) else {
      throw CoreFailure(code: "invalid_input",
        message: "This GGUF declares \(declared) experts but carries no routed-expert tensors.")
    }
    return Self(
      architecture: architecture, expertCount: declared,
      expertUsedCount: Int(numbers[architecture + ".expert_used_count"] ?? 0), blockCount: blocks,
      leadingDenseBlocks: dense, expertBytes: expert, denseBytes: other, layerExpertBytes: layers)
  }
}

/// Admission of a GGUF mixture of experts larger than the resident budget (row 1974). The routed
/// experts keep host buffers in the mapped file; a device cache holds the hottest ones and the rest
/// are read from SSD on a miss by llama.cpp's own expert cache. A load that cannot hold the dense
/// weights, one whole layer of experts and the configured context is refused before anything is
/// mapped, so the engine never lets macOS swap instead of failing.
enum NativeGGUFExpertStreaming {
  /// Kept free for the turn's working memory beyond the context's own cache price, as the MLX
  /// streaming path does (`NativeExpertStreaming.turnMarginBytes`).
  static let turnMarginBytes: UInt64 = NativeExpertStreaming.turnMarginBytes

  /// llama.cpp matches tensor names with a regular expression. Only routed experts move to host
  /// buffers; the shared expert and the router stay on Metal because every token reads them.
  static let hostExpertPattern = #"\.ffn_(gate|up|down|gate_up)_exps\."#

  struct Plan: Equatable, Sendable {
    let denseBytes: UInt64
    let expertBytes: UInt64
    let deviceCacheBytes: UInt64
    let kvReserveBytes: UInt64
    let budgetBytes: UInt64
    /// Dense weights plus the device cache: what the load reserves as weights.
    var reservedWeightBytes: UInt64 { denseBytes + deviceCacheBytes }
    /// The experts llama.cpp reads from the mapped file instead of keeping on Metal.
    var streamedExpertBytes: UInt64 { expertBytes - deviceCacheBytes }
  }

  /// The plan for a budget, or the refusal that names every number the user can change.
  static func plan(
    geometry: NativeGGUFMoEGeometry, budgetBytes: UInt64, kvReserveBytes: UInt64
  ) throws -> Plan {
    guard geometry.isMoE else {
      throw CoreFailure(code: "resource_pressure", message: denseRefusal(geometry: geometry))
    }
    let floor = geometry.largestLayerExpertBytes
    let required = added([geometry.denseBytes, floor, kvReserveBytes, turnMarginBytes])
    guard budgetBytes >= required else {
      throw CoreFailure(code: "resource_pressure", message: refusal(
        geometry: geometry, budgetBytes: budgetBytes, kvReserveBytes: kvReserveBytes, required: required))
    }
    let free = budgetBytes - geometry.denseBytes - kvReserveBytes - turnMarginBytes
    // Whole layers only: llama.cpp allocates a slot per expert within a layout group, and a budget
    // that cannot hold one layer of a group would leave that group uncached.
    let layers = free / floor
    let cached = min(geometry.expertBytes, layers * floor)
    return Plan(
      denseBytes: geometry.denseBytes, expertBytes: geometry.expertBytes, deviceCacheBytes: cached,
      kvReserveBytes: kvReserveBytes, budgetBytes: budgetBytes)
  }

  /// The plan for a device cache the user asked for (row 2484): the request rounds down to whole layers of the
  /// largest layer's size, never above every expert and never below one layer. The dense weights, that cache,
  /// the context and the turn margin must fit the budget, or the refusal names every number.
  static func plan(
    geometry: NativeGGUFMoEGeometry, requestedCacheBytes: UInt64, budgetBytes: UInt64, kvReserveBytes: UInt64
  ) throws -> Plan {
    guard geometry.isMoE else {
      throw CoreFailure(code: "invalid_input", message: "moeCacheBytes needs a mixture-of-experts GGUF; "
        + "this one declares no routed experts.")
    }
    let floor = geometry.largestLayerExpertBytes
    let layers = max(1, requestedCacheBytes / floor)
    let cached = min(geometry.expertBytes, layers * floor)
    let required = added([geometry.denseBytes, cached, kvReserveBytes, turnMarginBytes])
    guard budgetBytes >= required else {
      throw CoreFailure(code: "resource_pressure", message: refusal(
        geometry: geometry, budgetBytes: budgetBytes, kvReserveBytes: kvReserveBytes, required: required)
        + " The requested expert cache of \(requestedCacheBytes) bytes was planned as \(cached) bytes.")
    }
    return Plan(
      denseBytes: geometry.denseBytes, expertBytes: geometry.expertBytes, deviceCacheBytes: cached,
      kvReserveBytes: kvReserveBytes, budgetBytes: budgetBytes)
  }

  /// The load's one-line log.
  static func logLine(plan: Plan, geometry: NativeGGUFMoEGeometry) -> String {
    "orvlet-engine: streaming routed experts from SSD (dense \(plan.denseBytes) B, device cache \(plan.deviceCacheBytes) B of \(plan.expertBytes) expert bytes, \(geometry.expertCount) experts, \(geometry.blockCount) layers)\n"
  }

  static func refusal(
    geometry: NativeGGUFMoEGeometry, budgetBytes: UInt64, kvReserveBytes: UInt64, required: UInt64
  ) -> String {
    let gib = { (bytes: UInt64) in String(format: "%.2f GiB", Double(bytes) / Double(1 << 30)) }
    return "This mixture of experts cannot stream within the memory budget: the dense weights need "
      + "\(gib(geometry.denseBytes)), one whole layer of its \(geometry.expertCount) experts needs "
      + "\(gib(geometry.largestLayerExpertBytes)), the configured context needs \(gib(kvReserveBytes)) "
      + "and the turn margin needs \(gib(turnMarginBytes)) — \(gib(required)) against a budget of "
      + "\(gib(budgetBytes)). Raise the memory budget, shorten the context, unload another model or choose a smaller checkpoint."
  }

  static func denseRefusal(geometry: NativeGGUFMoEGeometry) -> String {
    "This GGUF declares no routed experts that could stream from SSD, so it must fit the memory budget. "
      + "Raise the memory budget, shorten the context, unload another model or choose a smaller checkpoint."
  }

  private static func added(_ values: [UInt64]) -> UInt64 {
    values.reduce(0) { total, next in
      let sum = total.addingReportingOverflow(next)
      return sum.overflow ? UInt64.max : sum.partialValue
    }
  }
}
