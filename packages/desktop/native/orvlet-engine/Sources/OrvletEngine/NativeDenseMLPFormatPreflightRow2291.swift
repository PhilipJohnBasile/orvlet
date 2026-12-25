// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Load-time admission of a checkpoint's dense MLP quantization (row 2291,
/// specs/orvlet-engine-dense-mlp-format-row-2291.md).
///
/// A dense block's `gate_proj` and `up_proj` are two halves of one SwiGLU: the engine's fused decode
/// kernel, its fused draft packages (DFlash 2 / DSpark join gate and up into one projection) and its
/// conversion recipes all assume one format for both. An MLX checkpoint can declare a per-module
/// format override, so a pack can quantize the gate at 4 bits and the up projection at 8 bits (the
/// OptiQ-style mix this row follows). LLVM's MLX loader then builds two `QuantizedLinear`s with
/// different geometry: the plain path may run, but every fused path reads one half at the other
/// half's width or refuses on the first request, long after the user waited for a load.
///
/// This preflight reads only `config.json` and refuses such a checkpoint before a weight byte is
/// read, naming the layer and both formats. A checkpoint with no per-module overrides has one
/// format for everything and is never refused.
enum NativeDenseMLPFormatPreflight {
  /// One effective affine (or other mode) format for a projection.
  struct Format: Equatable, CustomStringConvertible {
    let bits: Int
    let groupSize: Int
    let mode: String

    var description: String { "\(bits)-bit group \(groupSize) \(mode)" }
  }

  private static let reserved = ["bits", "group_size", "mode", "quant_method"]

  /// Refuses a checkpoint whose dense MLP gate and up projections resolve to different formats,
  /// and enforces FM #101 on Apple10+ hardware (refusing mixed Q4 routed + non-Q4 `shared_expert`
  /// promotions that drop all MoE layers off `moe8e`/`moe4` for -20% decode tok/s).
  /// Non-draft unfused `qwen3_5` / `qwen3_5_text` dense MLP layers with matching affine mode and
  /// group_size (e.g., LayerFit per-projection 3/4/5/6-bit mixes) are admitted because `Qwen35`
  /// executes separate `gate_proj` and `up_proj` `QuantizedLinear` calls.
  static func validate(
    configuration: [String: Any],
    profile: AppleSiliconHardwareProfile = AppleSiliconHardwareProfile.detectCurrent(),
    environment: [String: String] = ProcessInfo.processInfo.environment,
    isDraftPackage: Bool = false
  ) throws {
    guard let section = quantizationSection(configuration) else { return }
    let fallback = defaultFormat(section)
    let topModelType = (configuration["model_type"] as? String)?.lowercased()
    let textModelType = ((configuration["text_config"] as? [String: Any])?["model_type"] as? String)?.lowercased()
    let allowsUnfusedQwen35LayerFit = !isDraftPackage && !isMoEConfiguration(configuration)
      && (topModelType == "qwen3_5" || topModelType == "qwen3_5_text" || textModelType == "qwen3_5_text")
    var pairs: [String: (gate: String?, up: String?, shared: Bool)] = [:]
    var routedFormats: [Format] = []
    var sharedExpertFormats: [Format] = []
    for (key, value) in section where !reserved.contains(key) {
      if let entry = value as? [String: Any], isSharedExpertProjection(key) {
        if let resolved = effectiveFormat(section, key: key, fallback: fallback) {
          sharedExpertFormats.append(resolved)
        } else if entry["bits"] == nil, fallback != nil {
          // Explicit unquantized (e.g. BF16/FP16) override on a quantized checkpoint.
          sharedExpertFormats.append(Format(bits: 16, groupSize: 0, mode: "fp16"))
        }
      } else if value is Bool, (value as? Bool) == false, isSharedExpertProjection(key) {
        sharedExpertFormats.append(Format(bits: 16, groupSize: 0, mode: "fp16"))
      }
      if value is [String: Any], isRoutedExpertProjection(key),
        let resolved = effectiveFormat(section, key: key, fallback: fallback) {
        routedFormats.append(resolved)
      }
      guard value is [String: Any], let projection = projectionSuffix(key) else { continue }
      let parent = String(key.dropLast(projection.name.count))
      let fullPath = key
      var item = pairs[parent] ?? (nil, nil, false)
      if projection.name == "gate_proj" {
        item.gate = fullPath
      } else {
        item.up = fullPath
      }
      item.shared = item.shared || projection.shared
      pairs[parent] = item
    }
    for parent in pairs.keys.sorted() {
      let entry = pairs[parent]!
      let gate = entry.gate.flatMap { effectiveFormat(section, key: $0, fallback: fallback) } ?? fallback
      let up = entry.up.flatMap { effectiveFormat(section, key: $0, fallback: fallback) } ?? fallback
      if let gate, let up, gate != up {
        if allowsUnfusedQwen35LayerFit, !entry.shared,
          gate.mode == "affine", up.mode == "affine",
          gate.groupSize == up.groupSize,
          NativeOQFormatPreflight.affineBits.contains(gate.bits),
          NativeOQFormatPreflight.affineBits.contains(up.bits)
        {
          continue
        }
        let gatePath = entry.gate ?? parent + "gate_proj"
        let upPath = entry.up ?? parent + "up_proj"
        throw invalid(
          "\(gatePath) is \(gate) but \(upPath) is \(up). Orvlet Engine requires one quantization format for a dense MLP's gate and up projections, so this checkpoint is refused at load; re-quantize both alike or use the 16-bit source.")
      }
    }
    if isMoEConfiguration(configuration) || !routedFormats.isEmpty {
      let routedBits = routedFormats.first?.bits ?? fallback?.bits
      if let routedBits {
        for shared in sharedExpertFormats {
          try profile.validateMoE8ELoadCompatibility(
            routedBits: routedBits,
            sharedExpertBits: shared.bits,
            environment: environment
          )
        }
      }
    }
  }

  /// The checkpoint's MLX quantization section, at the root or under `text_config` (VLMs).
  private static func quantizationSection(_ configuration: [String: Any]) -> [String: Any]? {
    for owner in [configuration, configuration["text_config"] as? [String: Any] ?? [:]] {
      for key in ["quantization", "quantization_config"] {
        if let section = owner[key] as? [String: Any], !section.isEmpty { return section }
      }
    }
    return nil
  }

  private static func defaultFormat(_ section: [String: Any]) -> Format? {
    guard let bits = integer(section["bits"]), let group = integer(section["group_size"]),
      bits > 0, group > 0
    else { return nil }
    return Format(bits: bits, groupSize: group, mode: mode(section["mode"]))
  }

  private static func effectiveFormat(
    _ section: [String: Any], key: String, fallback: Format?
  ) -> Format? {
    guard let entry = section[key] as? [String: Any] else { return fallback }
    guard let bits = integer(entry["bits"]) ?? fallback?.bits,
      let group = integer(entry["group_size"]) ?? fallback?.groupSize, bits > 0, group > 0
    else { return nil }
    let entryMode = (entry["mode"] as? String)?.lowercased()
    return Format(bits: bits, groupSize: group, mode: entryMode ?? fallback?.mode ?? "affine")
  }

  private static func mode(_ value: Any?) -> String {
    (value as? String)?.lowercased() ?? "affine"
  }

  private static func integer(_ value: Any?) -> Int? {
    if let number = value as? NSNumber { return number.intValue }
    if let text = value as? String { return Int(text) }
    return nil
  }

  /// `gate_proj`/`up_proj`, optionally the shared expert's, when the key names a dense MLP
  /// projection. A routed `switch_mlp` bank is a different contract (JANGH or MLX expert stacks) and
  /// is not part of this check.
  private static func projectionSuffix(_ key: String) -> (name: String, shared: Bool)? {
    for name in ["gate_proj", "up_proj"] {
      for suffix in [".mlp." + name, ".mlp.shared_expert." + name] {
        if key.hasSuffix(suffix) { return (name, suffix.contains("shared_expert")) }
      }
      if key == name || key == "mlp." + name { return (name, false) }
    }
    return nil
  }

  private static func isSharedExpertProjection(_ key: String) -> Bool {
    let lower = key.lowercased()
    guard lower.contains("shared_expert") else { return false }
    return lower.hasSuffix(".gate_proj") || lower.hasSuffix(".up_proj") || lower.hasSuffix(".down_proj")
      || lower.hasSuffix("shared_expert") || lower.hasSuffix("shared_experts")
  }

  private static func isRoutedExpertProjection(_ key: String) -> Bool {
    let lower = key.lowercased()
    return lower.contains("switch_mlp") || lower.contains(".experts.")
  }

  private static func isMoEConfiguration(_ configuration: [String: Any]) -> Bool {
    for owner in [configuration, configuration["text_config"] as? [String: Any] ?? [:]] {
      for key in ["num_experts", "n_routed_experts", "num_local_experts"] {
        if let count = integer(owner[key]), count > 1 { return true }
      }
    }
    return false
  }

  private static func invalid(_ message: String) -> CoreFailure {
    CoreFailure(code: "invalid_model", message: message)
  }
}
