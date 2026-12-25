// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Nanbeige 4.3-33B as a DFlash 2 target (row 2156,
/// specs/orvlet-engine-nanbeige-dflash-row-2156.md).
///
/// Nanbeige is a dense Llama: no routed experts, grouped-query attention, an ordinary RoPE and a
/// SentencePiece-style vocabulary. The DFlash 2 verifier previously accepted only Qwen2, Qwen3,
/// Qwen3-MoE and the Qwen3.5/3.6 hybrids, so a correct Nanbeige pack was refused at load even
/// though the pinned runtime already runs it as a dense Llama.
///
/// This type validates the Nanbeige text config, derives the `NativeDFlashTargetShape` the draft
/// must match and checks a draft package against it before any weight is read. The MLX verifier
/// accepts a `LlamaModel` target in `NativeDFlashMLXTarget`; the real-weight pairing is the owner's
/// checkpoint step.
enum NativeNanbeigeDFlashAdmission {
  /// The target family a DFlash 2 verifier can capture from.
  enum TargetFamily: String, Sendable, CaseIterable {
    case qwen
    case qwenHybrid
    case denseLlama
  }

  /// How a checkpoint names itself. `nanbeige` and an explicit `NanbeigeForCausalLM` both map to
  /// dense Llama; a Llama config that declares experts is not dense and is refused by the parser.
  static func targetFamily(modelType: String, architectures: [String]) -> TargetFamily? {
    let type = modelType.lowercased()
    if type == "nanbeige" || architectures.contains(where: { $0.lowercased().contains("nanbeige") }) {
      return .denseLlama
    }
    if type == "llama" || type == "mistral" {
      return .denseLlama
    }
    if ["qwen3_5", "qwen3_5_text", "qwen3_5_moe", "qwen3_5_moe_text"].contains(type) {
      return .qwenHybrid
    }
    if ["qwen2", "qwen3", "qwen3_moe", "qwen2_moe"].contains(type) {
      return .qwen
    }
    return nil
  }

  struct Configuration: Sendable, Equatable {
    let modelType: String
    let architectures: [String]
    let hiddenSize: Int
    let layers: Int
    let vocabularySize: Int
    let attentionHeads: Int
    let kvHeads: Int
    let headDim: Int
    let intermediateSize: Int
    let ropeTheta: Double
    let slidingWindow: Int?

    var family: TargetFamily { .denseLlama }

    var shape: NativeDFlashTargetShape {
      NativeDFlashTargetShape(
        hiddenSize: hiddenSize, layers: layers, vocabularySize: vocabularySize)
    }

    static func parse(_ object: [String: Any]) throws -> Self {
      let modelType = ((object["model_type"] as? String) ?? "").lowercased()
      let architectures = (object["architectures"] as? [String]) ?? []
      guard targetFamily(modelType: modelType, architectures: architectures) == .denseLlama else {
        throw refusal("`\(modelType)` is not a dense Llama target; this admission is for Nanbeige")
      }
      for key in ["n_routed_experts", "num_experts", "num_local_experts", "moe_intermediate_size"] {
        if let number = object[key] as? NSNumber, number.intValue > 0 {
          throw refusal("Nanbeige is dense but `\(key)` is \(number.intValue); a mixture of experts needs the Qwen path")
        }
      }
      func integer(_ key: String, minimum: Int = 1) throws -> Int {
        guard let number = object[key] as? NSNumber else { throw refusal("`\(key)` is missing") }
        let value = number.intValue
        guard value >= minimum else { throw refusal("`\(key)` is \(value); at least \(minimum) is required") }
        return value
      }
      let hidden = try integer("hidden_size")
      let heads = try integer("num_attention_heads")
      let kvHeads = try integer("num_key_value_heads")
      guard heads % kvHeads == 0 else { throw refusal("\(heads) attention heads do not divide \(kvHeads) key/value heads") }
      let headDim = (object["head_dim"] as? NSNumber)?.intValue ?? (hidden / heads)
      guard headDim * heads == hidden else {
        throw refusal("head_dim \(headDim) × \(heads) heads is not hidden_size \(hidden)")
      }
      let rope = (object["rope_parameters"] as? [String: Any])?["rope_theta"] as? NSNumber
        ?? object["rope_theta"] as? NSNumber
      let config = Self(
        modelType: modelType, architectures: architectures, hiddenSize: hidden,
        layers: try integer("num_hidden_layers"), vocabularySize: try integer("vocab_size"),
        attentionHeads: heads, kvHeads: kvHeads, headDim: headDim,
        intermediateSize: try integer("intermediate_size"),
        ropeTheta: rope?.doubleValue ?? 10_000,
        slidingWindow: (object["sliding_window"] as? NSNumber)?.intValue)
      if let window = config.slidingWindow, window <= 0 {
        throw refusal("sliding_window \(window) must be positive")
      }
      return config
    }
  }

  /// Runs the dense-Llama admission for a loaded target's `config.json`. A Qwen-family target is
  /// left to its own checks; a target whose family this admission does not know is not guessed at.
  static func check(target data: Data, draft: NativeDFlashDraftConfiguration) throws {
    guard let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return }
    let modelType = ((object["model_type"] as? String) ?? "").lowercased()
    let architectures = (object["architectures"] as? [String]) ?? []
    guard targetFamily(modelType: modelType, architectures: architectures) == .denseLlama else { return }
    try admit(target: Configuration.parse(object), draft: draft)
  }

  /// Checks a parsed DFlash 2 draft against the Nanbeige target. The draft package has already
  /// validated its own tensor shapes; this compares the three dimensions the capture shares.
  static func admit(
    target: Configuration, draft: NativeDFlashDraftConfiguration
  ) throws {
    guard draft.hiddenSize == target.hiddenSize else {
      throw refusal("the draft is \(draft.hiddenSize) wide but Nanbeige is \(target.hiddenSize)")
    }
    guard draft.vocabularySize == target.vocabularySize else {
      throw refusal("the draft vocabulary is \(draft.vocabularySize) but Nanbeige's is \(target.vocabularySize)")
    }
    guard target.layers >= 2 else {
      throw refusal("Nanbeige requires at least 2 layers for DFlash 2 feature capture; found \(target.layers)")
    }
    guard draft.targetLayers == target.layers else {
      throw refusal("the draft expects \(draft.targetLayers) target layers but Nanbeige has \(target.layers)")
    }
    guard !draft.targetLayerIDs.isEmpty,
      zip(draft.targetLayerIDs, draft.targetLayerIDs.dropFirst()).allSatisfy({ $0 < $1 }),
      draft.targetLayerIDs.allSatisfy({ (0 ..< (target.layers - 1)).contains($0) }) else {
      throw refusal("the draft captures layers outside Nanbeige's capturable range 0..<\(target.layers - 1)")
    }
    guard draft.blockSize >= 2, draft.blockSize <= 8 else {
      throw refusal("a dense Llama verify block is 2 to 8 rows; the draft asks for \(draft.blockSize)")
    }
  }

  private static func refusal(_ message: String) -> CoreFailure {
    CoreFailure(code: "unavailable_capability", message: message)
  }
}
