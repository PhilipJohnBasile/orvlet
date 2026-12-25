// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

struct NativeBertSentenceGeometry: Sendable {
  let encoder: NativeEncoderRerankerSelection.Geometry
  let epsilon: Float

  static func inspect(_ config: [String: Any]) throws -> Self {
    guard config["architectures"] as? [String] == ["BertModel"] else {
      throw NativeEmbeddingSelection.invalid("Choose an original dense BertModel sentence encoder.")
    }
    let encoder = try NativeEncoderRerankerSelection.denseGeometry(config)
    guard let epsilon = config["layer_norm_eps"] as? Double, Float(epsilon) > 0 else {
      throw NativeEmbeddingSelection.invalid("Invalid dense sentence encoder LayerNorm epsilon.")
    }
    return .init(encoder: encoder, epsilon: Float(epsilon))
  }

  var expectedTensors: [String: [Int]] { NativeBertSentenceAdmission.expected(encoder) }
}

/// Sentence encoders retain their actual encoder and pooler; no task head is fabricated.
enum NativeBertSentenceAdmission {
  static func expected(_ geometry: NativeEncoderRerankerSelection.Geometry) -> [String: [Int]] {
    NativeEncoderRerankerSelection.expectedTensors(geometry).filter { !$0.key.hasPrefix("classifier.") }
  }

  static func canonicalHeader(_ original: [String: Any]) throws -> [String: Any] {
    try canonicalTensors(original)
  }

  static func canonicalTensors<Value>(_ original: [String: Value]) throws -> [String: Value] {
    var result: [String: Value] = [:]
    for (name, value) in original {
      let key = name == "__metadata__" || name.hasPrefix("bert.") ? name : "bert." + name
      guard result[key] == nil else {
        throw NativeEmbeddingSelection.invalid("The sentence encoder has conflicting tensor names.")
      }
      result[key] = value
    }
    return result
  }

  @concurrent
  static func inspect(_ directory: URL, config: [String: Any]) async throws -> NativeBertSentenceGeometry {
    try Task.checkCancellation()
    guard config["architectures"] as? [String] == ["BertModel"],
      ProcessInfo.processInfo.environment["MLX_ENABLE_TF32"] == "0" else {
      throw NativeEmbeddingSelection.invalid("Dense BERT embeddings require their original BertModel graph and full float32 precision. Restart the engine with MLX_ENABLE_TF32=0 before MLX initializes.")
    }
    let geometry = try NativeBertSentenceGeometry.inspect(config)
    let weightURL = directory.appendingPathComponent("model.safetensors")
    let identity = try LocalMLXModel.fileIdentity(weightURL)
    let input = try FileHandle(forReadingFrom: weightURL)
    defer { try? input.close() }
    guard identity.size <= 2 << 30, let first = try input.read(upToCount: 8), first.count == 8 else {
      throw NativeEmbeddingSelection.invalid("Incomplete dense sentence encoder safetensors header.")
    }
    let length = first.enumerated().reduce(UInt64(0)) { $0 | UInt64($1.element) << ($1.offset * 8) }
    guard length > 0, length <= 4 << 20, identity.size >= 8 + length,
      let data = try input.read(upToCount: Int(length)), data.count == Int(length),
      let original = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      throw NativeEmbeddingSelection.invalid("Invalid dense sentence encoder safetensors header.")
    }
    let header = try canonicalHeader(original)
    try NativeEncoderRerankerSelection.validateShard(header, bytes: identity.size - 8 - length, expected: geometry.expectedTensors)
    if let buffer = header["bert.embeddings.position_ids"] as? [String: Any],
      let offsets = buffer["data_offsets"] as? [UInt64] {
      try input.seek(toOffset: 8 + length + offsets[0])
      guard let data = try input.read(upToCount: geometry.encoder.positions * 8) else {
        throw NativeEmbeddingSelection.invalid("Incomplete sentence encoder absolute position buffer.")
      }
      try NativeEncoderRerankerSelection.validatePositionBuffer(data, positions: geometry.encoder.positions)
    }
    try Task.checkCancellation()
    guard try LocalMLXModel.fileIdentity(weightURL) == identity else {
      throw NativeEmbeddingSelection.invalid("Sentence encoder weights changed during tensor admission.")
    }
    return geometry
  }
}
