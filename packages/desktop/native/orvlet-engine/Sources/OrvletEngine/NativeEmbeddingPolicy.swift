// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Per-call preprocessing. Existing knowledge/OpenAI/rerank vectors retain complete windows.
enum NativeEmbeddingInputPolicy: String, Sendable {
  case completeWindows, truncate, reject

  func tokenCount(_ count: Int, capacity: Int) throws -> Int {
    guard capacity > 0 else { throw LocalAPIInputError.invalid("The encoder has no usable token window.") }
    if self == .reject, count > capacity {
      throw LocalAPIInputError.invalid("Embedding input exceeds the encoder's token window; use truncate: true or a shorter input.")
    }
    return self == .truncate ? min(count, capacity) : count
  }

  func identity(_ original: KnowledgeEmbeddingIdentity, contextTokens: Int? = nil) -> KnowledgeEmbeddingIdentity {
    guard self != .completeWindows || contextTokens != nil else { return original }
    return .init(provider: original.provider, model: original.model, language: original.language,
      revision: original.revision, dimension: original.dimension, systemVersion: original.systemVersion,
      strategy: original.strategy, normalization: original.normalization,
      pipeline: original.pipeline + "/input-policy/" + rawValue + (contextTokens.map { "/context/\($0)" } ?? ""))
  }

  static func nanoseconds(_ elapsed: Duration) -> Int64 {
    let value = elapsed.components
    return max(0, value.seconds * 1_000_000_000 + value.attoseconds / 1_000_000_000)
  }
}
