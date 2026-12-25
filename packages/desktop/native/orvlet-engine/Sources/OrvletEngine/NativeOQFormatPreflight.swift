// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Load-time admission of an oMLX oQ mixed-precision checkpoint (row 2295,
/// specs/orvlet-engine-oq-formats.md).
///
/// An oQ pack is not a new bit-packing. Its `config.json` carries MLX's ordinary
/// `quantization` (mirrored in `quantization_config`) with a base `bits`/`group_size`/`mode` and
/// per-module overrides: `oQ2e`/`oQ3e`/`oQ3.5e`/`oQ4e` set a low-bit affine base and boost sensitive
/// modules, while a `mix6` build uses a 6-bit base. Some packs also pass native `mxfp8` tensors
/// through unchanged; those have `weight` and `scales` but no affine `biases`.
///
/// The pinned MLX loader already reads `quantization` and applies the per-module geometry. The
/// failure this preflight prevents is a pack whose metadata and index disagree — a stale
/// `quantization_config`, a module declared one width but indexed another, an mxfp8 module with
/// affine biases, or a quantized tensor with no declared format. Those would otherwise load
/// unquantized or fail on the first forward, long after the user waited for the weights. Everything
/// here is read from `config.json` and the safetensors index; no weight byte is mapped.
enum NativeOQFormatPreflight {
  struct Format: Equatable, Hashable, Sendable {
    let bits: Int
    let groupSize: Int
    let mode: String

    var description: String { "\(bits)-bit group \(groupSize) \(mode)" }
  }

  struct Summary: Equatable, Sendable {
    let base: Format
    let overrides: [String: Format]
    let quantizedModules: Int
    let mxfp8Modules: Int
    let mtpTensorCount: Int
    /// More than one effective format, i.e. a mixed oQ layout.
    let mixed: Bool
  }

  /// Widths MLX packs for affine oQ. 3 and 5 use the packed non-power-of-two kernels; 6 is the
  /// `mix6` base. 1-bit/ternary checkpoints have their own admission (row 1971).
  static let affineBits = [2, 3, 4, 5, 6, 8]
  static let affineGroupSizes = [8, 16, 32, 64, 128, 256]
  static let mxfp8Bits = 8
  static let mxfp8GroupSize = 32
  private static let scalarKeys = ["bits", "group_size", "mode", "quant_method", "wisp_quant_policy"]

  /// `section` without the per-tensor entries that equal its own base `bits`, `group_size` and `mode`.
  static func withoutBaseRepeats(_ section: [String: Any]) -> [String: Any] {
    let base = scalarKeys.compactMap { key in section[key].map { (key, $0) } }
    var kept = section
    for (key, value) in section where !scalarKeys.contains(key) {
      guard let entry = value as? [String: Any], !entry.isEmpty else { continue }
      let repeatsBase = entry.allSatisfy { name, setting in
        guard let reference = base.first(where: { $0.0 == name })?.1 else { return false }
        return (reference as AnyObject).isEqual(setting)
      }
      if repeatsBase { kept.removeValue(forKey: key) }
    }
    return kept
  }

  /// Validates the checkpoint's oQ metadata against its index and returns what it declares. A
  /// checkpoint with no quantization section returns nil; a malformed oQ layout is refused before
  /// any weight is mapped.
  static func validate(configuration: [String: Any], directory: URL) throws -> Summary? {
    // A JANGH2 pack is not an oQ checkpoint: its `quantization` section carries codebook banks
    // (mode `jangt`) that NativeJANGHFormatContract admits, while `quantization_config` mirrors the
    // same banks as MLX widths (mode `jangtq2`), so the two sections describe one layout in two
    // vocabularies and must not be compared as oQ copies.
    if declaresJANGH(configuration) { return nil }
    guard let sectionName = quantizationSectionName(configuration) else { return nil }
    let primary = try section(configuration, key: "quantization")
    let copy = try section(configuration, key: "quantization_config")
    // Entries that only repeat the base setting (an expert bank at the default bits and group size) carry no layout information, so a
    // copy that leaves them out describes the same layout (GreenBitAI's paged GLM writes them in `quantization` only).
    if let primary, let copy, NSDictionary(dictionary: withoutBaseRepeats(primary)) != NSDictionary(dictionary: withoutBaseRepeats(copy)) {
      throw invalid("quantization and quantization_config disagree; the checkpoint's oQ layout is ambiguous.")
    }
    guard let declared = primary else {
      if let copy {
        if declaresForeignQuantizationConfig(copy) {
          return nil
        }
        throw invalid("\(sectionName) exists but the MLX quantization section is missing; an oQ checkpoint must carry `quantization` (oMLX writes both).")
      }
      return nil
    }
    let base = try format(declared, fallback: nil, context: sectionName)
    var overrides: [String: Format] = [:]
    for (key, value) in declared where !scalarKeys.contains(key) {
      if value is Bool {
        if value as? Bool == false { overrides[key] = Format(bits: 0, groupSize: 0, mode: "skip") }
        continue
      }
      guard let entry = value as? [String: Any] else {
        throw invalid("\(sectionName) names \(key) with a value that is not an object.")
      }
      overrides[key] = try format(entry, fallback: base, context: "\(sectionName).\(key)")
    }
    // Dropped skips are represented as a zero format only internally; a declared skip must have no
    // packed tensors.
    let skips = Set(overrides.filter { $0.value.mode == "skip" }.keys)
    overrides = overrides.filter { $0.value.mode != "skip" }

    guard let index = try weightMap(directory: directory) else {
      return Summary(base: base, overrides: overrides, quantizedModules: 0, mxfp8Modules: 0,
        mtpTensorCount: 0, mixed: !overrides.isEmpty)
    }
    var quantized: Set<String> = []
    var mxfp8: Set<String> = []
    for (tensor, shard) in index {
      guard let suffix = tensorSuffix(tensor) else { continue }
      let module = String(tensor.dropLast(suffix.count))
      let effective = overrides[module] ?? base
      switch suffix {
      case ".scales":
        guard !skips.contains(module) else {
          throw invalid("\(module) is declared unquantized but \(shard) holds its scales.")
        }
        quantized.insert(module)
        if effective.mode == "mxfp8" { mxfp8.insert(module) }
        let expected = expectedSuffixes(effective)
        for companion in expected where !index.keys.contains(module + companion) {
          throw invalid("\(module) declares \(effective) but \(shard) has no \(module + companion).")
        }
        if effective.mode == "mxfp8", index.keys.contains(module + ".biases") {
          throw invalid("\(module) declares mxfp8 but also stores affine biases; oQ mxfp8 tensors have no biases.")
        }
      case ".biases":
        guard index.keys.contains(module + ".scales") else {
          throw invalid("\(module) stores affine biases without scales in \(shard).")
        }
      case ".weight":
        // A weight is quantized exactly when its scales exist; otherwise it is a floating-point
        // tensor (norms, routers, codebooks) and needs no declaration.
        continue
      default:
        continue
      }
    }
    let mtp = index.keys.filter { isMTP($0) }.count
    let formats = Set([base] + overrides.values)
    return Summary(base: base, overrides: overrides, quantizedModules: quantized.count,
      mxfp8Modules: mxfp8.count, mtpTensorCount: mtp, mixed: formats.count > 1)
  }

  /// The declared format for a module, exposed for tests; nil when the checkpoint has no oQ section.
  static func effectiveFormat(configuration: [String: Any], module: String) -> Format? {
    guard quantizationSectionName(configuration) != nil,
      let declared = try? self.section(configuration, key: "quantization")
    else { return nil }
    let base = try? format(declared, fallback: nil, context: "quantization")
    guard let base else { return nil }
    if let entry = declared[module] as? [String: Any] {
      return try? format(entry, fallback: base, context: module)
    }
    return base
  }

  /// Whether the checkpoint declares the JANGH2 codebook header (`jangtq`, odd-cubic family),
  /// which gives its own admission ownership of the packed expert banks.
  private static func declaresJANGH(_ configuration: [String: Any]) -> Bool {
    var roots = [configuration]
    if let text = configuration["text_config"] as? [String: Any] { roots.append(text) }
    return roots.contains { root in
      guard let header = root["jangtq"] as? [String: Any] else { return false }
      return header["codebook_family"] as? String == "odd-cubic"
    }
  }

  /// Whether a `quantization_config`-only section declares a foreign Hugging Face quantization
  /// format (such as NVIDIA ModelOpt NVFP4/mixed-precision or compressed-tensors) rather than a
  /// malformed MLX oQ pack missing its `quantization` key. Dedicated native packed loaders
  /// (`NativeInklingPackedLoader`, `NativeNemotronSuperVLModel`) and `NativeModelReadiness`
  /// own admission for those checkpoints.
  private static func declaresForeignQuantizationConfig(_ copy: [String: Any]) -> Bool {
    if let method = (copy["quant_method"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
      ["modelopt", "modelopt_mixed", "compressed-tensors"].contains(method)
    {
      return true
    }
    if copy["quant_algo"] != nil || copy["config_groups"] != nil {
      return true
    }
    return false
  }

  private static func quantizationSectionName(_ configuration: [String: Any]) -> String? {
    for (owner, prefix) in [(configuration, ""), (configuration["text_config"] as? [String: Any] ?? [:], "text_config.")] {
      for key in ["quantization", "quantization_config"] {
        if let value = owner[key] as? [String: Any], !value.isEmpty { return prefix + key }
      }
    }
    return nil
  }

  private static func section(_ configuration: [String: Any], key: String) throws -> [String: Any]? {
    var found: [[String: Any]] = []
    if let value = configuration[key] {
      guard let object = value as? [String: Any] else { throw invalid("\(key) must be an object.") }
      found.append(object)
    }
    if let text = configuration["text_config"] as? [String: Any], let value = text[key] {
      guard let object = value as? [String: Any] else { throw invalid("text_config.\(key) must be an object.") }
      found.append(object)
    }
    if found.count == 2, NSDictionary(dictionary: found[0]) != NSDictionary(dictionary: found[1]) {
      throw invalid("\(key) and text_config.\(key) disagree.")
    }
    return found.first
  }

  private static func format(_ entry: [String: Any], fallback: Format?, context: String) throws -> Format {
    let bits = integer(entry["bits"]) ?? fallback?.bits
    let group = integer(entry["group_size"]) ?? fallback?.groupSize
    let mode = (entry["mode"] as? String)?.lowercased() ?? fallback?.mode ?? "affine"
    guard let bits, let group, bits > 0, group > 0 else {
      throw invalid("\(context) does not declare integer bits and group_size.")
    }
    if let method = entry["quant_method"] as? String, !["", "mlx", "affine", "mxfp8", "q2_0"].contains(method.lowercased()) {
      throw invalid("\(context) declares quant_method \(method); this is not an MLX oQ layout.")
    }
    switch mode {
    case "affine":
      guard affineBits.contains(bits), affineGroupSizes.contains(group) else {
        throw invalid("\(context) is \(bits)-bit group \(group) affine; oQ affine uses \(affineBits) bits and group \(affineGroupSizes).")
      }
    case "mxfp8":
      guard bits == mxfp8Bits, group == mxfp8GroupSize else {
        throw invalid("\(context) is \(bits)-bit group \(group) mxfp8; oQ mxfp8 is 8-bit group 32.")
      }
    case "q2_0":
      // Hy4-Flash GSQ 2-bit symmetrical expert format (`hy_v4_flash.py` `PackedExperts`):
      // 2-bit group-64 packed U32 weights + F16 scales (`biases = -scales` at runtime).
      guard bits == 2, group == 64 else {
        throw invalid("\(context) is \(bits)-bit group \(group) q2_0; q2_0 requires 2-bit group 64.")
      }
    case "mxfp4", "nvfp4":
      // Native MX/NV tensors pass through the engine's own palettizers and checkpoints. Their
      // companion tensors are checked by those paths, not by the oQ affine contract.
      break
    default:
      throw invalid("\(context) declares quantization mode \(mode); oQ uses affine, mxfp8, or q2_0.")
    }
    return Format(bits: bits, groupSize: group, mode: mode)
  }

  private static func expectedSuffixes(_ format: Format) -> [String] {
    switch format.mode {
    case "affine": return [".weight", ".biases"]
    case "mxfp8", "q2_0": return [".weight"]
    default: return [".weight"]
    }
  }

  private static func tensorSuffix(_ name: String) -> String? {
    for suffix in [".scales", ".biases", ".weight"] where name.hasSuffix(suffix) { return suffix }
    return nil
  }

  private static func isMTP(_ name: String) -> Bool {
    name.hasPrefix("mtp.") || name.hasPrefix("language_model.mtp.") || name.contains(".mtp.")
  }

  private static func weightMap(directory: URL) throws -> [String: String]? {
    let url = directory.appendingPathComponent("model.safetensors.index.json")
    guard let data = try? Data(contentsOf: url) else { return nil }
    guard data.count <= 64 * 1024 * 1024,
      let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      let weightMap = root["weight_map"] as? [String: String], !weightMap.isEmpty
    else { throw invalid("model.safetensors.index.json has no weight map.") }
    return weightMap
  }

  private static func integer(_ value: Any?) -> Int? {
    if let number = value as? NSNumber, !CFNumberIsFloatType(number) { return number.intValue }
    return nil
  }

  private static func invalid(_ message: String) -> CoreFailure {
    CoreFailure(code: "invalid_model", message: message)
  }
}
