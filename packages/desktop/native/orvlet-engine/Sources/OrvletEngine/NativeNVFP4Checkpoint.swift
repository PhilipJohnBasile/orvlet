// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Admission check for MLX NVFP4 checkpoints (specs/mlx-nvfp4-row-1584.md). It reads only the
/// configuration and the safetensors headers, never tensor data, so a malformed or unsupported
/// checkpoint is refused with a named reason before any weight is mapped or any GPU work starts.
///
/// Supported layout (MLX `mode: "nvfp4"`): 4-bit E2M1 values packed eight per little-endian `U32`,
/// one E4M3 scale byte (`U8`) per group of 16 weights along the input dimension, and no
/// affine zero points. MLX global_scale is an amax. ModelOpt weight_scale_2 uses a different
/// convention and is admitted through NativeModelOptImport's mixed-layout plan.
enum NativeNVFP4Checkpoint {
  static let bits = 4
  static let groupSize = 16
  static let maximumHeaderBytes = 64 << 20
  static let maximumConfigurationBytes = 16 << 20

  struct Summary: Equatable {
    /// Quantized layers whose tensors were checked.
    var layers = 0
    /// Validated NVFP4 layers carrying a native MLX `global_scale` (amax) companion tensor.
    var globalScaleLayers = 0
    /// Distinct layers (including the global default) that declare nvfp4.
    var declared = false
  }

  /// True when the configuration names `nvfp4` anywhere in its quantization block(s).
  static func declaresNVFP4(_ configuration: [String: Any]) -> Bool {
    for block in quantizationBlocks(configuration) {
      if (block["mode"] as? String)?.lowercased() == "nvfp4" { return true }
      for value in block.values {
        if let layer = value as? [String: Any], (layer["mode"] as? String)?.lowercased() == "nvfp4" { return true }
      }
    }
    return false
  }

  private static func quantizationBlocks(_ configuration: [String: Any]) -> [[String: Any]] {
    var blocks: [[String: Any]] = []
    let roots: [[String: Any]] = [configuration] + ((configuration["text_config"] as? [String: Any]).map { [$0] } ?? [])
    for root in roots {
      for key in ["quantization", "quantization_config"] {
        if let block = root[key] as? [String: Any] {
          blocks.append(block)
        }
      }
    }
    return blocks
  }

  /// Resolves the effective quantization mode for a specific tensor base path (per-layer override
  /// takes precedence over the block's default `mode`), so mixed-precision `oQ` checkpoints that
  /// combine `affine` dense/head layers with `nvfp4` MoE expert banks validate only their `nvfp4`
  /// layers against fixed-codebook invariants.
  static func effectiveMode(for base: String, configuration: [String: Any]) -> String? {
    let blocks = quantizationBlocks(configuration)
    for block in blocks {
      if let entry = block[base] as? [String: Any] {
        if let mode = (entry["mode"] as? String)?.lowercased() { return mode }
        if let fallback = (block["mode"] as? String)?.lowercased() { return fallback }
      }
    }
    for block in blocks {
      if let fallback = (block["mode"] as? String)?.lowercased() { return fallback }
    }
    return nil
  }

  /// Validates the folder when it declares NVFP4; returns nil for any other format.
  @discardableResult
  static func validate(directory: URL) throws -> Summary? {
    let configURL = directory.appendingPathComponent("config.json")
    guard let attributes = try? FileManager.default.attributesOfItem(atPath: configURL.path),
      let size = (attributes[.size] as? NSNumber)?.intValue, size <= maximumConfigurationBytes,
      let data = try? Data(contentsOf: configURL),
      let configuration = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    else { return nil }
    guard declaresNVFP4(configuration) else { return nil }

    // Every block that names nvfp4 must use the one supported geometry.
    for block in quantizationBlocks(configuration) {
      var candidates: [[String: Any]] = [block]
      candidates += block.values.compactMap { $0 as? [String: Any] }
      for candidate in candidates where (candidate["mode"] as? String)?.lowercased() == "nvfp4" {
        let candidateBits = candidate["bits"] as? Int ?? bits
        let candidateGroup = candidate["group_size"] as? Int ?? groupSize
        guard candidateBits == bits, candidateGroup == groupSize else {
          throw CoreFailure(code: "unsupported_format",
            message: "NVFP4 needs 4-bit weights with group size 16; this checkpoint declares bits \(candidateBits) and group size \(candidateGroup).")
        }
      }
    }

    let names = ((try? FileManager.default.contentsOfDirectory(atPath: directory.path)) ?? [])
      .filter { $0.hasSuffix(".safetensors") }.sorted()
    guard !names.isEmpty else {
      throw CoreFailure(code: "model_not_found", message: "The NVFP4 checkpoint has no .safetensors weights.")
    }
    var headers: [String: TensorHeader] = [:]
    for name in names {
      for (key, header) in try readHeader(directory.appendingPathComponent(name)) { headers[key] = header }
    }
    var summary = Summary(layers: 0, globalScaleLayers: 0, declared: true)
    var validatedBases = Set<String>()
    for (key, scales) in headers.sorted(by: { $0.key < $1.key }) where key.hasSuffix(".scales") {
      let base = String(key.dropLast(".scales".count))
      guard effectiveMode(for: base, configuration: configuration) == "nvfp4" else { continue }
      guard let weight = headers[base + ".weight"] else {
        throw CoreFailure(code: "invalid_model", message: "NVFP4 tensor \(key) has no matching \(base).weight.")
      }
      guard headers[base + ".biases"] == nil else {
        throw CoreFailure(code: "unsupported_format", message: "NVFP4 layer \(base) carries biases; the fixed-codebook format stores none.")
      }
      guard scales.dtype == "U8" else {
        throw CoreFailure(code: "invalid_model", message: "NVFP4 scales \(key) must be U8 (E4M3), found \(scales.dtype).")
      }
      guard weight.dtype == "U32" else {
        throw CoreFailure(code: "invalid_model", message: "NVFP4 weight \(base).weight must be U32 (packed E2M1), found \(weight.dtype).")
      }
      guard weight.shape.count >= 2, weight.shape.count == scales.shape.count else {
        throw CoreFailure(code: "invalid_model", message: "NVFP4 layer \(base) has mismatched tensor ranks.")
      }
      let packed = weight.shape[weight.shape.count - 1]
      let groups = scales.shape[scales.shape.count - 1]
      // eight 4-bit values per U32; sixteen values per scale byte. A header is untrusted input, so
      // the products are overflow-checked: a huge declared shape is refused, never a trap.
      let values = packed.multipliedReportingOverflow(by: 8)
      let covered = groups.multipliedReportingOverflow(by: groupSize)
      guard packed > 0, groups > 0, !values.overflow, !covered.overflow, values.partialValue == covered.partialValue,
        Array(weight.shape.dropLast()) == Array(scales.shape.dropLast())
      else {
        throw CoreFailure(code: "invalid_model",
          message: "NVFP4 layer \(base) has inconsistent shapes: weight \(weight.shape) vs scales \(scales.shape) (expected one scale per 16 values).")
      }
      if let globalScale = headers[base + ".global_scale"] {
        try validateGlobalScale(globalScale, for: base, weightShape: weight.shape)
        summary.globalScaleLayers += 1
      }
      validatedBases.insert(base)
      summary.layers += 1
    }
    for (key, _) in headers.sorted(by: { $0.key < $1.key }) where key.hasSuffix(".global_scale") {
      let base = String(key.dropLast(".global_scale".count))
      guard validatedBases.contains(base) else {
        throw CoreFailure(code: "invalid_model",
          message: "NVFP4 global_scale \(key) has no matching validated NVFP4 weight and scales.")
      }
    }
    guard summary.layers > 0 else {
      throw CoreFailure(code: "invalid_model", message: "The checkpoint declares NVFP4 but contains no quantized layer.")
    }
    return summary
  }

  /// Header-only check for whether `directory` declares NVFP4 and contains at least one 3D+ MoE
  /// weight bank accompanied by a native MLX `global_scale` tensor.
  static func hasGlobalScaleMoETensor(directory: URL) -> Bool {
    let configURL = directory.appendingPathComponent("config.json")
    guard let attributes = try? FileManager.default.attributesOfItem(atPath: configURL.path),
      let size = (attributes[.size] as? NSNumber)?.intValue, size <= maximumConfigurationBytes,
      let data = try? Data(contentsOf: configURL),
      let configuration = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      declaresNVFP4(configuration)
    else { return false }
    let names = ((try? FileManager.default.contentsOfDirectory(atPath: directory.path)) ?? [])
      .filter { $0.hasSuffix(".safetensors") }.sorted()
    var headers: [String: TensorHeader] = [:]
    for name in names {
      guard let fileHeaders = try? readHeader(directory.appendingPathComponent(name)) else { return false }
      for (key, header) in fileHeaders { headers[key] = header }
    }
    for (key, _) in headers where key.hasSuffix(".global_scale") {
      let base = String(key.dropLast(".global_scale".count))
      if let weight = headers[base + ".weight"], weight.shape.count >= 3,
        effectiveMode(for: base, configuration: configuration) == "nvfp4"
      {
        return true
      }
    }
    return false
  }

  private static func validateGlobalScale(_ globalScale: TensorHeader, for base: String, weightShape: [Int]) throws {
    guard ["F32", "F16", "BF16"].contains(globalScale.dtype) else {
      throw CoreFailure(code: "invalid_model",
        message: "NVFP4 global_scale \(base).global_scale must be F32, F16, or BF16, found \(globalScale.dtype).")
    }
    let elements = globalScale.shape.reduce(1, *)
    guard elements > 0 else {
      throw CoreFailure(code: "invalid_model", message: "NVFP4 global_scale \(base).global_scale is empty.")
    }
    if weightShape.count == 2 {
      guard globalScale.shape.isEmpty || globalScale.shape == [1] else {
        throw CoreFailure(code: "invalid_model",
          message: "NVFP4 global_scale \(base).global_scale for 2D weight \(weightShape) must be scalar [] or [1], found \(globalScale.shape).")
      }
      return
    }
    let leading = Array(weightShape.dropLast(2))
    let trimmed = Array(globalScale.shape.reversed().drop(while: { $0 == 1 }).reversed())
    let isScalar = globalScale.shape.isEmpty || globalScale.shape == [1]
    let matchesLeading = trimmed == leading && globalScale.shape.count <= weightShape.count
    guard isScalar || matchesLeading else {
      throw CoreFailure(code: "invalid_model",
        message: "NVFP4 global_scale \(base).global_scale shape \(globalScale.shape) does not match weight \(weightShape) (expected scalar or leading \(leading)).")
    }
  }

  struct TensorHeader {
    let dtype: String
    let shape: [Int]
  }

  /// The tensor names, dtypes and shapes of one safetensors file, read from its header only.
  /// Refuses a header larger than 64 MiB, one that overruns the file, or offsets outside the file.
  static func readHeader(_ url: URL) throws -> [String: TensorHeader] {
    let handle = try FileHandle(forReadingFrom: url)
    defer { try? handle.close() }
    guard let lengthData = try handle.read(upToCount: 8), lengthData.count == 8 else {
      throw CoreFailure(code: "invalid_model", message: "\(url.lastPathComponent) is not a safetensors file (no header length).")
    }
    var length: UInt64 = 0
    for (index, byte) in lengthData.enumerated() { length |= UInt64(byte) << (8 * UInt64(index)) }
    let fileSize = (try FileManager.default.attributesOfItem(atPath: url.path)[.size] as? NSNumber)?.uint64Value ?? 0
    guard length > 1, length <= UInt64(maximumHeaderBytes), 8 + length <= fileSize else {
      throw CoreFailure(code: "invalid_model", message: "\(url.lastPathComponent) has an invalid safetensors header length \(length).")
    }
    guard let headerData = try handle.read(upToCount: Int(length)), headerData.count == Int(length),
      let object = try? JSONSerialization.jsonObject(with: headerData) as? [String: Any]
    else {
      throw CoreFailure(code: "invalid_model", message: "\(url.lastPathComponent) has an unreadable safetensors header.")
    }
    let dataBytes = fileSize - 8 - length
    var result: [String: TensorHeader] = [:]
    for (key, value) in object where key != "__metadata__" {
      guard let entry = value as? [String: Any], let dtype = entry["dtype"] as? String,
        let shape = entry["shape"] as? [Int], shape.allSatisfy({ $0 >= 0 }),
        let offsets = entry["data_offsets"] as? [Int], offsets.count == 2,
        offsets[0] >= 0, offsets[0] <= offsets[1], UInt64(offsets[1]) <= dataBytes
      else {
        throw CoreFailure(code: "invalid_model", message: "Tensor \(key) in \(url.lastPathComponent) has a malformed or out-of-range header entry.")
      }
      result[key] = TensorHeader(dtype: dtype, shape: shape)
    }
    return result
  }
}
