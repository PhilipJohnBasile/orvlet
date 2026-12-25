// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// One input token's predicted label (specs/orvlet-engine-bert-tasks.md, "Token classification").
struct NativeBertTokenLabel: Sendable {
  let position: Int
  let tokenID: Int
  let token: String
  let special: Bool
  let labelIndex: Int
  let label: String
  let probability: Double
}

/// Immutable `BertForTokenClassification` checkpoint metadata; execution lifetime belongs to the
/// existing encoder request owner, exactly like sequence classification.
struct NativeBertTokenClassification: Sendable {
  let labels: [String]

  static func inspect(_ config: [String: Any]) throws -> Self {
    guard let architectures = config["architectures"] as? [String], architectures == ["BertForTokenClassification"],
      let mapping = config["id2label"] as? [String: String], (2...256).contains(mapping.count),
      Set(mapping.keys) == Set((0..<mapping.count).map(String.init)) else {
      throw NativeEncoderReranker.invalid("Choose a BERT token classifier with 2–256 declared, contiguous labels.")
    }
    let labels = (0..<mapping.count).map { mapping[String($0)]! }
    guard Set(labels).count == labels.count,
      labels.allSatisfy({ !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && $0.utf8.count <= 1024 }) else {
      throw NativeEncoderReranker.invalid("The token classifier labels must be unique, nonempty and bounded.")
    }
    for key in ["num_labels", "_num_labels"] {
      if let raw = config[key] {
        guard let number = raw as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
          number.doubleValue == Double(labels.count) else {
          throw NativeEncoderReranker.invalid("The token classifier label count conflicts with its label map.")
        }
      }
    }
    if let raw = config["label2id"] {
      guard let inverse = raw as? [String: NSNumber], inverse.count == labels.count,
        labels.enumerated().allSatisfy({ index, label in
          guard let number = inverse[label] else { return false }
          return CFGetTypeID(number) != CFBooleanGetTypeID() && number.doubleValue == Double(index)
        }) else { throw NativeEncoderReranker.invalid("The token classifier label maps disagree.") }
    }
    switch config["problem_type"] {
    case nil, is NSNull: break
    case let value as String where value == "single_label_classification": break
    default: throw NativeEncoderReranker.invalid("This token classifier needs a different problem adapter.")
    }
    return Self(labels: labels)
  }

  /// The encoder without a pooler (token classification never pools) plus the per-token head.
  func tensors(_ geometry: NativeEncoderRerankerSelection.Geometry) -> [String: [Int]] {
    var values = NativeEncoderRerankerSelection.expectedTensors(geometry).filter {
      $0.key.hasPrefix("bert.embeddings.") || $0.key.hasPrefix("bert.encoder.")
    }
    values["classifier.weight"] = [labels.count, geometry.dimensions]
    values["classifier.bias"] = [labels.count]
    return values
  }
}
