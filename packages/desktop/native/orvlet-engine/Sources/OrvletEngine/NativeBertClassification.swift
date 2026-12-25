// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

enum NativeBertClassificationMode: String, Sendable {
  case singleLabel = "single-label", multiLabel = "multi-label"
}

struct NativeBertClass: Sendable {
  let index: Int
  let label: String
  let logit: Double
  let probability: Double
}

/// Immutable checkpoint metadata; execution lifetime belongs to the existing encoder request owner.
struct NativeBertClassification: Sendable {
  let labels: [String]
  let mode: NativeBertClassificationMode
  let distil: Bool

  static func inspect(_ config: [String: Any]) throws -> Self {
    guard let architectures = config["architectures"] as? [String], architectures.count == 1,
      ["BertForSequenceClassification", "DistilBertForSequenceClassification"].contains(architectures[0]),
      let mapping = config["id2label"] as? [String: String], (2...256).contains(mapping.count),
      Set(mapping.keys) == Set((0..<mapping.count).map(String.init)) else {
      throw NativeEncoderReranker.invalid("Choose a BERT sequence classifier with 2–256 declared, contiguous labels.")
    }
    let labels = (0..<mapping.count).map { mapping[String($0)]! }
    guard Set(labels).count == labels.count,
      labels.allSatisfy({ !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && $0.utf8.count <= 1024 }) else {
      throw NativeEncoderReranker.invalid("The classifier labels must be unique, nonempty and bounded.")
    }
    for key in ["num_labels", "_num_labels"] {
      if let raw = config[key] {
        guard let number = raw as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
          number.doubleValue == Double(labels.count) else {
          throw NativeEncoderReranker.invalid("The classifier label count conflicts with its label map.")
        }
      }
    }
    if let raw = config["label2id"] {
      guard let inverse = raw as? [String: NSNumber], inverse.count == labels.count,
        labels.enumerated().allSatisfy({ index, label in
          guard let number = inverse[label] else { return false }
          return CFGetTypeID(number) != CFBooleanGetTypeID() && number.doubleValue == Double(index)
        }) else { throw NativeEncoderReranker.invalid("The classifier label maps disagree.") }
    }
    let mode: NativeBertClassificationMode
    switch config["problem_type"] {
    case nil, is NSNull: mode = .singleLabel
    case let value as String where value == "single_label_classification": mode = .singleLabel
    case let value as String where value == "multi_label_classification": mode = .multiLabel
    default: throw NativeEncoderReranker.invalid("This checkpoint needs a different classification or regression adapter.")
    }
    return Self(labels: labels, mode: mode, distil: architectures[0] == "DistilBertForSequenceClassification")
  }

  func geometry(_ config: [String: Any]) throws -> NativeEncoderRerankerSelection.Geometry {
    try distil ? NativeDistilBert.geometry(config) : NativeEncoderRerankerSelection.denseGeometry(config)
  }

  func tensors(_ geometry: NativeEncoderRerankerSelection.Geometry) -> [String: [Int]] {
    if distil { return NativeDistilBert.tensors(geometry, labels: labels.count) }
    var values = NativeEncoderRerankerSelection.expectedTensors(geometry)
    values["classifier.weight"] = [labels.count, geometry.dimensions]
    values["classifier.bias"] = [labels.count]
    return values
  }
}
