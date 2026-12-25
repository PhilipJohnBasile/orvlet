// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Source-derived admission contract for Dream / DiffuCoder-7B iterative denoising diffusion
// language models (specs/orvlet-engine-dream-diffusion-row-2988.md).
// Upstream reference: apple/DiffuCoder-7B-cpGRPO / Dream-org/Dream-v0-Base-7B
// configuration_dream.py, modeling_dream.py, generation_utils.py (Apache-2.0).

import Foundation

/// Confidence / transfer ordering algorithms supported by Dream / DiffuCoder denoising
/// (`generation_utils.py`).
enum NativeDreamDenoisingAlgorithm: String, Codable, Sendable, Equatable, CaseIterable {
  /// Negative Shannon entropy `sum_v p_v * log(p_v + 1e-10)` (DiffuCoder-7B-cpGRPO default).
  case entropy = "entropy"
  /// Top-1 / sampled probability `p[x0]`.
  case maskgitPlus = "maskgit_plus"
  /// Margin between the top-1 and top-2 probabilities.
  case topkMargin = "topk_margin"
  /// Original Dream stochastic transfer (`p_transfer = 1 - s / t`). At temperature 0 this
  /// resolves deterministically to `.entropy` so greedy decoding is repeatable.
  case origin = "origin"

  init?(configValue: String?) {
    guard let normalized = configValue?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
      !normalized.isEmpty
    else { return nil }
    self.init(rawValue: normalized)
  }
}

/// Checkpoint generation defaults read from `generation_config.json` beside `config.json`.
struct NativeDreamGenerationDefaults: Sendable, Equatable {
  static let defaultSteps = 512
  static let maximumSteps = 4096
  static let defaultEps = 1e-3

  let steps: Int
  let algorithm: NativeDreamDenoisingAlgorithm
  let algorithmTemperature: Float
  let eps: Double
  let maskTokenID: Int?
  let eosTokenIDs: [Int]
  let threshold: Double?

  static let `default` = NativeDreamGenerationDefaults(
    steps: defaultSteps,
    algorithm: .origin,
    algorithmTemperature: 0,
    eps: defaultEps,
    maskTokenID: nil,
    eosTokenIDs: [],
    threshold: nil
  )

  /// Loads `generation_config.json` from a checkpoint directory, falling back to Dream defaults.
  static func load(directory: URL) -> Self {
    parse(HubModelFiles.json(directory.appendingPathComponent("generation_config.json")))
  }

  /// Parses an already-decoded `generation_config.json` object.
  static func parse(_ object: [String: Any]?) -> Self {
    guard let object else { return .default }
    let parsedSteps = (object["steps"] as? NSNumber).flatMap { number -> Int? in
      guard CFGetTypeID(number) != CFBooleanGetTypeID() else { return nil }
      let value = number.intValue
      return (1...maximumSteps).contains(value) ? value : nil
    } ?? defaultSteps

    let algorithm = NativeDreamDenoisingAlgorithm(configValue: object["alg"] as? String) ?? .origin

    let algorithmTemperature: Float = (object["alg_temp"] as? NSNumber).flatMap { number -> Float? in
      guard CFGetTypeID(number) != CFBooleanGetTypeID() else { return nil }
      let value = number.doubleValue
      guard value.isFinite, value >= 0 else { return nil }
      return Float(value)
    } ?? 0

    let eps: Double = (object["eps"] as? NSNumber).flatMap { number -> Double? in
      guard CFGetTypeID(number) != CFBooleanGetTypeID() else { return nil }
      let value = number.doubleValue
      guard value.isFinite, value > 0, value < 1 else { return nil }
      return value
    } ?? defaultEps

    let maskTokenID: Int? = (object["mask_token_id"] as? NSNumber).flatMap { number -> Int? in
      guard CFGetTypeID(number) != CFBooleanGetTypeID() else { return nil }
      let value = number.intValue
      return value >= 0 ? value : nil
    }

    let threshold: Double? = (object["threshold"] as? NSNumber).flatMap { number -> Double? in
      guard CFGetTypeID(number) != CFBooleanGetTypeID() else { return nil }
      let value = number.doubleValue
      return (value.isFinite && value >= 0 && value <= 1) ? value : nil
    }

    return NativeDreamGenerationDefaults(
      steps: parsedSteps,
      algorithm: algorithm,
      algorithmTemperature: algorithmTemperature,
      eps: eps,
      maskTokenID: maskTokenID,
      eosTokenIDs: parseTokenIDs(object["eos_token_id"]),
      threshold: threshold
    )
  }

  static func parseTokenIDs(_ raw: Any?) -> [Int] {
    guard let raw, !(raw is NSNull) else { return [] }
    var ids: [Int] = []
    if let list = raw as? [Any] {
      for item in list {
        if let number = item as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(), number.intValue >= 0 {
          ids.append(number.intValue)
        }
      }
    } else if let number = raw as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(), number.intValue >= 0 {
      ids.append(number.intValue)
    }
    return ids
  }
}

/// Source-derived admission contract for Dream / DiffuCoder checkpoints (`model_type: "Dream"` /
/// `"dream"`, `DreamModel`). Configurations are flat (no nested `text_config`).
struct NativeDreamDiffusionContract: Sendable, Equatable {
  let modelType: String
  let hiddenSize: Int
  let intermediateSize: Int
  let layerCount: Int
  let attentionHeads: Int
  let kvHeads: Int
  let headDim: Int
  let rmsNormEps: Double
  let ropeTheta: Double
  let vocabularySize: Int
  let contextLimit: Int
  let tieWordEmbeddings: Bool
  let maskTokenID: Int
  let bosTokenID: Int?
  let eosTokenIDs: [Int]
  let padTokenID: Int?

  /// True for Dream / DiffuCoder `model_type` strings (`"Dream"` or `"dream"`).
  static func isDreamModelType(_ modelType: String?) -> Bool {
    modelType?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "dream"
  }

  /// Detects Diffusion Gemma 4 checkpoints (e.g. `google/diffusiongemma-26B-A4B-it`) so they are
  /// refused honestly rather than routed into the autoregressive Gemma 4 decoder.
  static func isDiffusionGemmaConfig(_ config: [String: Any]) -> Bool {
    let rawModelType = (config["model_type"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
    if ["diffusiongemma", "diffusion_gemma", "diffusion_gemma4", "gemma4_diffusion", "diffusion_gemma_4"].contains(rawModelType) {
      return true
    }
    let architectures = (config["architectures"] as? [String] ?? []).map { $0.lowercased() }
    if architectures.contains(where: { $0.contains("diffusiongemma") || $0.contains("gemma4diffusion") || ($0.contains("gemma") && $0.contains("diffusion")) }) {
      return true
    }
    if rawModelType.hasPrefix("gemma") {
      let nested = config["text_config"] as? [String: Any]
      let diffusionMarkers = ["denoising_config", "diffusion_config", "mask_token_id"]
      for container in [config, nested].compactMap({ $0 }) {
        for key in diffusionMarkers {
          if let value = container[key], !(value is NSNull) {
            return true
          }
        }
      }
    }
    return false
  }

  /// Diffusion metadata exposed on `EngineStatus.LoadedModel` (`denoisingSteps` and optional
  /// `denoisingThreshold`). Returns `nil` for non-Dream checkpoints.
  static func denoisingExposure(
    config: [String: Any],
    generation: [String: Any]? = nil
  ) -> (steps: Int, threshold: Double?)? {
    guard isDreamModelType(config["model_type"] as? String) else { return nil }
    let defaults = NativeDreamGenerationDefaults.parse(generation)
    let steps: Int
    if let rawGen = generation?["steps"] as? NSNumber, CFGetTypeID(rawGen) != CFBooleanGetTypeID(),
      (1...NativeDreamGenerationDefaults.maximumSteps).contains(rawGen.intValue) {
      steps = rawGen.intValue
    } else if let rawCfg = config["denoising_steps"] as? NSNumber, CFGetTypeID(rawCfg) != CFBooleanGetTypeID(),
      (1...NativeDreamGenerationDefaults.maximumSteps).contains(rawCfg.intValue) {
      steps = rawCfg.intValue
    } else {
      steps = defaults.steps
    }
    let configThreshold: Double? = ((config["denoising_config"] as? [String: Any])?["threshold"] as? NSNumber)
      .flatMap { number -> Double? in
        guard CFGetTypeID(number) != CFBooleanGetTypeID() else { return nil }
        let value = number.doubleValue
        return (value.isFinite && value >= 0 && value <= 1) ? value : nil
      }
    return (steps: steps, threshold: configThreshold ?? defaults.threshold)
  }

  /// Convenience overload reading `generation_config.json` from `directory`.
  static func denoisingExposure(config: [String: Any], directory: URL) -> (steps: Int, threshold: Double?)? {
    let generation = HubModelFiles.json(directory.appendingPathComponent("generation_config.json"))
    return denoisingExposure(config: config, generation: generation)
  }

  static func invalid(_ message: String) -> CoreFailure {
    CoreFailure(code: "invalid_model", message: "Dream / DiffuCoder diffusion (Dream): " + message)
  }

  init(data: Data) throws {
    guard data.count <= 16 * 1024 * 1024,
      let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    else {
      throw Self.invalid("config.json is not a bounded JSON object.")
    }
    try self.init(root: root)
  }

  init(root: [String: Any]) throws {
    guard let rawType = root["model_type"] as? String, Self.isDreamModelType(rawType) else {
      throw Self.invalid("this configuration does not declare model_type Dream.")
    }
    modelType = rawType
    if let architectures = root["architectures"], !(architectures is NSNull) {
      guard let names = architectures as? [String], names.contains("DreamModel") else {
        throw Self.invalid("unreviewed architectures declaration; expected DreamModel.")
      }
    }
    if let textConfig = root["text_config"], !(textConfig is NSNull) {
      throw Self.invalid("a nested text_config is not reviewed; Dream configurations are flat.")
    }

    let f = DreamFields(root)
    hiddenSize = try f.positive("hidden_size", max: 65_536)
    intermediateSize = try f.positive("intermediate_size", max: 1_048_576)
    layerCount = try f.positive("num_hidden_layers", max: 1024)
    attentionHeads = try f.positive("num_attention_heads", max: 1024)
    kvHeads = try f.positive("num_key_value_heads", default: attentionHeads, max: 1024)
    guard hiddenSize.isMultiple(of: attentionHeads) || root["head_dim"] != nil else {
      throw Self.invalid("hidden_size must be divisible by num_attention_heads when head_dim is omitted.")
    }
    headDim = try f.positive("head_dim", default: hiddenSize / attentionHeads, max: 4096)
    guard attentionHeads.isMultiple(of: kvHeads), headDim.isMultiple(of: 2) else {
      throw Self.invalid("attention head geometry is inconsistent.")
    }

    let activation = try f.string("hidden_act", default: "silu")
    guard activation == "silu" else {
      throw Self.invalid("only the silu MLP activation is implemented; got '\(activation ?? "")'.")
    }

    rmsNormEps = try f.double("rms_norm_eps", default: 1e-6)
    guard rmsNormEps.isFinite, rmsNormEps > 0, Float(rmsNormEps) > 0 else {
      throw Self.invalid("rms_norm_eps must be positive and finite.")
    }

    if let scaling = root["rope_scaling"], !(scaling is NSNull) {
      throw Self.invalid("rope_scaling is not reviewed for Dream checkpoints.")
    }
    ropeTheta = try f.double("rope_theta", default: 1_000_000.0)
    guard ropeTheta.isFinite, ropeTheta > 0 else {
      throw Self.invalid("rope_theta must be positive and finite.")
    }

    let sliding = try f.bool("use_sliding_window", default: false)
    guard !sliding else {
      throw Self.invalid("sliding-window Dream attention is not reviewed.")
    }

    vocabularySize = try f.positive("vocab_size", max: 16_777_216)
    contextLimit = try f.positive("max_position_embeddings", default: 131_072, max: 1 << 30)
    tieWordEmbeddings = try f.bool("tie_word_embeddings", default: false)

    maskTokenID = try f.nonNegativeRequired("mask_token_id", max: vocabularySize - 1)
    bosTokenID = try f.optionalNonNegative("bos_token_id", max: vocabularySize - 1)
    padTokenID = try f.optionalNonNegative("pad_token_id", max: vocabularySize - 1)
    let vocabLimit = vocabularySize
    let parsedEOS = NativeDreamGenerationDefaults.parseTokenIDs(root["eos_token_id"])
    guard parsedEOS.allSatisfy({ $0 >= 0 && $0 < vocabLimit }) else {
      throw Self.invalid("eos_token_id is outside the vocabulary.")
    }
    eosTokenIDs = parsedEOS
  }
}

private struct DreamFields {
  let object: [String: Any]
  init(_ object: [String: Any]) { self.object = object }

  private func nonNull(_ name: String) -> Any? {
    guard let value = object[name], !(value is NSNull) else { return nil }
    return value
  }

  private func number(_ value: Any, _ name: String) throws -> NSNumber {
    guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
      number.doubleValue.isFinite
    else {
      throw NativeDreamDiffusionContract.invalid("\(name) must be a finite number.")
    }
    return number
  }

  func positive(_ name: String, default fallback: Int? = nil, max: Int) throws -> Int {
    let value: Int?
    if let raw = nonNull(name) {
      value = try number(raw, name).intValue
    } else if object[name] is NSNull, fallback == nil {
      throw NativeDreamDiffusionContract.invalid("\(name) must not be null.")
    } else {
      value = fallback
    }
    guard let value, value > 0, value <= max else {
      throw NativeDreamDiffusionContract.invalid("\(name) must be a positive integer within bounds.")
    }
    return value
  }

  func nonNegativeRequired(_ name: String, max: Int) throws -> Int {
    guard let raw = nonNull(name) else {
      throw NativeDreamDiffusionContract.invalid("\(name) is required.")
    }
    let value = try number(raw, name).intValue
    guard value >= 0, value <= max else {
      throw NativeDreamDiffusionContract.invalid("\(name) is out of vocabulary bounds.")
    }
    return value
  }

  func optionalNonNegative(_ name: String, max: Int) throws -> Int? {
    guard let raw = nonNull(name) else { return nil }
    let value = try number(raw, name).intValue
    guard value >= 0, value <= max else {
      throw NativeDreamDiffusionContract.invalid("\(name) is out of vocabulary bounds.")
    }
    return value
  }

  func double(_ name: String, default fallback: Double) throws -> Double {
    guard let raw = nonNull(name) else { return fallback }
    return try number(raw, name).doubleValue
  }

  func bool(_ name: String, default fallback: Bool) throws -> Bool {
    guard let raw = nonNull(name) else { return fallback }
    guard let number = raw as? NSNumber, CFGetTypeID(number) == CFBooleanGetTypeID() else {
      throw NativeDreamDiffusionContract.invalid("\(name) must be a boolean.")
    }
    return number.boolValue
  }

  func string(_ name: String, default fallback: String?) throws -> String? {
    guard let raw = nonNull(name) else { return fallback }
    guard let text = raw as? String else {
      throw NativeDreamDiffusionContract.invalid("\(name) must be a string.")
    }
    return text
  }
}
