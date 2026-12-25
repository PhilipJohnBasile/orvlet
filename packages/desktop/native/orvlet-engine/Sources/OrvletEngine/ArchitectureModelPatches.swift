// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLXLMCommon

/// What one load's architecture rule merged into its configuration
/// (specs/orvlet-engine-architecture-model-patches.md, "Record"). Model types and marker strings
/// only: never request content or file paths.
struct ArchitectureModelPatch: Codable, Sendable, Equatable {
  /// The exact `config.json` `model_type` the rule matched, trimmed and lowercased.
  let modelType: String
  /// The turn-ending markers the rule unioned into `extraEOSTokens` and `stopStrings`, sorted.
  let endTokens: [String]
}

/// Local-directory loads do not select a named MLX registry configuration. Keep only the
/// checkpoint-specific end markers declared by the pinned mlx-swift-lm LLM registry here.
enum ArchitectureModelPatches {
  private static let endTokensByModelType: [String: Set<String>] = [
    "qwen2": ["<|im_end|>"],
    "qwen3": ["<|im_end|>"],
    "qwen3_moe": ["<|im_end|>"],
    "qwen3_5": ["<|im_end|>"],
    "gemma3": ["<end_of_turn>"],
    "gemma3n": ["<end_of_turn>"],
    "gemma4": ["<turn|>"],
    "phi3": ["<|end|>"],
    // Laguna models may spell `</assistant>` across multiple text tokens after tool calls,
    // so keep it as a literal stop string and EOT marker unconditionally (row 2985).
    "laguna": ["</assistant>"],
    // Thinking Machines Inkling family end-of-sampling delimiter (`specs/orvlet-engine-inkling-family.md`).
    "inkling_mm_model": ["<|content_model_end_sampling|>"],
    "inkling2": ["<|content_model_end_sampling|>"],
    "inkling2_loop": ["<|content_model_end_sampling|>"],
    "inkling2_loop_text": ["<|content_model_end_sampling|>"],
  ]

  /// End-of-turn candidates per family (specs/orvlet-engine-harmony-and-tokenizer-repairs.md,
  /// section 2). A candidate is used only when the checkpoint's tokenizer declares it as an added
  /// token, which always encodes to a single id.
  static let endOfTurnCandidates: [String: [String]] = [
    "llama": ["<|eot_id|>", "<|eom_id|>"],
    "gpt_oss": ["<|return|>", "<|call|>"],
    "gemma2": ["<end_of_turn>"],
    "gemma3_text": ["<end_of_turn>"],
    "qwen2_moe": ["<|im_end|>"],
    "qwen3_5_text": ["<|im_end|>"],
    "qwen3_5_moe": ["<|im_end|>"],
    "qwen3_5_moe_text": ["<|im_end|>"],
    "qwen3_next": ["<|im_end|>"],
    "raon1_mini": ["<|im_end|>", "<|endoftext|>"],
    "raon1_nano": ["<|im_end|>", "<|endoftext|>"],
    "lfm2": ["<|im_end|>"],
    "lfm2_moe": ["<|im_end|>"],
    "lfm3": ["<|im_end|>"],
    "smollm3": ["<|im_end|>"],
    "phimoe": ["<|end|>"],
    "glm4": ["<|user|>", "<|observation|>"],
    "glm4_moe": ["<|user|>", "<|observation|>"],
    "glm4_moe_lite": ["<|user|>", "<|observation|>", "<|endoftext|>"],
    "cohere": ["<|END_OF_TURN_TOKEN|>"],
    "cohere2": ["<|END_OF_TURN_TOKEN|>"],
    "cohere2_moe": ["<|END_OF_TURN_TOKEN|>"],
    "exaone4": ["[|endofturn|]"],
    "ministral3": ["</s>", "[/INST]"],
    "kimi_k2": ["<|im_end|>"],
    "kimi_k25": ["<|im_end|>"],
    "deepseek_v32": ["<\u{FF5C}end\u{2581}of\u{2581}sentence\u{FF5C}>", "<|EOT|>"],
    "deepseek_v4": ["<\u{FF5C}end\u{2581}of\u{2581}sentence\u{FF5C}>", "<|EOT|>"],
    "deepseek_v41": ["<\u{FF5C}end\u{2581}of\u{2581}sentence\u{FF5C}>", "<|EOT|>"],
    "bailing_moe": ["<|role_end|>", "<|endoftext|>", "<|eot_id|>"],
    "bailing_hybrid": ["<|role_end|>", "<|endoftext|>", "<|eot_id|>"],
    "bailing_moe_linear": ["<|role_end|>", "<|endoftext|>", "<|eot_id|>"],
    "bailing_moe_v3": ["<|role_end|>", "<|endoftext|>", "<|eot_id|>"],
    "hunyuan": ["<|eos|>", "<｜hy_end▁of▁sentence｜>", "<｜hy_EOT｜>"],
    "hunyuan_v1_dense": ["<｜hy_end▁of▁sentence｜>", "<｜hy_EOT｜>"],
    "hunyuan_v1_moe": ["<｜hy_end▁of▁sentence｜>", "<｜hy_EOT｜>"],
    "hy4_flash": ["<|eos|>", "<｜hy_end▁of▁sentence｜>", "<｜hy_EOT｜>"],
    "hy_v4_flash": ["<|eos|>", "<｜hy_end▁of▁sentence｜>", "<｜hy_EOT｜>"],
    "hy4": ["<|eos|>", "<｜hy_end▁of▁sentence｜>", "<｜hy_EOT｜>"],
    "hy_v4": ["<|eos|>", "<｜hy_end▁of▁sentence｜>", "<｜hy_EOT｜>"],
    "hy_v4_vl": ["<|eos|>", "<｜hy_end▁of▁sentence｜>", "<｜hy_EOT｜>"],
    "hunyuan_v4_flash": ["<|eos|>", "<｜hy_end▁of▁sentence｜>", "<｜hy_EOT｜>"],
    "hunyuan_v4": ["<|eos|>", "<｜hy_end▁of▁sentence｜>", "<｜hy_EOT｜>"],
    "inkling_mm_model": ["<|content_model_end_sampling|>", "<|endoftext|>"],
    "inkling2": ["<|content_model_end_sampling|>", "<|endoftext|>"],
    "inkling2_loop": ["<|content_model_end_sampling|>", "<|endoftext|>"],
    "inkling2_loop_text": ["<|content_model_end_sampling|>", "<|endoftext|>"],
    "aion_instruct": ["<|endoftext|>", "<|im_end|>", "<|end|>"],
    "sensenova_loop": ["<|im_end|>", "<|endoftext|>"],
    "maxwell_moe": ["</s>", "<|endoftext|>", "<|im_end|>"],
    "olala": ["<|im_end|>", "<|endoftext|>"],
    "kimi_k3": ["<|im_end|>"],
    "kimi_k31": ["<|im_end|>"],
    "seed_oss": ["<|endoftext|>", "<seed:eos>"],
    "iquestloopcoder": ["<|im_end|>", "<|endoftext|>"],
    "nemotron_h": ["<|im_end|>"],
    "nemotron_h_omni": ["<|im_end|>"],
    "dream": ["<|im_end|>", "<|endoftext|>"],
    "laguna": ["</assistant>", "〈|EOS|〉"],
    "mimo_v2_flash": ["<|im_end|>", "<|endoftext|>"],
    "glm4v": ["<|user|>", "<|observation|>", "<|endoftext|>"],
    "glm4v_moe": ["<|user|>", "<|observation|>", "<|endoftext|>"],
    "deepseekocr": ["<\u{FF5C}end\u{2581}of\u{2581}sentence\u{FF5C}>"],
    "deepseek_vl_v2": ["<\u{FF5C}end\u{2581}of\u{2581}sentence\u{FF5C}>", "<|EOT|>"],
    "internvl_chat": ["<|im_end|>", "<|endoftext|>", "<|eot_id|>", "</s>"],
  ]

  /// Merges a verified architecture's turn-ending marker into the configuration consumed by
  /// MLXLMCommon's language or vision model factory. Unknown types remain untouched.
  /// `singleTokens` is the tokenizer's added-token set; family candidates are added only when present.
  /// Returns the record of what was merged, or nil when no rule applied.
  @discardableResult
  static func apply(to configuration: inout ResolvedModelConfiguration, modelType: String,
    singleTokens: Set<String>? = nil) -> ArchitectureModelPatch? {
    let key = modelType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    var tokens = endTokensByModelType[key] ?? []
    tokens.formUnion(endOfTurnTokens(modelType: key, singleTokens: singleTokens))
    guard !tokens.isEmpty else { return nil }
    configuration.extraEOSTokens.formUnion(tokens)
    configuration.stopStrings.formUnion(tokens)
    return ArchitectureModelPatch(modelType: key, endTokens: tokens.sorted())
  }

  /// The record as the loaded model carries it: only markers present in the loaded configuration's
  /// `extraEOSTokens`, so it states what the running model stops at. Nil when none remain.
  static func loadedRecord(_ patch: ArchitectureModelPatch?, extraEOSTokens: Set<String>) -> ArchitectureModelPatch? {
    guard let patch else { return nil }
    let kept = patch.endTokens.filter(extraEOSTokens.contains)
    return kept.isEmpty ? nil : ArchitectureModelPatch(modelType: patch.modelType, endTokens: kept)
  }

  /// The family candidates the tokenizer encodes as single tokens.
  static func endOfTurnTokens(modelType: String, singleTokens: Set<String>?) -> Set<String> {
    guard let singleTokens, let candidates = endOfTurnCandidates[modelType] else { return [] }
    return Set(candidates.filter(singleTokens.contains))
  }

  /// The added tokens a checkpoint declares: `tokenizer_config.json` `added_tokens_decoder`, else
  /// `tokenizer.json` `added_tokens`. Nil when neither can be read.
  static func addedTokens(in directory: URL) -> Set<String>? {
    func object(_ name: String) -> [String: Any]? {
      (try? Data(contentsOf: directory.appendingPathComponent(name)))
        .flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
    }
    if let decoder = object("tokenizer_config.json")?["added_tokens_decoder"] as? [String: Any], !decoder.isEmpty {
      return Set(decoder.values.compactMap { ($0 as? [String: Any])?["content"] as? String })
    }
    if let added = object("tokenizer.json")?["added_tokens"] as? [[String: Any]] {
      return Set(added.compactMap { $0["content"] as? String })
    }
    return nil
  }
}
