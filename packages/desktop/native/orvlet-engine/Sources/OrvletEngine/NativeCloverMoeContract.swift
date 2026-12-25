// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Modified by Orvlet: source-derived admission contract for Clover's block-diffusion MoE
// (specs/orvlet-engine-clover-moe.md). Every geometry field is validated before a layer is
// built; the upstream reference is Diffuspace/Clover-35B-A3B-Preview modeling_clover_moe.py.

import Foundation

/// Source-derived admission contract for Clover (`model_type: clover_moe`,
/// `CloverMoeModelLM`). Clover's configuration is flat (no `text_config`); all fields come
/// from the root object.
struct NativeCloverMoeContract: Sendable {
  enum LayerKind: Sendable, Equatable {
    /// Gated DeltaNet linear attention with recurrent state and the block preview.
    case linear
    /// Full attention with the per-head output gate.
    case full
  }

  /// Block LowConfidence denoising (upstream `denoising_config`).
  struct Denoising: Sendable, Equatable {
    let threshold: Double
  }

  /// The preview-only router coreset (`moe_block_coreset_*`).
  struct Coreset: Sendable, Equatable {
    let enabled: Bool
    let topP: Double
  }

  struct LinearAttention: Sendable {
    let keyHeads: Int
    let valueHeads: Int
    let keyDimensions: Int
    let valueDimensions: Int
    let convolutionKernel: Int
    var keyWidth: Int { keyHeads * keyDimensions }
    var valueWidth: Int { valueHeads * valueDimensions }
    var convolutionWidth: Int { 2 * keyWidth + valueWidth }
  }

  /// Response penalties and gradual stopping biases from the pack's
  /// `generation_config.json` (SGLang LowConfidence semantics; see
  /// `sampling_clover_moe.py` `PENALTY_DEFAULTS`).
  struct Penalties: Sendable, Equatable {
    let presencePenalty: Double
    let frequencyPenalty: Double
    let repetitionPenalty: Double
    let lengthPenalty: Double
    let lengthPenaltyStart: Int
    let lengthPenaltyWindow: Int
    let thinkEndBias: Double
    let thinkEndStart: Int
    let thinkEndWindow: Int
    let thinkEndTokenID: Int?

    static let none = Penalties(
      presencePenalty: 0, frequencyPenalty: 0, repetitionPenalty: 1, lengthPenalty: 0,
      lengthPenaltyStart: 8192, lengthPenaltyWindow: 8192, thinkEndBias: 0,
      thinkEndStart: 4096, thinkEndWindow: 4096, thinkEndTokenID: nil)
  }

  let layerCount: Int
  let hiddenDimensions: Int
  let attentionHeads: Int
  let kvHeads: Int
  let headDimensions: Int
  let rotaryDimensions: Int
  let ropeTheta: Double
  let linear: LinearAttention
  let layerKinds: [LayerKind]
  let expertCount: Int
  let routes: Int
  let expertDimensions: Int
  let sharedExpertDimensions: Int
  let sharedExperts: Int
  let normEpsilon: Double
  let vocabularySize: Int
  let contextLimit: Int
  let blockSize: Int
  let maskTokenID: Int
  let denoising: Denoising
  let coreset: Coreset
  let penalties: Penalties
  /// End-of-sequence ids the decode stops at, from `generation_config.json` when present.
  let eosTokenIDs: [Int]

  /// Row 2435: the denoising-step count and confidence threshold a checkpoint declares, read from
  /// the flat Clover config without validating the rest of the model. Nil for other families.
  static func denoisingExposure(config: [String: Any]) -> (steps: Int, threshold: Double)? {
    guard config["model_type"] as? String == "clover_moe", let block = config["block_size"] as? Int,
      block > 0, block <= 128,
      let denoising = config["denoising_config"] as? [String: Any], let threshold = denoising["threshold"] as? Double,
      threshold.isFinite, threshold >= 0, threshold <= 1
    else { return nil }
    return (block, threshold)
  }

  static func invalid(_ message: String) -> CoreFailure {
    .init(code: "invalid_model", message: "Clover MoE (clover_moe): " + message)
  }

  init(data: Data) throws {
    guard data.count <= 16 * 1024 * 1024,
      let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    else { throw Self.invalid("config.json is not a bounded JSON object.") }
    try self.init(root: root)
  }

  init(root: [String: Any]) throws {
    guard root["model_type"] as? String == "clover_moe" else {
      throw Self.invalid("this configuration does not declare model_type clover_moe.")
    }
    if let architectures = root["architectures"], !(architectures is NSNull) {
      guard let names = architectures as? [String], names.contains("CloverMoeModelLM") else {
        throw Self.invalid("unreviewed architectures declaration.")
      }
    }
    if root["text_config"] != nil {
      throw Self.invalid("a nested text_config is not reviewed; Clover configurations are flat.")
    }
    let t = Fields(root)

    layerCount = try t.positive("num_hidden_layers", max: 1024)
    hiddenDimensions = try t.positive("hidden_size", max: 65_536)
    attentionHeads = try t.positive("num_attention_heads", max: 1024)
    kvHeads = try t.positive("num_key_value_heads", max: 1024)
    headDimensions = try t.positive("head_dim", default: hiddenDimensions / attentionHeads, max: 4096)
    guard attentionHeads.isMultiple(of: kvHeads), headDimensions.isMultiple(of: 2) else {
      throw Self.invalid("attention head geometry is inconsistent.")
    }
    linear = LinearAttention(
      keyHeads: try t.positive("linear_num_key_heads", max: 1024),
      valueHeads: try t.positive("linear_num_value_heads", max: 1024),
      keyDimensions: try t.positive("linear_key_head_dim", max: 4096),
      valueDimensions: try t.positive("linear_value_head_dim", max: 4096),
      convolutionKernel: try t.positive("linear_conv_kernel_dim", max: 64))
    guard linear.valueHeads.isMultiple(of: linear.keyHeads) else {
      throw Self.invalid("linear value heads must be a multiple of linear key heads.")
    }
    expertCount = try t.positive("num_experts", max: 65_536)
    routes = try t.positive("num_experts_per_tok", max: 65_536)
    guard routes <= expertCount else { throw Self.invalid("routes exceed the expert count.") }
    expertDimensions = try t.positive("moe_intermediate_size", max: 1_048_576)
    sharedExpertDimensions = try t.positive("shared_expert_intermediate_size", max: 1_048_576)
    sharedExperts = try t.nonNegative("num_shared_experts", default: 0, max: 64)
    normEpsilon = try t.double("rms_norm_eps", default: nil)
    guard normEpsilon.isFinite, normEpsilon > 0, Float(normEpsilon) > 0 else {
      throw Self.invalid("rms_norm_eps must be positive and finite.")
    }
    vocabularySize = try t.positive("vocab_size", max: 16_777_216)
    contextLimit = try t.positive("max_position_embeddings", max: 1 << 30)
    blockSize = try t.positive("block_size", max: 4096)
    maskTokenID = try t.positive("mask_token_id", max: 16_777_216)
    guard maskTokenID < vocabularySize else { throw Self.invalid("mask_token_id is outside the vocabulary.") }

    // Denoising: only the reviewed LowConfidence algorithm decodes.
    guard let denoisingObject = root["denoising_config"] as? [String: Any] else {
      throw Self.invalid("denoising_config is required.")
    }
    let d = Fields(denoisingObject)
    let algorithm = try d.string("algorithm", default: nil)
    guard algorithm == "low_confidence" else {
      throw Self.invalid(
        "the '\(algorithm ?? "")' denoising algorithm is not implemented; this port reviews only low_confidence.")
    }
    let threshold = try d.double("threshold", default: nil)
    guard threshold.isFinite, threshold >= 0, threshold <= 1 else {
      throw Self.invalid("denoising threshold must be in [0, 1].")
    }
    denoising = Denoising(threshold: threshold)

    let coresetEnabled = try t.bool("moe_block_coreset_enabled", default: false)
    let coresetTopP = try t.double("moe_block_coreset_top_p", default: 0.9)
    guard coresetTopP.isFinite, coresetTopP > 0, coresetTopP <= 1 else {
      throw Self.invalid("moe_block_coreset_top_p must be in (0, 1].")
    }
    coreset = Coreset(enabled: coresetEnabled, topP: coresetTopP)

    guard try t.string("hidden_act", default: "silu") == "silu" else {
      throw Self.invalid("only the SiLU expert activation is implemented.")
    }
    guard try t.bool("attention_bias", default: false) == false else {
      throw Self.invalid("attention biases are not implemented.")
    }
    guard try t.bool("tie_word_embeddings", default: false) == false else {
      throw Self.invalid("tied word embeddings are not implemented.")
    }
    guard try t.string("mamba_ssm_dtype", default: "float32") == "float32" else {
      throw Self.invalid("only float32 recurrent state (mamba_ssm_dtype) is reviewed.")
    }

    // Layer schedule: explicit layer_types are authoritative.
    let kinds: [LayerKind]
    if let declared = root["layer_types"], !(declared is NSNull) {
      guard let names = declared as? [String], names.count == layerCount else {
        throw Self.invalid("layer_types must name every decoder layer.")
      }
      kinds = try names.map {
        switch $0 {
        case "linear_attention": return .linear
        case "full_attention": return .full
        default: throw Self.invalid("unsupported layer type '\($0)'.")
        }
      }
    } else {
      let interval = try t.positive("full_attention_interval", default: 4, max: 1024)
      kinds = (0..<layerCount).map { ($0 + 1).isMultiple(of: interval) ? .full : .linear }
    }
    guard kinds.contains(.linear), kinds.contains(.full) else {
      throw Self.invalid("the layer schedule must mix linear and full attention layers.")
    }
    layerKinds = kinds

    // Rotary: partial factor with the default rope type only.
    if let scaling = root["rope_scaling"], !(scaling is NSNull) {
      throw Self.invalid("rope_scaling is not reviewed for this family.")
    }
    var theta = try t.optionalDouble("rope_theta")
    var partial = try t.optionalDouble("partial_rotary_factor")
    if let parameters = root["rope_parameters"], !(parameters is NSNull) {
      guard let object = parameters as? [String: Any] else {
        throw Self.invalid("rope_parameters must be an object.")
      }
      let p = Fields(object)
      let kind = try p.string("type", default: nil) ?? p.string("rope_type", default: "default")
      guard kind == "default" else {
        throw Self.invalid("rope type '\(kind ?? "")' is not reviewed; only the default rotary is implemented.")
      }
      theta = try p.optionalDouble("rope_theta") ?? theta
      partial = try p.optionalDouble("partial_rotary_factor") ?? partial
    }
    ropeTheta = theta ?? 10_000_000
    let fraction = partial ?? 0.25
    guard ropeTheta.isFinite, ropeTheta > 0, fraction.isFinite, fraction > 0, fraction <= 1 else {
      throw Self.invalid("rotary theta and partial factor must be positive and finite.")
    }
    rotaryDimensions = Int(Double(headDimensions) * fraction)
    guard rotaryDimensions > 0, rotaryDimensions.isMultiple(of: 2), rotaryDimensions <= headDimensions else {
      throw Self.invalid("rotary dimensions are inconsistent with the head widths.")
    }
    // The response penalties and end-of-sequence ids live in generation_config.json beside
    // this configuration; the serving path reads them (see `penalties(generation:)`).
    penalties = .none
    eosTokenIDs = []
  }

  /// Reads the pack's `generation_config.json` beside the configuration, when present.
  /// Absent or unreadable fields keep the reference defaults.
  static func penalties(generationConfiguration data: Data?) -> Penalties {
    guard let data, let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      return .none
    }
    return penalties(generation: object)
  }

  /// The same defaults from an already parsed `generation_config.json`.
  static func penalties(generation object: [String: Any]?) -> Penalties {
    guard let object else { return .none }
    let t = Fields(object)
    func number(_ name: String, _ fallback: Double) -> Double {
      (try? t.optionalDouble(name)) ?? fallback
    }
    func integer(_ name: String, _ fallback: Int) -> Int {
      (try? t.nonNegative(name, default: fallback, max: 1 << 30)) ?? fallback
    }
    let thinkEnd: Int? = (try? t.nonNegative("dllm_think_end_token_id", default: 0, max: 16_777_215)).flatMap {
      object["dllm_think_end_token_id"] == nil || object["dllm_think_end_token_id"] is NSNull ? nil : $0
    }
    return Penalties(
      presencePenalty: number("presence_penalty", 0),
      frequencyPenalty: number("frequency_penalty", 0),
      repetitionPenalty: number("repetition_penalty", 1),
      lengthPenalty: number("dllm_length_penalty", 0),
      lengthPenaltyStart: integer("dllm_length_penalty_start", 8192),
      lengthPenaltyWindow: max(1, integer("dllm_length_penalty_window", 8192)),
      thinkEndBias: number("dllm_think_end_bias", 0),
      thinkEndStart: integer("dllm_think_end_start", 4096),
      thinkEndWindow: max(1, integer("dllm_think_end_window", 4096)),
      thinkEndTokenID: thinkEnd)
  }

  /// End-of-sequence ids from a `generation_config.json` (an int or an int list).
  static func eosTokenIDs(generationConfiguration data: Data?) -> [Int] {
    guard let data, let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return [] }
    return eosTokenIDs(generation: object)
  }

  /// The same ids from an already parsed `generation_config.json`.
  static func eosTokenIDs(generation object: [String: Any]?) -> [Int] {
    guard let object else { return [] }
    var ids: [Int] = []
    if let list = object["eos_token_id"] as? [Any] {
      for value in list {
        if let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() { ids.append(number.intValue) }
      }
    } else if let number = object["eos_token_id"] as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() {
      ids.append(number.intValue)
    }
    return ids
  }
}

/// Typed, strict JSON field access: absent values use the reference default, explicit
/// nulls and wrong types are refused.
private struct Fields {
  let object: [String: Any]
  init(_ object: [String: Any]) { self.object = object }

  private func present(_ name: String) throws -> Any? {
    guard let value = object[name] else { return nil }
    guard !(value is NSNull) else { throw NativeCloverMoeContract.invalid("\(name) must not be null.") }
    return value
  }

  private func number(_ value: Any, _ name: String) throws -> NSNumber {
    guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(), number.doubleValue.isFinite
    else { throw NativeCloverMoeContract.invalid("\(name) must be a number.") }
    return number
  }

  func positive(_ name: String, default fallback: Int? = nil, max: Int) throws -> Int {
    let value = try present(name).map { try number($0, name).intValue } ?? fallback
    guard let value, value > 0, value <= max else {
      throw NativeCloverMoeContract.invalid("\(name) must be a positive integer within bounds.")
    }
    return value
  }

  func nonNegative(_ name: String, default fallback: Int, max: Int) throws -> Int {
    let value = try present(name).map { try number($0, name).intValue } ?? fallback
    guard value >= 0, value <= max else {
      throw NativeCloverMoeContract.invalid("\(name) is out of bounds.")
    }
    return value
  }

  func optionalDouble(_ name: String) throws -> Double? {
    try present(name).map { try number($0, name).doubleValue }
  }

  func double(_ name: String, default fallback: Double?) throws -> Double {
    guard let value = try optionalDouble(name) ?? fallback else {
      throw NativeCloverMoeContract.invalid("\(name) is required.")
    }
    return value
  }

  func bool(_ name: String, default fallback: Bool) throws -> Bool {
    guard let value = try present(name) else { return fallback }
    guard let number = value as? NSNumber, CFGetTypeID(number) == CFBooleanGetTypeID() else {
      throw NativeCloverMoeContract.invalid("\(name) must be a boolean.")
    }
    return number.boolValue
  }

  func string(_ name: String, default fallback: String?) throws -> String? {
    guard let value = try present(name) else { return fallback }
    guard let text = value as? String else {
      throw NativeCloverMoeContract.invalid("\(name) must be a string.")
    }
    return text
  }
}
