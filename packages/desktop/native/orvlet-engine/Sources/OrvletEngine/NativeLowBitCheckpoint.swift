// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Admission check for MLX 1-bit and 2-bit affine checkpoints
/// (specs/low-bit-mlx-1bit-ternary-row-1971.md). Reads only `config.json` and the safetensors
/// headers, never tensor data, so a checkpoint that claims a low-bit geometry the pinned MLX
/// kernels or this contract cannot run is refused with a named reason before any weight is mapped.
///
/// Supported layout: MLX affine `bits` 1 or 2 (and 4 or 8 on higher-precision layers in
/// mixed-precision low-bit checkpoints such as OptiQ-2bit `lm_head`, `embed_tokens`, attention,
/// shared experts, hyper-connections and PLE shards), `group_size` 32, 64 or 128, packed `U32`
/// weights (`32 / bits` values per word), and matching `F16` or `BF16` scales and biases with one
/// pair per group along the input dimension. A 2-bit affine checkpoint is the ternary route: the
/// quantizer may use three of its four codes (roughly -scale, 0, +scale), and the runtime
/// dequantizes whatever codes it holds.
enum NativeLowBitCheckpoint {
  /// Low-bit widths that place a checkpoint under this admission contract.
  static let supportedBits: Set<Int> = [1, 2]
  /// All affine widths admitted across layers of a low-bit or mixed-precision low-bit checkpoint.
  static let admittedBits: Set<Int> = [1, 2, 4, 8]
  static let supportedGroups: Set<Int> = [32, 64, 128]
  static let supportedScaleDTypes: Set<String> = ["F16", "BF16"]
  static let maximumHeaderBytes = 64 << 20
  static let maximumConfigurationBytes = 4 << 20

  struct Layer: Equatable, Sendable {
    let name: String
    let bits: Int
    let groupSize: Int
    let rows: Int
    let inputs: Int
  }

  struct Summary: Equatable, Sendable {
    let layers: [Layer]
    var bits: Set<Int> { Set(layers.map(\.bits)) }
    var groupSizes: Set<Int> { Set(layers.map(\.groupSize)) }

    /// The human label for a catalog row: "1-bit", "2-bit ternary" or "mixed 1/2-bit".
    var label: String {
      let values = bits.sorted()
      if values == [1] { return "1-bit" }
      if values == [2] { return "2-bit ternary" }
      return "mixed " + values.map(String.init).joined(separator: "/") + "-bit"
    }

    /// Stored bits per weight across every admitted layer, including its F16 scale and bias.
    var bitsPerWeight: Double {
      var weightBits = 0.0, auxiliaryBits = 0.0, values = 0.0
      for layer in layers {
        let count = Double(layer.rows) * Double(layer.inputs)
        let packed = Double(layer.rows) * Double((layer.inputs * layer.bits + 31) / 32)
        weightBits += packed * 32
        auxiliaryBits += Double(layer.rows) * Double((layer.inputs + layer.groupSize - 1) / layer.groupSize) * 32
        values += count
      }
      return values > 0 ? (weightBits + auxiliaryBits) / values : 0
    }
  }

  /// The bits a configuration declares for one quantized module, or nil when the module has no
  /// entry and the checkpoint states no global bits (a layout this contract cannot admit).
  struct Declared: Equatable, Sendable {
    let bits: Int
    let groupSize: Int
    let mode: String
  }

  /// True when the configuration names bits 1 or 2 anywhere in its quantization block(s). Cheap:
  /// it reads the decoded JSON only, so ordinary 4/8-bit and 16-bit folders are untouched.
  static func declaresLowBit(_ configuration: [String: Any]) -> Bool {
    // A JANGH2 pack writes its codebook banks as `mode: jangt`/`jangtq2` with 2-3 bit widths;
    // those are not affine low-bit weights, and NativeJANGHFormatContract owns their admission.
    var roots = [configuration]
    if let text = configuration["text_config"] as? [String: Any] { roots.append(text) }
    if roots.contains(where: { ($0["jangtq"] as? [String: Any])?["codebook_family"] as? String == "odd-cubic" }) {
      return false
    }
    for key in ["quantization", "quantization_config"] {
      guard let block = configuration[key] as? [String: Any] else { continue }
      if let bits = block["bits"] as? Int, supportedBits.contains(bits) { return true }
      for value in block.values {
        if let layer = value as? [String: Any], let bits = layer["bits"] as? Int, supportedBits.contains(bits) {
          return true
        }
      }
    }
    return false
  }

  /// Resolves the declaration that applies to `module` (a tensor path without `.weight`).
  static func declared(_ configuration: [String: Any], module: String) -> Declared? {
    var global: Declared?
    for key in ["quantization", "quantization_config"] {
      guard let block = configuration[key] as? [String: Any] else { continue }
      if let bits = block["bits"] as? Int {
        global = Declared(
          bits: bits, groupSize: block["group_size"] as? Int ?? 64,
          mode: (block["mode"] as? String)?.lowercased() ?? "affine")
      }
      if let flag = block[module] as? Bool, !flag {
        return Declared(bits: 0, groupSize: 0, mode: "skip")
      }
      if let layer = block[module] as? [String: Any] {
        return Declared(
          bits: layer["bits"] as? Int ?? global?.bits ?? 0,
          groupSize: layer["group_size"] as? Int ?? global?.groupSize ?? 64,
          mode: (layer["mode"] as? String)?.lowercased() ?? global?.mode ?? "affine")
      }
    }
    return global
  }

  /// Validates the folder when it declares 1- or 2-bit affine weights; returns nil for any other
  /// format. Throws `unsupported_format` or `invalid_model` with the offending layer named.
  @discardableResult
  static func validate(directory: URL) throws -> Summary? {
    let configURL = directory.appendingPathComponent("config.json")
    guard let attributes = try? FileManager.default.attributesOfItem(atPath: configURL.path),
      let size = (attributes[.size] as? NSNumber)?.intValue, size > 0, size <= maximumConfigurationBytes,
      let data = try? Data(contentsOf: configURL),
      let configuration = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    else { return nil }
    // A JANGH2 pack's `bits` belong to its codebook expert banks (`jangtq2`), not to MLX affine
    // 1/2-bit weights; NativeJANGHFormatContract admits them (row 2153/2249).
    if (try? NativeJANGHFormatContract(
      configuration: data,
      sidecar: try? Data(contentsOf: directory.appendingPathComponent("jang_config.json")))) != nil
    {
      return nil
    }
    guard declaresLowBit(configuration) else { return nil }
    // A foreign packing (bitsandbytes, compressed-tensors, a vendor ternary format) is not MLX
    // affine and must never be reinterpreted as one.
    if let quant = configuration["quantization_config"] as? [String: Any],
      let method = quant["quant_method"] as? String, !method.isEmpty,
      configuration["quantization"] == nil {
      throw unsupported("This checkpoint declares \(method) quantization, not MLX affine 1- or 2-bit weights.")
    }
    var shardPaths = Set(
      ((try? FileManager.default.contentsOfDirectory(atPath: directory.path)) ?? [])
        .filter { $0.hasSuffix(".safetensors") })
    // Include safe relative subdirectory shards named by model.safetensors.index.json when present.
    let indexURL = directory.appendingPathComponent("model.safetensors.index.json")
    if let indexData = try? Data(contentsOf: indexURL), indexData.count <= maximumHeaderBytes,
      let indexRoot = try? JSONSerialization.jsonObject(with: indexData) as? [String: Any],
      let weightMap = indexRoot["weight_map"] as? [String: String]
    {
      for shard in Set(weightMap.values) where NativeSafetensorsIndex.isSafeShardPath(shard) {
        let candidate = directory.appendingPathComponent(shard)
        if FileManager.default.fileExists(atPath: candidate.path) { shardPaths.insert(shard) }
      }
    }
    let names = shardPaths.sorted()
    guard !names.isEmpty else {
      throw CoreFailure(code: "model_not_found", message: "The checkpoint has no .safetensors weights.")
    }
    var headers: [String: NativeNVFP4Checkpoint.TensorHeader] = [:]
    for name in names {
      let url = directory.appendingPathComponent(name)
      let attributes = try? FileManager.default.attributesOfItem(atPath: url.path)
      let fileSize = (attributes?[.size] as? NSNumber)?.intValue ?? 0
      guard fileSize > 0 else {
        throw CoreFailure(code: "invalid_model", message: "The weight file \(name) has no readable length.")
      }
      for (key, header) in try NativeNVFP4Checkpoint.readHeader(url) { headers[key] = header }
    }
    var layers: [Layer] = []
    for (key, scales) in headers.sorted(by: { $0.key < $1.key }) where key.hasSuffix(".scales") {
      let module = String(key.dropLast(".scales".count))
      guard let weight = headers[module + ".weight"] else {
        throw invalid("Low-bit tensor \(key) has no matching \(module).weight.")
      }
      guard let declared = declared(configuration, module: module) else {
        throw unsupported("Low-bit layer \(module) has no declared bits or group size.")
      }
      guard admittedBits.contains(declared.bits) else {
        throw unsupported("Low-bit layer \(module) declares \(declared.bits) bits; this contract admits 1, 2, 4 and 8.")
      }
      guard supportedGroups.contains(declared.groupSize) else {
        throw unsupported("Low-bit layer \(module) declares group size \(declared.groupSize); this contract admits 32, 64 and 128.")
      }
      if declared.mode == "q2_0" {
        guard declared.bits == 2, declared.groupSize == 64 else {
          throw unsupported("Low-bit layer \(module) declares mode 'q2_0' with \(declared.bits) bits and group size \(declared.groupSize); q2_0 requires 2 bits and group size 64.")
        }
        guard headers[module + ".biases"] == nil else {
          throw invalid("Low-bit q2_0 layer \(module) must not store a separate biases tensor (biases = -scales at runtime).")
        }
        guard weight.dtype == "U32", supportedScaleDTypes.contains(scales.dtype) else {
          throw unsupported("Low-bit q2_0 layer \(module) needs U32 weights and F16 or BF16 scales; found \(weight.dtype), \(scales.dtype).")
        }
        guard weight.shape.count >= 2, weight.shape.count == scales.shape.count else {
          throw invalid("Low-bit q2_0 layer \(module) has mismatched tensor ranks.")
        }
      } else {
        guard let biases = headers[module + ".biases"] else {
          throw invalid("Low-bit layer \(module) has no biases tensor; MLX affine quantization stores one bias per group.")
        }
        guard declared.mode == "affine" else {
          throw unsupported("Low-bit layer \(module) declares mode '\(declared.mode)'; only affine or q2_0 quantization is admitted.")
        }
        guard weight.dtype == "U32",
          supportedScaleDTypes.contains(scales.dtype),
          biases.dtype == scales.dtype
        else {
          throw unsupported("Low-bit layer \(module) needs U32 weights and matching F16 or BF16 scales and biases; found \(weight.dtype), \(scales.dtype), \(biases.dtype).")
        }
        guard weight.shape.count >= 2, weight.shape.count == scales.shape.count, scales.shape == biases.shape else {
          throw invalid("Low-bit layer \(module) has mismatched tensor ranks or scale/bias shapes.")
        }
      }
      let packed = weight.shape[weight.shape.count - 1]
      let groups = scales.shape[scales.shape.count - 1]
      guard packed > 0, groups > 0, Array(weight.shape.dropLast()) == Array(scales.shape.dropLast()) else {
        throw invalid("Low-bit layer \(module) has inconsistent shapes: weight \(weight.shape) vs scales \(scales.shape).")
      }
      let values = packed.multipliedReportingOverflow(by: 32)
      guard !values.overflow, values.partialValue % declared.bits == 0 else {
        throw invalid("Low-bit layer \(module) packs \(packed) words of \(declared.bits) bits into a non-integral value count.")
      }
      let inputs = values.partialValue / declared.bits
      guard inputs % declared.groupSize == 0, groups == inputs / declared.groupSize else {
        throw invalid("Low-bit layer \(module) stores \(groups) groups for \(inputs) inputs; one \(declared.groupSize)-value group is required.")
      }
      let rows = weight.shape.dropLast().reduce(1, *)
      layers.append(Layer(name: module, bits: declared.bits, groupSize: declared.groupSize,
        rows: rows, inputs: inputs))
    }
    guard !layers.isEmpty, layers.contains(where: { supportedBits.contains($0.bits) }) else {
      throw invalid("The checkpoint declares 1- or 2-bit weights but contains no 1- or 2-bit quantized layer.")
    }
    return Summary(layers: layers)
  }

  private static func invalid(_ message: String) -> CoreFailure {
    CoreFailure(code: "invalid_model", message: message)
  }

  private static func unsupported(_ message: String) -> CoreFailure {
    CoreFailure(code: "unsupported_format", message: message)
  }
}
