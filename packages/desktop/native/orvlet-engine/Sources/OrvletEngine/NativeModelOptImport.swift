// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// NVIDIA ModelOpt checkpoint import (parity row 2016): recognition, header-only admission, an
/// exact dequantization reference, and a one-time bounded conversion into a declared MLX pack.
///
/// ModelOpt publishes two weight layouts that the MLX loader does not read:
///
/// - **NVFP4** (`quant_algo: W4A16_NVFP4`): `<base>.weight` is packed `U8`, two E2M1 codes per byte
///   (the even element in the low nibble); `<base>.weight_scale` is one `F8_E4M3` block scale per 16
///   values along the input dimension; `<base>.weight_scale_2` is a single `F32` per-tensor global
///   scale. A value is `code * blockScale * globalScale`.
/// - **FP8** (`quant_algo: FP8`): `<base>.weight` is `F8_E4M3` and `<base>.weight_scale` is a single
///   `F32`. The block-128 variant stores `<base>.weight_scale_inv` as `F32` of shape
///   `[ceil(rows/128), ceil(columns/128)]` and multiplies each tile by its entry.
///
/// The checker reads `config.json`, `hf_quant_config.json` and safetensors headers only, so a
/// malformed or unsupported checkpoint is refused by name before any weight byte is read. The
/// converter writes `<output>.partial`, then renames it into place; it never modifies the source.
///
/// Foundation only: the format checks and the arithmetic compile and run under plain `swiftc`,
/// without the engine's MLX toolchain (`scripts/parity/engine-foundation-proof.mjs`).
enum NativeModelOptImport {
  static let maximumConfigurationBytes = 16 << 20
  static let maximumHeaderBytes = 64 << 20
  /// Round-to-nearest bf16 keeps 8 significand bits, so its relative error is at most 2^-8.
  static let bf16RelativeBound: Float = 0.00390625
  /// The bound the converter enforces on the pack it declares.
  static let declaredRelativeBound: Float = bf16RelativeBound
  static let absoluteFloor: Float = 1e-8
  static let blockRows = 128
  static let blockColumns = 128

  // MARK: - Layout

  enum Algorithm: String, Sendable, CaseIterable {
    case nvfp4 = "NVFP4"
    case fp8 = "FP8"
    case fp8Block = "FP8_BLOCK"
  }

  struct Layout: Sendable, Equatable {
    /// Every layout the config groups declare. Real ModelOpt checkpoints mix them: the Nemotron 3.5
    /// Lightning export keeps its attention projections in FP8 and its experts in NVFP4.
    var algorithms: Set<Algorithm>
    var groupSize: Int
    var blockRows: Int
    var blockColumns: Int
    /// `quantization_config.quant_method` (or the config-group spelling) for receipts and refusals.
    var method: String
    /// The layout named in a receipt: NVFP4 when present, otherwise the FP8 variant.
    var algorithm: Algorithm {
      if algorithms.contains(.nvfp4) { return .nvfp4 }
      if algorithms.contains(.fp8Block) { return .fp8Block }
      return .fp8
    }
  }

  /// The ModelOpt layout this `config.json` (or `llm_config` / `text_config` / `hf_quant_config.json`
  /// sidecar) declares, or nil when the folder is not ModelOpt. MLX-native folders
  /// (`configuration["quantization"]`) are never claimed here, and a folder whose groups disagree on
  /// one layout is refused rather than half-read.
  static func layout(_ configuration: [String: Any], sidecar: [String: Any]? = nil) -> Layout? {
    let inner = (configuration["text_config"] as? [String: Any])
      ?? (configuration["llm_config"] as? [String: Any])
    guard configuration["quantization"] == nil, inner?["quantization"] == nil else { return nil }
    let sidecarProducer = ((sidecar?["producer"] as? [String: Any])?["name"] as? String)?.lowercased()
    let quant = (configuration["quantization_config"] as? [String: Any])
      ?? (inner?["quantization_config"] as? [String: Any])
      ?? (sidecarProducer == "modelopt" ? (sidecar?["quantization"] as? [String: Any]) : nil)
    guard let quant else { return nil }
    let method = (quant["quant_method"] as? String)?.lowercased()
      ?? (sidecarProducer == "modelopt" ? "modelopt" : "")
    guard ["modelopt", "nvfp4", "fp8", "fp8_block", "fp8_block_128"].contains(method)
      || quant["config_groups"] != nil
      || (sidecarProducer == "modelopt" && quant["quantized_layers"] != nil)
    else { return nil }

    var algorithms: Set<Algorithm> = []
    var groupSize = 0
    let groups = quant["config_groups"] as? [String: Any] ?? [:]
    for key in groups.keys.sorted() {
      guard let group = groups[key] as? [String: Any],
        let weights = group["weights"] as? [String: Any]
      else { continue }
      let bits = weights["num_bits"] as? Int ?? 0
      let kind = (weights["type"] as? String)?.lowercased() ?? "float"
      let declaredGroup = weights["group_size"] as? Int ?? 0
      if bits == 4, declaredGroup == 16, kind == "float" {
        algorithms.insert(.nvfp4)
        groupSize = 16
      } else if bits == 8, kind == "float" {
        algorithms.insert(quant["weight_block_size"] != nil ? .fp8Block : .fp8)
      } else {
        return nil
      }
    }
    if algorithms.isEmpty {
      switch method {
      case "nvfp4": algorithms.insert(.nvfp4); groupSize = 16
      case "fp8": algorithms.insert(.fp8)
      case "fp8_block", "fp8_block_128": algorithms.insert(.fp8Block)
      default: break
      }
    }
    if algorithms.isEmpty, let perModule = (sidecar?["quantization"] as? [String: Any]) ?? (quant["quantized_layers"] != nil ? quant : nil) {
      let candidates = (perModule["quantized_layers"] as? [String: Any]) ?? perModule
      for (_, value) in candidates {
        guard let entry = value as? [String: Any], let algo = entry["quant_algo"] as? String else { continue }
        if algo.uppercased().contains("NVFP4") {
          algorithms.insert(.nvfp4)
          groupSize = (entry["group_size"] as? Int) ?? 16
        } else if algo.uppercased().contains("FP8") {
          algorithms.insert(.fp8)
        }
      }
    }
    guard !algorithms.isEmpty else { return nil }
    let block = quant["weight_block_size"] as? [Int] ?? []
    return Layout(algorithms: algorithms, groupSize: groupSize,
      blockRows: block.count == 2 ? block[0] : blockRows,
      blockColumns: block.count == 2 ? block[1] : blockColumns,
      method: method.isEmpty ? algorithms.first!.rawValue : method)
  }

  // MARK: - Headers

  typealias Tensor = NativeSafetensorsHeaders.Tensor
  typealias Header = NativeSafetensorsHeaders.Header

  static func headers(directory: URL) throws -> [Header] {
    try NativeSafetensorsHeaders.all(in: directory)
  }

  static func readHeader(_ url: URL) throws -> Header {
    try NativeSafetensorsHeaders.read(url)
  }

  // MARK: - Plan

  struct Layer: Sendable, Equatable {
    let base: String
    let algorithm: Algorithm
    let rows: Int
    let columns: Int
    /// Elements per block scale group: 16 for NVFP4, one per tensor for FP8.
    let groupSize: Int
    let scaleName: String
    var globalScaleName: String? = nil
    var blockShape: [Int] = []
    /// NVFP4 only: every folded scale is exactly an E4M3 value, so a size-preserving MLX repack
    /// would add no error. Always false for FP8, which has no folding step.
    var foldedScalesExact = false
    /// compressed-tensors `nvfp4-pack-quantized` (row 2540): the packed weight is `<base>.weight_packed` and its global scale
    /// `<base>.weight_global_scale` divides the block scale (the checkpoint stores 448 * 6 / amax, the inverse of ModelOpt's).
    var packedWeight = false
    var globalInverse = false
    /// compressed-tensors FP8 per-channel scales (row 2540): one scale per output row, any float width, shape [rows, 1].
    var perRowScale = false
    var weightTensorName: String { base + (packedWeight ? ".weight_packed" : ".weight") }
  }

  struct Plan: Sendable {
    let layout: Layout
    let layers: [Layer]
    let copyThrough: [String]
    let sourceBytes: Int
    /// True when every NVFP4 layer's folded scale is representable in E4M3, so a size-preserving MLX
    /// `nvfp4` repack would add no error. Recorded for the follow-up loader wiring; not claimed now.
    let exactMLXNVFP4: Bool
    /// `input_scale` tensors of quantized layers and `k_scale`/`v_scale` KV-cache scales that the
    /// weights-only bf16 pack does not carry.
    var activationScalesDropped = 0
    var kvCacheScalesDropped = 0
  }

  /// Validates every quantized tensor's companions and geometry from headers alone, and names the
  /// tensors that pass through untouched.
  static func plan(directory: URL, configuration: [String: Any], sidecar: [String: Any]?) throws -> Plan {
    guard let layout = layout(configuration, sidecar: sidecar) else {
      throw CoreFailure(code: "invalid_input", message: "This folder does not declare a ModelOpt quantization layout.")
    }
    return try plan(layout: layout, index: NativeSafetensorsHeaders.index(in: directory), foldScalesIn: directory)
  }

  /// Direct execution retains each multiplier and only needs the header validation pass.
  static func plan(layout: Layout, index: [String: (Header, Tensor)], foldScalesIn directory: URL?) throws -> Plan {
    let sourceBytes = try index.values.reduce(0) { total, entry in
      let (bytes, overflow) = total.addingReportingOverflow(entry.1.byteCount)
      guard !overflow else { throw CoreFailure(code: "invalid_model", message: "ModelOpt tensor payload size overflows.") }
      return bytes
    }
    var layers: [Layer] = []
    var consumed: Set<String> = []
    var activationScales = 0
    let weightNames = index.keys.filter { $0.hasSuffix(".weight") }.sorted()
    // compressed-tensors NVFP4 (row 2540): `<base>.weight_packed` U8 [rows, columns / 2], an F8_E4M3 block scale per 16 values
    // and one F32 `weight_global_scale` that divides the block scale. `input_global_scale` is an activation scale (dropped).
    for name in index.keys.filter({ $0.hasSuffix(".weight_packed") }).sorted() {
      let base = String(name.dropLast(".weight_packed".count))
      let weight = index[name]!.1
      guard weight.dtype == "U8", weight.shape.count == 2, weight.shape[0] > 0, weight.shape[1] > 0,
        let scale = index[base + ".weight_scale"]?.1, scale.dtype == "F8_E4M3",
        let global = index[base + ".weight_global_scale"]?.1, global.dtype == "F32", global.elementCount == 1
      else {
        throw CoreFailure(code: "unsupported_format",
          message: "compressed-tensors layer \(base) needs U8 packed weights, an F8_E4M3 block scale and one F32 weight_global_scale.")
      }
      let rows = weight.shape[0], packedColumns = weight.shape[1]
      guard packedColumns % 8 == 0, scale.shape == [rows, packedColumns / 8], weight.byteCount == rows * packedColumns else {
        throw CoreFailure(code: "invalid_model",
          message: "compressed-tensors layer \(base) packs \(packedColumns) bytes per row with scales \(scale.shape); one scale covers 16 values.")
      }
      var layer = Layer(base: base, algorithm: .nvfp4, rows: rows, columns: packedColumns * 2, groupSize: 16,
        scaleName: base + ".weight_scale", globalScaleName: base + ".weight_global_scale")
      layer.packedWeight = true
      layer.globalInverse = true
      layers.append(layer)
      consumed.formUnion([name, base + ".weight_scale", base + ".weight_global_scale"])
      if index[base + ".input_global_scale"] != nil { consumed.insert(base + ".input_global_scale"); activationScales += 1 }
    }
    // A three-dimensional stacked expert weight with a scale companion is not this layout: ModelOpt
    // writes one two-dimensional weight per expert. Name it instead of copying a packed tensor.
    for name in weightNames {
      let base = String(name.dropLast(".weight".count))
      let hasScale = index[base + ".weight_scale"] != nil || index[base + ".weight_scale_inv"] != nil
      if hasScale, index[name]!.1.shape.count != 2 {
        throw CoreFailure(code: "unsupported_format",
          message: "Quantized tensor \(base) has rank \(index[name]!.1.shape.count); ModelOpt writes one two-dimensional weight per module.")
      }
    }
    for name in weightNames {
      let base = String(name.dropLast(".weight".count))
      let weight = index[name]!.1
      guard weight.shape.count == 2, weight.shape[0] > 0, weight.shape[1] > 0 else { continue }
      let rows = weight.shape[0]
      let columns = weight.shape[1]
      let scale = index[base + ".weight_scale"]?.1
      let global = index[base + ".weight_scale_2"]?.1
      let inverse = index[base + ".weight_scale_inv"]?.1
      guard rows <= Int.max / columns else {
        throw CoreFailure(code: "invalid_model", message: "ModelOpt tensor dimensions overflow at " + base)
      }

      if let global {
        guard weight.dtype == "U8", let scale, scale.dtype == "F8_E4M3", global.dtype == "F32",
          global.elementCount == 1, global.byteCount == 4, scale.byteCount == scale.elementCount
        else {
          throw CoreFailure(code: "unsupported_format",
            message: "NVFP4 layer \(base) needs packed U8 weights, an F8_E4M3 block scale and one F32 global scale; found \(weight.dtype)/\(scale?.dtype ?? "none")/\(global.dtype).")
        }
        // ModelOpt stores two E2M1 codes per byte, so the header's input width is half the values.
        let packedColumns = weight.shape[1]
        guard packedColumns <= Int.max / 2, rows * packedColumns <= Int.max / 4 else {
          throw CoreFailure(code: "invalid_model", message: "NVFP4 tensor dimensions overflow.")
        }
        let values = packedColumns * 2
        guard packedColumns % 8 == 0, scale.shape == [rows, packedColumns / 8] else {
          throw CoreFailure(code: "invalid_model",
            message: "NVFP4 layer \(base) packs \(packedColumns) bytes per row and declares scales \(scale.shape); one scale covers 16 values, so a row needs \(packedColumns / 8).")
        }
        guard weight.byteCount == rows * packedColumns else {
          throw CoreFailure(code: "invalid_model", message: "NVFP4 layer \(base) weight payload is not \(packedColumns) bytes per row.")
        }
        layers.append(Layer(base: base, algorithm: .nvfp4, rows: rows, columns: values,
          groupSize: 16, scaleName: base + ".weight_scale", globalScaleName: base + ".weight_scale_2"))
        consumed.formUnion([name, base + ".weight_scale", base + ".weight_scale_2"])
        continue
      }

      guard weight.dtype == "F8_E4M3" || weight.dtype == "F8_E5M2" else {
        continue
      }
      if let scale, scale.dtype == "F32", scale.elementCount == 1 {
        guard weight.byteCount == rows * columns else {
          throw CoreFailure(code: "invalid_model", message: "FP8 layer \(base) payload size does not match its header.")
        }
        layers.append(Layer(base: base, algorithm: .fp8, rows: rows, columns: columns,
          groupSize: 1, scaleName: base + ".weight_scale"))
        consumed.formUnion([name, base + ".weight_scale"])
        continue
      }
      // compressed-tensors FP8 per-channel (row 2540): one scale per output row, F32, BF16 or F16.
      if let scale, ["F32", "BF16", "F16"].contains(scale.dtype), scale.elementCount == rows, rows > 1,
        scale.shape == [rows, 1] || scale.shape == [rows] {
        guard weight.byteCount == rows * columns else {
          throw CoreFailure(code: "invalid_model", message: "FP8 layer \(base) payload size does not match its header.")
        }
        var layer = Layer(base: base, algorithm: .fp8, rows: rows, columns: columns, groupSize: 1, scaleName: base + ".weight_scale")
        layer.perRowScale = true
        layers.append(layer)
        consumed.formUnion([name, base + ".weight_scale"])
        continue
      }
      if let inverse, inverse.dtype == "F32", inverse.shape.count == 2 {
        let expected = [(rows + layout.blockRows - 1) / layout.blockRows,
          (columns + layout.blockColumns - 1) / layout.blockColumns]
        guard inverse.shape == expected, weight.byteCount == rows * columns else {
          throw CoreFailure(code: "invalid_model",
            message: "FP8 block layer \(base) has scale shape \(inverse.shape) or a short payload; expected \(expected).")
        }
        layers.append(Layer(base: base, algorithm: .fp8Block, rows: rows, columns: columns,
          groupSize: 1, scaleName: base + ".weight_scale_inv", blockShape: inverse.shape))
        consumed.formUnion([name, base + ".weight_scale_inv"])
        continue
      }
      guard scale != nil || inverse != nil else {
        throw CoreFailure(code: "invalid_model",
          message: "FP8 layer \(base) has no weight scale; a bare FP8 weight declares no number format.")
      }
      throw CoreFailure(code: "unsupported_format",
        message: "FP8 layer \(base) has scale \(scale?.dtype ?? "none") \(scale?.shape ?? []) and inverse \(inverse?.dtype ?? "none") \(inverse?.shape ?? []); this importer declares one F32 per tensor or a block grid.")
    }
    guard !layers.isEmpty else {
      throw CoreFailure(code: "unsupported_format",
        message: "The checkpoint declares ModelOpt \(layout.algorithm.rawValue) but no tensor matched that layout.")
    }
    // ModelOpt also stores activation scales (`input_scale`, W8A8 FP8 layers) and FP8 KV-cache scales
    // (`k_scale`, `v_scale` next to a bf16 attention projection). The bf16 pack dequantizes weights only
    // and runs activations and the KV cache in bf16, so these are dropped, and counted in the receipt.
    var kvCacheScales = 0
    for layer in layers where index[layer.base + ".input_scale"] != nil {
      consumed.insert(layer.base + ".input_scale")
      activationScales += 1
    }
    for name in index.keys.sorted() where name.hasSuffix(".k_scale") || name.hasSuffix(".v_scale") {
      let base = String(name.dropLast(".k_scale".count))
      guard index[base + ".weight"] != nil, !consumed.contains(base + ".weight") else { continue }
      consumed.insert(name)
      kvCacheScales += 1
    }
    if let directory {
      for slot in layers.indices where layers[slot].algorithm == .nvfp4 {
        layers[slot].foldedScalesExact = foldedScalesAreExact(directory: directory, index: index, layer: layers[slot])
      }
    }
    let exact = layers.allSatisfy { $0.algorithm != .nvfp4 || $0.foldedScalesExact }
    var copyThrough: [String] = []
    for name in index.keys.sorted() where !consumed.contains(name) {
      if name.hasSuffix(".weight_scale") || name.hasSuffix(".weight_scale_2")
        || name.hasSuffix(".weight_scale_inv") || name.hasSuffix(".input_scale")
        || name.hasSuffix(".weight_global_scale") || name.hasSuffix(".input_global_scale") {
        throw CoreFailure(code: "invalid_model",
          message: "Scale tensor \(name) has no quantized weight; the checkpoint is inconsistent.")
      }
      copyThrough.append(name)
    }
    return Plan(layout: layout, layers: layers.sorted { $0.base < $1.base },
      copyThrough: copyThrough, sourceBytes: sourceBytes, exactMLXNVFP4: exact,
      activationScalesDropped: activationScales, kvCacheScalesDropped: kvCacheScales)
  }

  /// Whether every block scale multiplied by its global scale survives an E4M3 round trip exactly.
  /// This reads only scale bytes; it never decodes a 4-bit weight to answer the question.
  static func foldedScalesAreExact(directory: URL, index: [String: (Header, Tensor)], layer: Layer) -> Bool {
    guard let (scaleHeader, scaleTensor) = index[layer.scaleName],
      let globalName = layer.globalScaleName, let (globalHeader, globalTensor) = index[globalName],
      let scaleBytes = try? read(directory: directory, tensor: scaleTensor, header: scaleHeader),
      let globalBytes = try? read(directory: directory, tensor: globalTensor, header: globalHeader),
      let rawGlobal = floats(globalBytes).first, rawGlobal.isFinite, rawGlobal != 0
    else { return false }
    let globalValue = layer.globalInverse ? 1 / rawGlobal : rawGlobal
    for byte in scaleBytes {
      let value = float8(byte) * globalValue
      guard let code = encodeFloat8(value), float8(code) == value else { return false }
    }
    return true
  }

  // MARK: - Number formats

  /// E2M1 (NVFP4) codebook: magnitude by 3-bit code, sign in bit 3.
  static let e2m1: [Float] = [0, 0.5, 1, 1.5, 2, 3, 4, 6]

  static func nvfp4(_ nibble: UInt8) -> Float {
    let magnitude = e2m1[Int(nibble & 0x7)]
    return nibble & 0x8 == 0 ? magnitude : -magnitude
  }

  /// E4M3 FN (`F8_E4M3`, bias 7, no infinities; `0x7F`/`0xFF` are NaN), as safetensors stores it.
  static func float8(_ byte: UInt8) -> Float {
    let sign: Float = byte & 0x80 == 0 ? 1 : -1
    let exponent = Int((byte >> 3) & 0xF)
    let mantissa = Int(byte & 0x7)
    if exponent == 0xF, mantissa == 0x7 { return .nan }
    if exponent == 0 { return sign * Float(mantissa) * (1.0 / 512) }
    return sign * (1 + Float(mantissa) / 8) * exp2f(Float(exponent - 7))
  }

  /// The nearest finite E4M3 code to `value`, or nil when the magnitude is beyond 448. Codes 0...126
  /// are strictly increasing, so a binary search finds the nearest representable magnitude.
  static func encodeFloat8(_ value: Float) -> UInt8? {
    if value.isNaN { return 0x7F }
    // `value < 0` is false for negative zero, so read the sign bit itself: E4M3 stores -0 as 0x80
    // and the round trip has to come back to the same code.
    let sign: UInt8 = value.sign == .minus ? 0x80 : 0
    let magnitude = abs(value)
    if magnitude == 0 { return sign }
    if magnitude > 448 { return nil }
    var low: UInt8 = 0
    var high: UInt8 = 0x7E
    while low < high {
      let middle = UInt8((Int(low) + Int(high) + 1) / 2)
      if float8(middle) <= magnitude { low = middle } else { high = middle - 1 }
    }
    var best = low
    if low < 0x7E {
      let next = low + 1
      if abs(float8(next) - magnitude) < abs(float8(low) - magnitude) { best = next }
    }
    return sign | best
  }

  static func bfloat16(_ value: Float) -> UInt16 {
    let bits = value.bitPattern
    if value.isNaN { return 0x7FC0 }
    let rounded = bits &+ 0x7FFF &+ ((bits >> 16) & 1)
    return UInt16(truncatingIfNeeded: rounded >> 16)
  }

  static func bfloat16Value(_ half: UInt16) -> Float {
    Float(bitPattern: UInt32(half) << 16)
  }

  /// Little-endian F32 payload as values. Safetensors stores tensors little-endian, and this runs on
  /// Apple silicon, so the bytes are already the host order.
  static func floats(_ data: Data) -> [Float] {
    var values = [Float](repeating: 0, count: data.count / 4)
    data.withUnsafeBytes { raw in
      for index in values.indices { values[index] = raw.loadUnaligned(fromByteOffset: index * 4, as: Float.self) }
    }
    return values
  }

  /// A scale tensor's values by declared width: F32 as stored, BF16 and F16 widened (compressed-tensors writes BF16 scales).
  static func scaleValues(_ data: Data, dtype: String) -> [Float] {
    switch dtype {
    case "BF16":
      var values = [Float](repeating: 0, count: data.count / 2)
      data.withUnsafeBytes { raw in
        for index in values.indices {
          values[index] = Float(bitPattern: UInt32(raw.loadUnaligned(fromByteOffset: index * 2, as: UInt16.self)) << 16)
        }
      }
      return values
    case "F16":
      var values = [Float](repeating: 0, count: data.count / 2)
      data.withUnsafeBytes { raw in
        for index in values.indices { values[index] = Float(raw.loadUnaligned(fromByteOffset: index * 2, as: Float16.self)) }
      }
      return values
    default:
      return floats(data)
    }
  }

  // MARK: - Conversion

  struct LayerReport: Encodable, Equatable {
    let layer: String
    let algorithm: String
    let rows: Int
    let columns: Int
    /// Largest relative difference between the exact dequantization and the written bf16 value.
    let maxRelativeError: Double
    /// Mean absolute difference over the layer, in the source's own units.
    let meanAbsoluteError: Double
    let withinBound: Bool
    /// NVFP4: a size-preserving MLX repack would be bit-exact for this layer.
    let exactMLXNVFP4: Bool
  }

  struct Report: Encodable {
    let object = "orvlet.modelopt-import"
    let source: String
    let output: String
    let method: String
    let algorithm: String
    let declaredPack = "bf16 safetensors, config.json without quantization_config"
    let declaredRelativeBound: Double
    let sourceBytes: Int
    let outputBytes: Int
    let nvfp4Layers: Int
    let fp8Layers: Int
    let fp8BlockLayers: Int
    let passthroughTensors: Int
    let activationScalesDropped: Int
    let kvCacheScalesDropped: Int
    let exactMLXNVFP4RepackAvailable: Bool
    let shards: Int
    /// Aggregate over every converted layer (the `layers` list below keeps only the worst).
    let convertedLayers: Int
    let convertedElements: Int
    let maxRelativeError: Double
    let meanAbsoluteError: Double
    let allLayersWithinBound: Bool
    /// The layers with the largest relative error, at most `reportedLayerLimit`.
    let layers: [LayerReport]
    let layersOmitted: Int
    let milliseconds: Int
    var withinBound: Bool { allLayersWithinBound }
  }

  /// Output shards stay below this size so a 30-billion-parameter pack is written, and later
  /// loaded, one bounded file at a time instead of as one multi-ten-gigabyte buffer.
  static let maximumShardBytes = 4 << 30
  /// The receipt keeps this many layers (the worst by relative error); the aggregate covers all.
  static let reportedLayerLimit = 64

  /// Converts once into `<output>.partial` and renames it. Refuses when any layer's measured error
  /// exceeds the declared bf16 bound, so no pack is published with an unstated number format.
  ///
  /// Memory is bounded by the largest single tensor plus one shard header: each tensor is decoded,
  /// written to its shard and released, in the order the shard headers announce. A pack that fits
  /// one shard keeps the single-file `model.safetensors` name; a larger one writes
  /// `model-NNNNN-of-NNNNN.safetensors` plus `model.safetensors.index.json`.
  static func convert(source: URL, output: URL, configuration: [String: Any], sidecar: [String: Any]?,
    shardBytesLimit: Int = maximumShardBytes) throws -> Report
  {
    let clock = Date()
    let plan = try plan(directory: source, configuration: configuration, sidecar: sidecar)
    let partial = URL(fileURLWithPath: output.path + ".partial", isDirectory: true)
    let fileManager = FileManager.default
    if fileManager.fileExists(atPath: output.path) || fileManager.fileExists(atPath: partial.path) {
      throw CoreFailure(code: "invalid_input", message: "The output folder already exists; refusing to overwrite \(output.path).")
    }
    try fileManager.createDirectory(at: partial, withIntermediateDirectories: true)
    do {
      let index = try NativeSafetensorsHeaders.index(in: source)
      let layersByWeight = Dictionary(uniqueKeysWithValues: plan.layers.map { ($0.base + ".weight", $0) })

      // Announce every output tensor before any payload byte moves, so shard headers are exact.
      struct Output { let name: String; let dtype: String; let shape: [Int]; let byteCount: Int }
      var outputs: [Output] = plan.layers.map {
        Output(name: $0.base + ".weight", dtype: "BF16", shape: [$0.rows, $0.columns], byteCount: $0.rows * $0.columns * 2)
      }
      for name in plan.copyThrough {
        guard let (_, tensor) = index[name] else { continue }
        outputs.append(Output(name: name, dtype: tensor.dtype, shape: tensor.shape, byteCount: tensor.byteCount))
      }
      outputs.sort { $0.name < $1.name }
      var shards: [[Output]] = [[]]
      var shardBytes = 0
      for item in outputs {
        if shardBytes > 0, shardBytes + item.byteCount > shardBytesLimit {
          shards.append([])
          shardBytes = 0
        }
        shards[shards.count - 1].append(item)
        shardBytes += item.byteCount
      }
      func shardName(_ number: Int) -> String {
        shards.count == 1 ? "model.safetensors"
          : String(format: "model-%05d-of-%05d.safetensors", number + 1, shards.count)
      }

      var reports: [LayerReport] = []
      var weightMap: [String: String] = [:]
      var outputBytes = 0
      for (number, shard) in shards.enumerated() {
        var header: [String: Any] = [:]
        var offset = 0
        for item in shard {
          header[item.name] = ["dtype": item.dtype, "shape": item.shape, "data_offsets": [offset, offset + item.byteCount]]
          offset += item.byteCount
          weightMap[item.name] = shardName(number)
        }
        header["__metadata__"] = ["format": "pt"]
        var json = try JSONSerialization.data(withJSONObject: header, options: [.sortedKeys])
        while (json.count + 8) % 8 != 0 { json.append(0x20) }
        var length = UInt64(json.count)
        let url = partial.appendingPathComponent(shardName(number))
        guard fileManager.createFile(atPath: url.path, contents: nil) else {
          throw CoreFailure(code: "io_failure", message: "Could not create \(url.lastPathComponent).")
        }
        let handle = try FileHandle(forWritingTo: url)
        defer { try? handle.close() }
        try handle.write(contentsOf: withUnsafeBytes(of: &length) { Data($0) })
        try handle.write(contentsOf: json)
        for item in shard {
          let bytes: Data
          if let layer = layersByWeight[item.name] {
            let result = try convertLayer(layer: layer, index: index, directory: source)
            reports.append(result.report)
            bytes = result.bytes
          } else if let (tensorHeader, tensor) = index[item.name] {
            bytes = try read(directory: source, tensor: tensor, header: tensorHeader)
          } else {
            throw CoreFailure(code: "invalid_model", message: "Tensor \(item.name) vanished during conversion.")
          }
          guard bytes.count == item.byteCount else {
            throw CoreFailure(code: "invalid_model", message: "Tensor \(item.name) produced \(bytes.count) bytes, expected \(item.byteCount).")
          }
          // Stop before writing further shards once a layer exceeds the declared bound.
          if let last = reports.last, !last.withinBound {
            throw CoreFailure(code: "unsupported_format",
              message: "The declared bf16 pack exceeds the \(declaredRelativeBound) relative bound on layer \(last.layer); nothing was written.")
          }
          try handle.write(contentsOf: bytes)
          outputBytes += bytes.count
        }
      }
      if shards.count > 1 {
        let indexJSON: [String: Any] = ["metadata": ["total_size": outputBytes], "weight_map": weightMap]
        try JSONSerialization.data(withJSONObject: indexJSON, options: [.sortedKeys, .prettyPrinted])
          .write(to: partial.appendingPathComponent("model.safetensors.index.json"))
      }
      var converted = configuration
      converted.removeValue(forKey: "quantization_config")
      if var llm = converted["llm_config"] as? [String: Any] {
        llm.removeValue(forKey: "quantization_config")
        converted["llm_config"] = llm
      }
      if var text = converted["text_config"] as? [String: Any] {
        text.removeValue(forKey: "quantization_config")
        converted["text_config"] = text
      }
      converted["orvlet_modelopt_import"] = [
        "method": plan.layout.method,
        "algorithm": plan.layout.algorithm.rawValue,
        "declaredPack": "bf16",
        "sourceBytes": plan.sourceBytes,
      ] as [String: Any]
      let configData = try JSONSerialization.data(withJSONObject: converted, options: [.sortedKeys, .prettyPrinted])
      try configData.write(to: partial.appendingPathComponent("config.json"))
      for name in ["tokenizer.json", "tokenizer_config.json", "chat_template.jinja", "generation_config.json",
        "special_tokens_map.json", "vocab.json", "merges.txt", "preprocessor_config.json", "processor_config.json"]
      where fileManager.fileExists(atPath: source.appendingPathComponent(name).path) {
        try fileManager.copyItem(at: source.appendingPathComponent(name), to: partial.appendingPathComponent(name))
      }
      let allWithin = reports.allSatisfy(\.withinBound)
      let totalElements = reports.reduce(0.0) { $0 + Double($1.rows) * Double($1.columns) }
      let totalAbsolute = reports.reduce(0.0) { $0 + $1.meanAbsoluteError * Double($1.rows) * Double($1.columns) }
      let worst = reports.sorted { ($0.maxRelativeError, $1.layer) > ($1.maxRelativeError, $0.layer) }
        .prefix(reportedLayerLimit)
      let report = Report(
        source: source.path, output: output.path, method: plan.layout.method,
        algorithm: plan.layout.algorithm.rawValue,
        declaredRelativeBound: Double(declaredRelativeBound), sourceBytes: plan.sourceBytes,
        outputBytes: outputBytes,
        nvfp4Layers: plan.layers.filter { $0.algorithm == .nvfp4 }.count,
        fp8Layers: plan.layers.filter { $0.algorithm == .fp8 }.count,
        fp8BlockLayers: plan.layers.filter { $0.algorithm == .fp8Block }.count,
        passthroughTensors: plan.copyThrough.count,
        activationScalesDropped: plan.activationScalesDropped, kvCacheScalesDropped: plan.kvCacheScalesDropped,
        exactMLXNVFP4RepackAvailable: plan.exactMLXNVFP4,
        shards: shards.count, convertedLayers: reports.count,
        convertedElements: Int(totalElements),
        maxRelativeError: reports.map(\.maxRelativeError).max() ?? 0,
        meanAbsoluteError: totalElements > 0 ? totalAbsolute / totalElements : 0,
        allLayersWithinBound: allWithin,
        layers: Array(worst), layersOmitted: max(0, reports.count - reportedLayerLimit),
        milliseconds: Int(Date().timeIntervalSince(clock) * 1000))
      if fileManager.fileExists(atPath: output.path) {
        throw CoreFailure(code: "invalid_input", message: "The output folder appeared during conversion; refusing to replace it.")
      }
      try fileManager.moveItem(at: partial, to: output)
      return report
    } catch {
      try? fileManager.removeItem(at: partial)
      throw error
    }
  }

  /// E4M3 decode table: all 256 codes, so the hot loops never call `exp2f`.
  static let e4m3Table: [Float] = (0 ... 255).map { float8(UInt8($0)) }
  /// E2M1 decode table including the sign bit.
  static let e2m1Table: [Float] = (0 ... 15).map { nvfp4(UInt8($0)) }

  static func convertLayer(layer: Layer, index: [String: (Header, Tensor)], directory: URL) throws
    -> (report: LayerReport, bytes: Data)
  {
    guard let (weightHeader, weightTensor) = index[layer.weightTensorName] else {
      throw CoreFailure(code: "invalid_model", message: "Layer \(layer.base) has no weight tensor.")
    }
    let weight = try read(directory: directory, tensor: weightTensor, header: weightHeader)
    let rows = layer.rows
    let columns = layer.columns
    var output = Data(count: rows * columns * 2)

    var scaleBytes = Data()
    var blockScales: [Float] = []
    var global: Float = 1
    switch layer.algorithm {
    case .nvfp4:
      guard let (scaleHeader, scaleTensor) = index[layer.scaleName],
        let globalName = layer.globalScaleName, let (globalHeader, globalTensor) = index[globalName]
      else { throw CoreFailure(code: "invalid_model", message: "NVFP4 layer \(layer.base) is missing a scale tensor.") }
      scaleBytes = try read(directory: directory, tensor: scaleTensor, header: scaleHeader)
      let globals = try read(directory: directory, tensor: globalTensor, header: globalHeader)
      guard let first = floats(globals).first else {
        throw CoreFailure(code: "invalid_model", message: "NVFP4 layer \(layer.base) has a truncated global scale.")
      }
      guard first.isFinite, first != 0 else {
        throw CoreFailure(code: "invalid_model", message: "NVFP4 layer \(layer.base) has a non-finite global scale.")
      }
      global = layer.globalInverse ? 1 / first : first
      let groups = columns / 16
      guard weight.count == rows * (columns / 2), scaleBytes.count == rows * groups else {
        throw CoreFailure(code: "invalid_model", message: "NVFP4 layer \(layer.base) payload size does not match its header.")
      }
    case .fp8, .fp8Block:
      guard let (scaleHeader, scaleTensor) = index[layer.scaleName] else {
        throw CoreFailure(code: "invalid_model", message: "FP8 layer \(layer.base) is missing a scale tensor.")
      }
      blockScales = scaleValues(try read(directory: directory, tensor: scaleTensor, header: scaleHeader), dtype: scaleTensor.dtype)
      guard weight.count == rows * columns else {
        throw CoreFailure(code: "invalid_model", message: "FP8 layer \(layer.base) payload size does not match its header.")
      }
      let scaleRows = (rows + blockRows - 1) / blockRows
      let scaleColumns = (columns + blockColumns - 1) / blockColumns
      guard layer.algorithm == .fp8 ? blockScales.count == (layer.perRowScale ? rows : 1) : blockScales.count == scaleRows * scaleColumns else {
        throw CoreFailure(code: "invalid_model", message: "FP8 layer \(layer.base) scale payload size does not match its header.")
      }
    }

    // Row chunks decode in parallel; each writes only its own rows and its own error slot.
    let chunkRows = max(1, min(64, rows))
    let chunkCount = (rows + chunkRows - 1) / chunkRows
    var chunkMax = [Double](repeating: 0, count: chunkCount)
    var chunkTotal = [Double](repeating: 0, count: chunkCount)
    let algorithm = layer.algorithm
    let perRowScale = layer.perRowScale
    weight.withUnsafeBytes { weightRaw in
      scaleBytes.withUnsafeBytes { scaleRaw in
        output.withUnsafeMutableBytes { outputRaw in
          chunkMax.withUnsafeMutableBufferPointer { maxSlots in
            chunkTotal.withUnsafeMutableBufferPointer { totalSlots in
              let weightBase = weightRaw.bindMemory(to: UInt8.self).baseAddress
              let scaleBase = scaleRaw.bindMemory(to: UInt8.self).baseAddress
              let outBase = outputRaw.bindMemory(to: UInt16.self).baseAddress
              let maxBase = maxSlots.baseAddress
              let totalBase = totalSlots.baseAddress
              blockScales.withUnsafeBufferPointer { fp8Scales in
                DispatchQueue.concurrentPerform(iterations: chunkCount) { chunk in
                  let start = chunk * chunkRows
                  let end = min(rows, start + chunkRows)
                  let result = decodeRows(
                    algorithm: algorithm, rows: start ..< end, columns: columns, weight: weightBase!,
                    scales: scaleBase, global: global, fp8Scales: fp8Scales, perRowScale: perRowScale, output: outBase!)
                  maxBase![chunk] = result.maxRelative
                  totalBase![chunk] = result.totalAbsolute
                }
              }
            }
          }
        }
      }
    }
    let maxRelative = chunkMax.max() ?? 0
    let totalAbsolute = chunkTotal.reduce(0, +)
    let count = rows * columns
    let report = LayerReport(layer: layer.base, algorithm: layer.algorithm.rawValue,
      rows: rows, columns: columns, maxRelativeError: maxRelative,
      meanAbsoluteError: count == 0 ? 0 : totalAbsolute / Double(count),
      withinBound: maxRelative <= Double(declaredRelativeBound) + 1e-9,
      exactMLXNVFP4: layer.foldedScalesExact)
    return (report, output)
  }

  /// Decodes `rows` of one layer into bf16 and measures the rounding error against the exact
  /// float32 dequantization. Optimized even in a debug build: this loop runs over every weight.
  @_optimize(speed)
  static func decodeRows(
    algorithm: Algorithm, rows: Range<Int>, columns: Int, weight: UnsafePointer<UInt8>,
    scales: UnsafePointer<UInt8>?, global: Float, fp8Scales: UnsafeBufferPointer<Float>, perRowScale: Bool = false,
    output: UnsafeMutablePointer<UInt16>
  ) -> (maxRelative: Double, totalAbsolute: Double) {
    var maxRelative: Double = 0
    var totalAbsolute: Double = 0
    let e4m3 = e4m3Table
    let e2m1 = e2m1Table
    let floor = absoluteFloor
    let scaleColumns = (columns + blockColumns - 1) / blockColumns
    e4m3.withUnsafeBufferPointer { e4m3 in
      e2m1.withUnsafeBufferPointer { e2m1 in
        for row in rows {
          let rowOutput = output + row * columns
          @inline(__always) func store(_ value: Float, _ column: Int) {
            let bits = value.bitPattern
            let half: UInt16 = value.isNaN
              ? 0x7FC0 : UInt16(truncatingIfNeeded: (bits &+ 0x7FFF &+ ((bits >> 16) & 1)) >> 16)
            let restored = Float(bitPattern: UInt32(half) << 16)
            let difference = abs(restored - value)
            let relative = Double(difference / max(abs(value), floor))
            if relative > maxRelative { maxRelative = relative }
            totalAbsolute += Double(difference)
            rowOutput[column] = half
          }
          switch algorithm {
          case .nvfp4:
            let groups = columns / 16
            let packedRow = weight + row * (columns / 2)
            let scaleRow = scales! + row * groups
            for group in 0 ..< groups {
              let blockScale = e4m3[Int(scaleRow[group])] * global
              for pair in 0 ..< 8 {
                let byte = packedRow[group * 8 + pair]
                let first = group * 16 + pair * 2
                store(e2m1[Int(byte & 0xF)] * blockScale, first)
                store(e2m1[Int(byte >> 4)] * blockScale, first + 1)
              }
            }
          case .fp8:
            let scale = perRowScale ? fp8Scales[row] : fp8Scales[0]
            let weightRow = weight + row * columns
            for column in 0 ..< columns { store(e4m3[Int(weightRow[column])] * scale, column) }
          case .fp8Block:
            let weightRow = weight + row * columns
            let scaleRow = (row / blockRows) * scaleColumns
            for column in 0 ..< columns {
              store(e4m3[Int(weightRow[column])] * fp8Scales[scaleRow + column / blockColumns], column)
            }
          }
        }
      }
    }
    return (maxRelative, totalAbsolute)
  }

  // MARK: - Reading and writing

  static func read(directory: URL, tensor: Tensor, header: Header) throws -> Data {
    try NativeSafetensorsHeaders.read(directory: directory, tensor: tensor, header: header)
  }

  /// Writes one safetensors file: little-endian 64-bit header length, JSON header padded with spaces
  /// to an 8-byte boundary, then the payloads in header order.
  static func writeSafetensors(named name: String,
    tensors: [String: (dtype: String, shape: [Int], bytes: Data)], to directory: URL) throws
  {
    var header: [String: Any] = [:]
    var payload = Data()
    for key in tensors.keys.sorted() {
      let tensor = tensors[key]!
      header[key] = ["dtype": tensor.dtype, "shape": tensor.shape,
        "data_offsets": [payload.count, payload.count + tensor.bytes.count]]
      payload.append(tensor.bytes)
    }
    let json = try JSONSerialization.data(withJSONObject: header, options: [.sortedKeys])
    var padded = json
    while (padded.count + 8) % 8 != 0 { padded.append(0x20) }
    var length = UInt64(padded.count)
    var file = Data()
    withUnsafeBytes(of: &length) { file.append(contentsOf: $0) }
    file.append(padded)
    file.append(payload)
    try file.write(to: directory.appendingPathComponent(name))
  }
}
