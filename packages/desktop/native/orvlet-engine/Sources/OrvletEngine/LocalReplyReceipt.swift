// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation

/// Opt-in reproducibility receipts on `/v1/completions` (specs/orvlet-engine-completion-receipts-row-2023.md):
/// per-prompt-token log-probabilities and a SHA-256 fingerprint of the reply's token ids.
enum LocalReplyReceipt {
  static let maximumPromptTokens = 4096
  static let maximumAlternatives = 20
  static let algorithm = "sha256-int32le"

  /// SHA-256 over each token id as four little-endian bytes, as lowercase hex.
  static func fingerprint(_ ids: [Int]) -> String {
    var bytes = Data(capacity: ids.count * 4)
    for id in ids {
      var value = UInt32(truncatingIfNeeded: id).littleEndian
      withUnsafeBytes(of: &value) { bytes.append(contentsOf: $0) }
    }
    return SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
  }

  static func wire(fingerprint ids: [Int], seed: UInt64) -> [String: Any] {
    ["algorithm": algorithm, "sha256": fingerprint(ids), "token_count": ids.count, "seed": seed]
  }

  /// The wire `prompt_logprobs`: one entry per prompt token; the first has no preceding context, so null.
  static func wire(prompt entries: [LocalTokenLogprob?]) -> [Any] {
    entries.map { entry -> Any in
      guard let entry else { return NSNull() }
      return ["token": LocalTokenLogprob.text(entry.bytes), "logprob": LocalTokenLogprob.finite(entry.logprob),
        "bytes": entry.bytes.map(Int.init),
        "top_logprobs": entry.top.map { ["token": LocalTokenLogprob.text($0.bytes),
          "logprob": LocalTokenLogprob.finite($0.logprob), "bytes": $0.bytes.map(Int.init)] }]
    }
  }
}
