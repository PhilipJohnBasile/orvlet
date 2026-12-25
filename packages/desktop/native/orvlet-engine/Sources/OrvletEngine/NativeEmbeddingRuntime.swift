// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// The exact built dependency revisions that every native embedding identity carries
/// (specs/orvlet-engine-embedding-runtime-identity.md). `node
/// packages/desktop/scripts/orvlet-engine-runtime-identity.mjs` fails the engine build when these
/// values disagree with Package.swift, Package.resolved or third-party/orvlet-engine/sources.json,
/// or when the local MLX patch set changed without a bump or a reviewed no-numerics-change entry.
enum NativeEmbeddingRuntime {
  /// Since the owner-approved 2026-10-29 pin bump this names the MLX (C++) version carried by the
  /// pinned mlx-swift revision: mlx-swift publishes no 0.32.4 tag, so Package.swift pins the
  /// "mlx v0.32.4" commit by revision and SwiftPM records no version for it.
  static let mlxSwiftVersion = "0.32.4"
  static let mlxSwiftRevision = "dbce77f5973f9ac9a4039b18e437e9b6c35f8873"
  static let mlxSwiftLMRevision = "3b339ad6e3b3f44c8121ecff5131c7fd55e075e6"
  static let tokenizersVersion = "1.3.4"
  static let tokenizersRevision = "c21fdcde390313a6d98d8e33a346f2c3486c3ab0"

  /// The `systemVersion` of MLX-executed vectors.
  static let mlx = "mlx-swift-\(mlxSwiftVersion)@\(mlxSwiftRevision)/lm-\(mlxSwiftLMRevision)/tokenizers-\(tokenizersVersion)@\(tokenizersRevision)"
  /// The `systemVersion` of Core ML-executed vectors; tokenization still uses the pinned library.
  static let coreML = "CoreML/CoreML.framework/tokenizers-\(tokenizersVersion)@\(tokenizersRevision)"
}

extension KnowledgeEmbeddingIdentity {
  /// One printable compatibility identity for the Host: every field, in declaration order.
  var compatibilityKey: String {
    ["v1", provider, model, language, String(revision), String(dimension), systemVersion, strategy, normalization, pipeline]
      .map { $0.replacingOccurrences(of: "%", with: "%25").replacingOccurrences(of: "|", with: "%7C") }
      .joined(separator: "|")
  }
}
