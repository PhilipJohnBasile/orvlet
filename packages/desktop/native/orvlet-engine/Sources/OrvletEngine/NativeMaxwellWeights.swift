// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXNN

/// The original checkpoint has one tensor per expert and projection. The inference graph
/// consumes three contiguous banks per MoE layer. All other base keys retain their source names.
struct MaxwellWeightPlan {
  struct Tensor {
    let shape: [Int]
    let dtype: DType?
  }

  let base: [String: Tensor]
  private let banks: [String: [String]]
  private let mtpLayers: Int

  init(_ model: MaxwellMoeModel) {
    mtpLayers = model.args.mtpLayers
    let sourceProjections = ["gate_proj": "w1", "down_proj": "w2", "up_proj": "w3"]
    var base: [String: Tensor] = [:]
    var banks: [String: [String]] = [:]
    for (key, array) in model.parameters().flattened() {
      let parts = key.split(separator: ".")
      if parts.count == 7, parts[4] == "experts", let projection = sourceProjections[String(parts[5])] {
        let prefix = parts.prefix(5).joined(separator: ".")
        let sources = (0..<model.args.numExperts).map { "\(prefix).\($0).\(projection).weight" }
        for name in sources {
          base[name] = Tensor(shape: Array(array.shape.dropFirst()), dtype: model.args.checkpointDType)
        }
        banks[key] = sources
      } else {
        base[key] = Tensor(shape: array.shape,
          dtype: key.hasSuffix(".expert_bias") ? .float32 : model.args.checkpointDType)
      }
    }
    self.base = base
    self.banks = banks
  }

  func isAuxiliary(_ name: String) -> Bool {
    let components = name.split(separator: ".", maxSplits: 2, omittingEmptySubsequences: false)
    guard components.count == 3, components[0] == "mtp_layers", !components[2].isEmpty,
      let index = Int(components[1]), components[1] == String(index)
    else { return false }
    return (0..<mtpLayers).contains(index)
  }

  private func validate(_ name: String, shape: [Int], dtype: DType) throws {
    guard let tensor = base[name] else { throw MaxwellMoeConfiguration.invalid("Unexpected Maxwell tensor \(name).") }
    guard shape == tensor.shape, dtype == (tensor.dtype ?? dtype), dtype == .bfloat16 || dtype == .float32 else {
      throw MaxwellMoeConfiguration.invalid("Invalid Maxwell tensor shape or dtype for \(name).")
    }
  }

  private func requireComplete(_ seen: Set<String>) throws {
    if let missing = base.keys.sorted().first(where: { !seen.contains($0) }) {
      throw MaxwellMoeConfiguration.invalid("Missing Maxwell tensor \(missing).")
    }
  }

  /// Validates every base shard entry before any payload is evaluated. Returns the base shards
  /// in file order, so an auxiliary-only shard is never mapped or buffered.
  func inspect(_ urls: [URL]) throws -> [URL] {
    var seen = Set<String>()
    var baseURLs: [URL] = []
    for url in urls {
      let headers = try NativeSafetensorsIndex.shardHeaders(directory: url.deletingLastPathComponent(), file: url.lastPathComponent)
      var hasBase = false
      for (name, entry) in headers where name != "__metadata__" {
        guard seen.insert(name).inserted else {
          throw MaxwellMoeConfiguration.invalid("Duplicate Maxwell tensor \(name).")
        }
        if isAuxiliary(name) { continue }
        guard let header = entry as? [String: Any], let shape = header["shape"] as? [Int],
          let storedType = header["dtype"] as? String, ["F32", "BF16"].contains(storedType),
          let offsets = header["data_offsets"] as? [Int], offsets.count == 2
        else { throw MaxwellMoeConfiguration.invalid("Invalid Maxwell header for \(name).") }
        try validate(name, shape: shape, dtype: storedType == "BF16" ? .bfloat16 : .float32)
        guard offsets[1] - offsets[0] == shape.reduce(storedType == "BF16" ? 2 : 4, *) else {
          throw MaxwellMoeConfiguration.invalid("Invalid Maxwell payload length for \(name).")
        }
        hasBase = true
      }
      if hasBase { baseURLs.append(url) }
    }
    try requireComplete(seen)
    return baseURLs
  }

  func load(_ urls: [URL], into model: MaxwellMoeModel) throws {
    let baseURLs = try inspect(urls)
    var weights: [String: MLXArray] = [:]
    var seen = Set<String>()
    for url in baseURLs {
      try ingest(url, into: &weights, seen: &seen)
      packCompleteBanks(in: &weights)
    }
    try requireComplete(seen)
    try model.update(parameters: ModuleParameters.unflattened(weights), verify: [.all])
    try model.prepare()
    eval(model)
  }

  private func ingest(_ url: URL, into weights: inout [String: MLXArray], seen: inout Set<String>) throws {
    // The buffered loader creates lazy source arrays. Evaluating one shard at a time
    // also bounds any source buffers that have to coexist with their packed bank.
    let (arrays, _) = try loadArraysAndMetadata(url: url, stream: .cpu)
    var payload: [MLXArray] = []
    for (name, value) in arrays where !isAuxiliary(name) {
      guard seen.insert(name).inserted else {
        throw MaxwellMoeConfiguration.invalid("Duplicate Maxwell tensor \(name).")
      }
      try validate(name, shape: value.shape, dtype: value.dtype)
      weights[name] = value
      payload.append(value)
    }
    eval(payload)
  }

  func sanitize(_ raw: [String: MLXArray]) throws -> [String: MLXArray] {
    var weights = raw.filter { !isAuxiliary($0.key) }
    for (name, tensor) in weights { try validate(name, shape: tensor.shape, dtype: tensor.dtype) }
    try requireComplete(Set(weights.keys))
    packCompleteBanks(in: &weights)
    return weights
  }

  private func packCompleteBanks(in weights: inout [String: MLXArray]) {
    for (target, sources) in banks where weights[target] == nil {
      guard sources.allSatisfy({ weights[$0] != nil }) else { continue }
      let stack = stacked(sources.compactMap { weights.removeValue(forKey: $0) })
      eval(stack)
      weights[target] = stack
    }
  }

  static let loading = OrvletWeightLoading { model, urls, quantization in
    guard let model = model as? MaxwellMoeModel, quantization == nil else {
      throw MaxwellMoeConfiguration.invalid("The Maxwell loader requires original BF16 or FP32 weights.")
    }
    // The factory has sole access to this unpublished model until the loader returns.
    let owned = NativeUncheckedBox(value: model)
    try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
      DispatchQueue.global(qos: .userInitiated).async {
        continuation.resume(with: Result { try Self(owned.value).load(urls, into: owned.value) })
      }
    }
  }
}

extension MaxwellMoeModel {
  func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    // The generic API cannot throw; leave invalid keys visible to Module.update.
    (try? MaxwellWeightPlan(self).sanitize(weights)) ?? weights
  }
}
