// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN

/// In-situ weight quantization at load (specs/orvlet-engine-in-situ-quantization-row-1207.md): a
/// full-precision MLX text checkpoint is read one layer at a time and each layer is quantized before
/// the next is read, so the complete 16-bit weight set is never resident. Nothing is written to disk.
struct NativeInSituQuantization: Codable, Equatable, Sendable {
  /// Weight widths a load may choose; 16 is the checkpoint's own precision (no ISQ).
  static let supportedBits: [Int] = [8, 4]
  static let groupSize = 64
  /// In-flight bound per tensor, in multiples of its stored bytes: the source read plus MLX's
  /// quantization working copies (measured in the row 1207 receipt).
  static let scratchFactor: UInt64 = 3
  /// Tensor types a full-precision source may contain.
  static let floatTypes: Set<String> = ["F16", "BF16", "F32"]

  var bits: Int

  /// The profile value for a requested weight width: nil for 16 (checkpoint precision).
  static func profile(weightBits: Int?) throws -> NativeInSituQuantization? {
    switch weightBits {
    case nil, 16: return nil
    case let bits? where supportedBits.contains(bits): return NativeInSituQuantization(bits: bits)
    default: throw CoreFailure(code: "invalid_input", message: "weightBits must be 16, 8 or 4.")
    }
  }

  /// What the checkpoint's files say before any weight is read.
  struct Plan: Equatable, Sendable {
    let modelType: String
    /// Bytes of every tensor in the checkpoint.
    let sourceBytes: UInt64
    /// Expected resident bytes after quantization, reserved before the load starts.
    let estimatedResidentBytes: UInt64
    /// The largest single tensor: the bound on full-precision bytes held while one layer is quantized.
    let largestTensorBytes: UInt64
  }

  /// The outcome of a quantized load, reported by status and the benchmark receipt.
  struct Report: Codable, Equatable, Sendable {
    let bits: Int
    let groupSize: Int
    let quantizedLayers: Int
    /// Bytes of the full-precision checkpoint, and of the model's parameters after quantization.
    let sourceBytes: UInt64
    let residentBytes: UInt64
    /// Parameter bytes left at full precision (norms, biases, layers the group size does not divide).
    let unquantizedBytes: UInt64
    let seconds: Double
  }

  // MARK: Plan

  /// Refuses a checkpoint ISQ cannot quantize honestly: already-quantized models and non-float
  /// tensors. Vision and audio checkpoints are decided by the loader (a text implementation loads
  /// text-only; specs/orvlet-engine-in-situ-quantization-row-1207.md). The estimate counts every
  /// tensor in the files, including ones the architecture's sanitizer drops (conservative).
  func plan(directory: URL) throws -> Plan {
    let configURL = directory.appendingPathComponent("config.json")
    guard let data = try? Data(contentsOf: configURL), data.count <= 4 << 20,
      let config = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      throw CoreFailure(code: "model_not_found", message: "In-situ quantization needs a readable config.json.")
    }
    guard let modelType = config["model_type"] as? String, !modelType.isEmpty else {
      throw CoreFailure(code: "invalid_input", message: "config.json names no model_type.")
    }
    if config["quantization"] != nil || config["quantization_config"] != nil {
      throw CoreFailure(code: "unavailable_capability",
        message: "This model is already quantized. Load-time weight quantization starts from a full-precision model; load this one at its own precision.")
    }
    let urls = try Self.weightURLs(directory)
    var source: UInt64 = 0
    var resident: UInt64 = 0
    var largest: UInt64 = 0
    for url in urls {
      for tensor in try Self.tensors(url) {
        guard Self.floatTypes.contains(tensor.dtype) else {
          throw CoreFailure(code: "unavailable_capability",
            message: "\(tensor.name) is stored as \(tensor.dtype); load-time weight quantization starts from 16-bit or 32-bit float weights.")
        }
        source += tensor.bytes
        resident += estimatedBytes(tensor)
        largest = max(largest, tensor.bytes)
      }
    }
    return Plan(modelType: modelType, sourceBytes: source, estimatedResidentBytes: resident, largestTensorBytes: largest)
  }

  /// A weight matrix whose row width the group size divides becomes packed values plus a 16-bit
  /// scale and bias per group; everything else keeps its size.
  private func estimatedBytes(_ tensor: Tensor) -> UInt64 {
    guard tensor.name.hasSuffix(".weight"), tensor.shape.count >= 2, let last = tensor.shape.last,
      last % Self.groupSize == 0 else { return tensor.bytes }
    let elements = tensor.shape.reduce(UInt64(1)) { $0 * UInt64(max($1, 0)) }
    return elements * UInt64(bits) / 8 + elements / UInt64(Self.groupSize) * 4
  }

  struct Tensor {
    let name: String
    let dtype: String
    let shape: [Int]
    let bytes: UInt64
  }

  /// The tensor table of one safetensors file (header only).
  static func tensors(_ url: URL) throws -> [Tensor] {
    let invalid = CoreFailure(code: "invalid_input", message: "\(url.lastPathComponent) has no valid safetensors header.")
    let handle = try FileHandle(forReadingFrom: url)
    defer { try? handle.close() }
    let prefix = handle.readData(ofLength: 8)
    guard prefix.count == 8 else { throw invalid }
    let length = prefix.withUnsafeBytes { $0.loadUnaligned(as: UInt64.self).littleEndian }
    guard length >= 2, length <= 100 << 20 else { throw invalid }
    let header = handle.readData(ofLength: Int(length))
    guard header.count == Int(length),
      let root = try? JSONSerialization.jsonObject(with: header) as? [String: Any] else { throw invalid }
    return try root.compactMap { name, value -> Tensor? in
      guard name != "__metadata__" else { return nil }
      guard let entry = value as? [String: Any], let dtype = entry["dtype"] as? String,
        let shape = entry["shape"] as? [Int], let offsets = entry["data_offsets"] as? [Int], offsets.count == 2,
        offsets[0] >= 0, offsets[1] >= offsets[0] else { throw invalid }
      return Tensor(name: name, dtype: dtype, shape: shape, bytes: UInt64(offsets[1] - offsets[0]))
    }
  }

  /// The safetensors files the plan prices, following the rules of the pinned MLX Swift LM loader's
  /// `WeightFileSelection.automatic` (the load itself reads the files the factory selects): those the
  /// index names when they all exist, else `model*.safetensors`, else `weight*.safetensors`, else every
  /// top-level safetensors file.
  static func weightURLs(_ directory: URL) throws -> [URL] {
    let fileManager = FileManager.default
    let present = ((try? fileManager.contentsOfDirectory(atPath: directory.path)) ?? [])
      .filter { $0.hasSuffix(".safetensors") }.sorted()
    let index = directory.appendingPathComponent("model.safetensors.index.json")
    if let data = try? Data(contentsOf: index),
      let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      let map = object["weight_map"] as? [String: String] {
      let urls = Set(map.values).sorted().map { directory.appendingPathComponent($0) }
      if !urls.isEmpty, urls.allSatisfy({ fileManager.fileExists(atPath: $0.path) }) { return urls }
    }
    for prefix in ["model", "weight"] {
      let matching = present.filter { $0.hasPrefix(prefix) }
      if !matching.isEmpty { return matching.map { directory.appendingPathComponent($0) } }
    }
    guard !present.isEmpty else {
      throw CoreFailure(code: "model_not_found", message: "Load-time weight quantization needs .safetensors weights.")
    }
    return present.map { directory.appendingPathComponent($0) }
  }

  // MARK: Load

  /// Loads through the engine's ordinary MLX loader (`LLMModelFactory._load`: model construction,
  /// sanitization, tokenizer, conventions, processor), with the factory's weight step replaced for
  /// this load only: the factory-selected safetensors are read lazily and each leaf layer is
  /// quantized (when `quantization` is set) and evaluated before the next is read.
  /// `quantization == nil` streams the checkpoint at full precision (the parity reference).
  static func load(_ selected: LocalMLXModel, quantization: NativeInSituQuantization?)
    async throws -> (container: ModelContainer, report: Report?) {
    let started = Date()
    let outcome = NativeUncheckedBox(value: ReportSlot())
    let loading = OrvletWeightLoading { model, weightURLs, perLayerQuantization in
      guard perLayerQuantization == nil else {
        throw CoreFailure(code: "unavailable_capability",
          message: "This model is already quantized. Load-time weight quantization starts from a full-precision model.")
      }
      var weights: [String: MLXArray] = [:]
      var metadata: [String: String] = [:]
      for url in weightURLs {
        // The GPU stream reaches the same memory-mapped safetensors loader the stock weight step
        // uses (the local mlx-swift memory-mapped loading patch, requested through row 1116's GPU
        // stream), so a 16-bit streamed load holds the same no-copy views and computes
        // bit-identically. Under MLX 0.32 a CPU-stream copy can take another kernel path.
        let (arrays, fileMetadata) = try loadArraysAndMetadata(url: url, stream: .gpu)
        weights.merge(arrays) { _, new in new }
        metadata.merge(fileMetadata) { _, new in new }
      }
      weights = model.sanitize(weights: weights, metadata: metadata)
      let sourceBytes = weights.values.reduce(UInt64(0)) { $0 + UInt64($1.nbytes) }
      try model.update(parameters: ModuleParameters.unflattened(weights), verify: [.all])
      weights = [:]
      outcome.value.report = try realize(model, quantization: quantization, sourceBytes: sourceBytes, started: started)
      // Derived state (for example Qwen 3.5's fused input projections, built from quantized
      // layers as views of their storage) is prepared after quantization, as for a quantized checkpoint.
      try model.prepare()
      eval(model)
    }
    let container = try await LLMModelFactory.$orvletWeightLoading.withValue(loading) {
      try await EngineVisionLoader.load(selected, loader: .language)
    }
    return (container, outcome.value.report)
  }

  private final class ReportSlot { var report: Report? }

  /// Quantizes (optionally) and evaluates one leaf layer at a time, checking for cancellation
  /// between layers. Each layer's full-precision weight is read, quantized and released before the
  /// next layer is read.
  static func realize(_ model: Module, quantization: NativeInSituQuantization?, sourceBytes: UInt64,
    started: Date = Date()) throws -> Report? {
    if let quantization {
      try EnginePartialQuantization.quantize(model: model, groupSize: groupSize, bits: quantization.bits, mode: .affine, filter: { _, module in
        guard let weight = module.parameters().flattened().first(where: { $0.0 == "weight" })?.1,
          weight.ndim >= 2 else { return false }
        return weight.dim(-1) % groupSize == 0
      })
    }
    var quantizedLayers = 0
    var resident: UInt64 = 0
    var unquantized: UInt64 = 0
    for (_, module) in model.leafModules().flattened() {
      try Task.checkCancellation()
      let arrays = module.parameters().flattened().map(\.1)
      eval(arrays)
      let bytes = arrays.reduce(UInt64(0)) { $0 + UInt64($1.nbytes) }
      resident += bytes
      if module is Quantized { quantizedLayers += 1 } else { unquantized += bytes }
    }
    try Task.checkCancellation()
    guard let quantization else { return nil }
    guard quantizedLayers > 0 else {
      throw CoreFailure(code: "unavailable_capability",
        message: "No layer of this model can be quantized with group size \(groupSize).")
    }
    return Report(bits: quantization.bits, groupSize: groupSize, quantizedLayers: quantizedLayers,
      sourceBytes: sourceBytes, residentBytes: resident, unquantizedBytes: unquantized,
      seconds: (Date().timeIntervalSince(started) * 1000).rounded() / 1000)
  }
}
