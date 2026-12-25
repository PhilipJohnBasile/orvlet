// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLXLMCommon

/// Row 2913 (specs/model-family-phi-row2913.md, "LongRoPE mode"). Phi-3, Phi-3.5, Phi-4-mini and Phi-3.5-MoE rotate with a
/// short or a long frequency table by sequence length. Prefill is chunked and a prompt is often a prefix of an earlier
/// cache, so the choice cannot depend on how many tokens one forward sees: a long prompt's first chunk would take the
/// short table and its last chunk the long one. The engine therefore tells the rope the request's prompt length for the
/// whole generation, and keys the kept prompt cache by the same mode so that a prefix rotated one way is never reused by a
/// request that needs the other.
enum NativeLongRoPEMode {
  private static let lock = NSLock()
  nonisolated(unsafe) private static var originals: [String: Int?] = [:]

  /// `original_max_position_embeddings` of a checkpoint whose `rope_scaling` has distinct short and long tables, or nil.
  static func original(directory: URL?) -> Int? {
    guard let directory else { return nil }
    lock.lock()
    if let known = originals[directory.path] { lock.unlock(); return known }
    lock.unlock()
    var found: Int?
    if let data = try? Data(contentsOf: directory.appendingPathComponent("config.json")),
      let config = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
      let scaling = config["rope_scaling"] as? [String: Any],
      let type = (scaling["rope_type"] ?? scaling["type"]) as? String, ["longrope", "su"].contains(type.lowercased()),
      scaling["short_factor"] != nil, scaling["long_factor"] != nil {
      found = (config["original_max_position_embeddings"] as? NSNumber)?.intValue
        ?? (scaling["original_max_position_embeddings"] as? NSNumber)?.intValue
    }
    lock.lock()
    originals[directory.path] = .some(found)
    lock.unlock()
    return found
  }

  /// The cache-key part for a request: empty for every other model, `|rope-short` or `|rope-long` for a LongRoPE one.
  static func keySuffix(context: ModelContext, promptTokens: Int) -> String {
    guard case .directory(let url) = context.configuration.id, let original = original(directory: url) else { return "" }
    return promptTokens > original ? "|rope-long" : "|rope-short"
  }

  /// Tells the rope how long this request's prompt is; returns whether the model has two tables (then `release()` is due).
  static func announce(context: ModelContext, promptTokens: Int) -> Bool {
    guard case .directory(let url) = context.configuration.id, original(directory: url) != nil else { return false }
    SuScaledRoPE.orvletRequestSequence.value = promptTokens
    return true
  }

  static func release() { SuScaledRoPE.orvletRequestSequence.value = 0 }
}
