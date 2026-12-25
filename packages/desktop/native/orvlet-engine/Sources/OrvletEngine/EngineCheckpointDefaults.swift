// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Sampling defaults a checkpoint publishes for itself (specs/orvlet-engine-flint-chat-protocol-row-2038.md,
/// "Sampling defaults"; specs/engine-model-tuning.md, "Model-card defaults"). Any MLX checkpoint's
/// `generation_config.json` is read, and a GGUF file's `general.sampling.*` metadata (GGUFSamplingDefaults); a
/// preset (per-model override) or a request value always wins over them, and the file is never written or sent
/// anywhere. The reasoning rules and output budget stay Flint-only.
struct EngineCheckpointDefaults: Equatable, Sendable {
  var temperature: Double?
  var topP: Double?
  var topK: Int?
  var repetitionPenalty: Double?
  /// A GGUF file's `general.sampling.min_p` (GGUFSamplingDefaults); `generation_config.json` has no such field.
  var minP: Double?
  /// A checkpoint's `presence_penalty` (`generation_config.json`) or `general.sampling.penalty_present` (GGUF).
  var presencePenalty: Double? = nil
  /// The model card's output budget for hard problems, including reasoning.
  var maxTokens: Int?
  /// True for a checkpoint that writes a reasoning span before every answer and cannot be told not to.
  var alwaysReasons = false
  /// The card's non-thinking values, applied when a request turns thinking off. Nil for a checkpoint whose card
  /// publishes none (specs/engine-model-tuning.md, "Instruct-mode card defaults").
  var instruct: Instruct?

  struct Instruct: Equatable, Sendable {
    var temperature: Double
    var topP: Double
    var topK: Int
    var minP: Double
    var presencePenalty: Double

    /// Qwen3.8-27B's card, non-thinking general tasks. These are card prose, not part of `generation_config.json`
    /// (which holds the thinking values), so they are recognised by the 27B's exact shape: `qwen3_5` with a 5120
    /// hidden size and 64 layers.
    static let qwen3827B = Instruct(temperature: 0.7, topP: 0.8, topK: 20, minP: 0, presencePenalty: 1.5)

    static func forConfig(_ root: [String: Any]?) -> Instruct? {
      guard let root, let modelType = root["model_type"] as? String else { return nil }
      if modelType == "qwen3_5_moe" || modelType == "qwen3_next" {
        return qwen3827B
      }
      guard modelType == "qwen3_5" else { return nil }
      let text = root["text_config"] as? [String: Any] ?? root
      return text["hidden_size"] as? Int == 5120 && text["num_hidden_layers"] as? Int == 64 ? qwen3827B : nil
    }
  }

  /// Families whose card recommends these settings and asks servers to apply them when a request omits them.
  static let families: Set<String> = ["flint"]
  /// Families whose chat template always opens a reasoning span and has no off state (GLM 5.x).
  static let alwaysReasoningFamilies: Set<String> = ["glm5_next"]
  static let sources = ["request", "override", "model card", "default"]
  static let flintOutputBudget = 32_768
  private static let maximumFileBytes = 1 << 20

  /// The defaults of the checkpoint folder, or nil for a family without a recommendation or unreadable files.
  static func load(directory: URL) async -> EngineCheckpointDefaults? {
    await Task.detached(priority: .utility) { () -> EngineCheckpointDefaults? in
      func json(_ name: String) -> [String: Any]? {
        guard let handle = try? FileHandle(forReadingFrom: directory.appendingPathComponent(name)),
          let data = try? handle.read(upToCount: maximumFileBytes + 1), data.count <= maximumFileBytes else { return nil }
        try? handle.close()
        return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
      }
      let config = json("config.json")
      let family = config?["model_type"] as? String ?? ""
      // Mistral's [THINK] checkpoints (Magistral, Ministral 3 Reasoning) cannot be told not to think (row 2911).
      let mistralThink = NativeModelLoadConfiguration.mistralThinkProtocol(directory: directory, family: family) != nil
      // Phi-4-reasoning (row 2913): the original repository's generation_config.json carries the card's sampling
      // (temperature 0.8, top_k 50, top_p 0.95) but converted checkpoints often drop it; the card requires it, and the
      // model reasons on every turn, so thinking defaults on.
      let phiReasoning = NativeModelLoadConfiguration.isPhiReasoning(directory: directory, family: family)
      let phiCard: [String: Any] = ["do_sample": true, "temperature": 0.8, "top_k": 50, "top_p": 0.95]
      guard let generation = json("generation_config.json") ?? (phiReasoning ? phiCard : mistralThink ? [:] : nil),
        generation["do_sample"] as? Bool != false else { return nil }
      let flint = families.contains(family)
      func number(_ key: String, in range: ClosedRange<Double>) -> Double? {
        (generation[key] as? NSNumber).map(\.doubleValue).flatMap { range.contains($0) ? $0 : nil }
      }
      let loaded = EngineCheckpointDefaults(temperature: number("temperature", in: 0...2), topP: number("top_p", in: 0...1),
        topK: number("top_k", in: 1...1_000_000).map { Int($0) }, repetitionPenalty: number("repetition_penalty", in: 0.5...2),
        presencePenalty: number("presence_penalty", in: -2...2),
        maxTokens: flint ? flintOutputBudget : nil,
        alwaysReasons: flint || phiReasoning || mistralThink || alwaysReasoningFamilies.contains(family),
        instruct: Instruct.forConfig(config))
      return flint || phiReasoning || mistralThink || alwaysReasoningFamilies.contains(family) || loaded.hasSamplingValue
        ? loaded : nil
    }.value
  }

  /// Model types whose chat template opens the reasoning span in the generation prompt, so an unfinished span at a
  /// length stop is reasoning and nothing else (row 2461).
  static let promptOwnedReasoningFamilies: Set<String> = ["flint", "lfm2", "lfm2_moe"]

  static func promptOwnsReasoning(directory: URL) async -> Bool {
    await Task.detached(priority: .utility) { () -> Bool in
      guard let handle = try? FileHandle(forReadingFrom: directory.appendingPathComponent("config.json")),
        let data = try? handle.read(upToCount: maximumFileBytes + 1), data.count <= maximumFileBytes else { return false }
      try? handle.close()
      let family = ((try? JSONSerialization.jsonObject(with: data)) as? [String: Any])?["model_type"] as? String ?? ""
      // Phi-4-reasoning writes its own <think> opener, but a turn cut at the length limit has the same need (row 2913):
      // the unfinished reasoning stays reasoning and is not repeated as the answer.
      return promptOwnedReasoningFamilies.contains(family)
        || NativeModelLoadConfiguration.isPhiReasoning(directory: directory, family: family)
    }.value
  }

  var hasSamplingValue: Bool {
    temperature != nil || topP != nil || topK != nil || repetitionPenalty != nil || minP != nil || presencePenalty != nil
  }

  /// Where each effective sampling value comes from: the request, the model's preset (a per-model override),
  /// this checkpoint's card, or the engine default. `afterPreset` is the request with presets applied.
  struct SourcedValue: Codable, Equatable, Sendable {
    let name: String
    let value: Double?
    let source: String
  }

  func explain(request: LocalInferenceRequest, afterPreset: LocalInferenceRequest) -> [SourcedValue] {
    func pick(_ name: String, _ asked: Double?, _ preset: Double?, _ card: Double?) -> SourcedValue {
      if let asked { return SourcedValue(name: name, value: asked, source: "request") }
      if let preset { return SourcedValue(name: name, value: preset, source: "override") }
      if let card { return SourcedValue(name: name, value: card, source: "model card") }
      return SourcedValue(name: name, value: nil, source: "default")
    }
    return [
      pick("temperature", request.temperature, afterPreset.temperature, temperature),
      pick("top_p", request.sampling.topP, afterPreset.sampling.topP, topP),
      pick("top_k", request.sampling.topK.map(Double.init), afterPreset.sampling.topK.map(Double.init), topK.map(Double.init)),
      pick("repetition_penalty", request.sampling.repetitionPenalty, afterPreset.sampling.repetitionPenalty, repetitionPenalty),
    ] + (minP == nil ? [] : [pick("min_p", request.sampling.minP, afterPreset.sampling.minP, minP)])
      + (presencePenalty == nil ? [] : [pick("presence_penalty", request.sampling.presencePenalty, afterPreset.sampling.presencePenalty, presencePenalty)]) + [
      pick("max_tokens", request.maxTokens.map(Double.init), afterPreset.maxTokens.map(Double.init), maxTokens.map(Double.init)),
      // Reasoning mode: 1 when the checkpoint always writes a reasoning span (its card); otherwise the request decides.
      alwaysReasons ? SourcedValue(name: "reasoning", value: 1, source: "model card") : SourcedValue(name: "reasoning", value: nil, source: "default"),
    ] + (instruct.map { card in [
      SourcedValue(name: "reasoning off: temperature", value: card.temperature, source: "model card"),
      SourcedValue(name: "reasoning off: top_p", value: card.topP, source: "model card"),
      SourcedValue(name: "reasoning off: top_k", value: Double(card.topK), source: "model card"),
      SourcedValue(name: "reasoning off: min_p", value: card.minP, source: "model card"),
      SourcedValue(name: "reasoning off: presence_penalty", value: card.presencePenalty, source: "model card"),
    ] } ?? [])
  }

  /// `request` with these defaults for the fields it leaves out.
  func applying(to request: LocalInferenceRequest) -> LocalInferenceRequest {
    var next = request
    // Thinking off selects the card's non-thinking values; a request or preset value always wins.
    let card = request.thinking == false ? instruct : nil
    next.temperature = request.temperature ?? card?.temperature ?? temperature
    next.sampling.topP = request.sampling.topP ?? card?.topP ?? topP
    next.sampling.topK = request.sampling.topK ?? card?.topK ?? topK
    if let card {
      next.sampling.minP = request.sampling.minP ?? card.minP
      next.sampling.presencePenalty = request.sampling.presencePenalty ?? card.presencePenalty
    }
    next.sampling.repetitionPenalty = request.sampling.repetitionPenalty ?? repetitionPenalty
    if next.sampling.minP == nil { next.sampling.minP = minP }
    if next.sampling.presencePenalty == nil { next.sampling.presencePenalty = presencePenalty }
    next.maxTokens = request.maxTokens ?? maxTokens
    // An explicit thinking: false still reaches the template check, which refuses it for an always-reasoning model.
    if alwaysReasons { next.thinking = request.thinking ?? true }
    return next
  }
}
