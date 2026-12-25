// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Original Diffusers VAE projection names; no tensor values or layouts are changed.
enum HF2000DiffusionWeightKeys {
  static func vae(_ key: String) -> String {
    var parts = key.split(separator: ".", omittingEmptySubsequences: false).map(String.init)
    guard (parts.count == 6 || parts.count == 7),
      parts[0] == "encoder" || parts[0] == "decoder",
      parts[1] == "mid_block", parts[2] == "attentions", !parts[3].isEmpty,
      parts[3].utf8.allSatisfy({ (48...57).contains($0) }),
      parts.last == "weight" || parts.last == "bias" else { return key }
    if parts.count == 7 {
      guard parts[4] == "to_out", parts[5] == "0" else { return key }
      parts.remove(at: 5)
    } else {
      switch parts[4] {
      case "query": parts[4] = "to_q"
      case "key": parts[4] = "to_k"
      case "value": parts[4] = "to_v"
      case "proj_attn": parts[4] = "to_out"
      default: return key
      }
    }
    return parts.joined(separator: ".")
  }

  /// Refuse a canonical-key collision before it can replace a learned parameter.
  static func insert<Value>(_ value: Value, forKey key: String, into weights: inout [String: Value]) -> Bool {
    guard weights.index(forKey: key) == nil else { return false }
    weights[key] = value
    return true
  }
}
