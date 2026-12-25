// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Philip John Basile. Licensed under the Apache License, Version 2.0.
// Modified for the Orvlet Engine: only the embedding identity and value types are kept.

import Foundation

/// Identity of the actual vector space and preprocessing, not of the indexed text.
/// Keep unknown future identities readable so an older app can preserve the source
/// while refusing to compare vectors it does not understand.
struct KnowledgeEmbeddingIdentity: Codable, Equatable, Sendable {
  let provider: String
  let model: String
  let language: String
  let revision: Int
  let dimension: Int
  let systemVersion: String
  let strategy: String
  let normalization: String
  let pipeline: String
}

struct KnowledgeEmbeddingValue: Sendable {
  let vector: [Double]
  let identity: KnowledgeEmbeddingIdentity
  /// Actual tokens submitted to the encoder, including each window's boundaries.
  /// Apple/hashed-word providers do not expose token counts.
  var promptTokens: Int? = nil
}
