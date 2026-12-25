// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

struct NativeCLIPClassification: Sendable {
  let logits: [Double]
  let probabilities: [Double]
  let labelInputIDs: [[Int]]
  let logitScale: Double
  var promptTokens: Int { labelInputIDs.reduce(0) { $0 + $1.count } }
}

protocol NativeCLIPClassifyingEncoder: NativeMultimodalEmbeddingEncoder {
  func classifyImage(_ image: LocalImageInput, labels: [String]) async throws -> NativeCLIPClassification
}

protocol LocalCLIPClassifyingResponding: LocalMultimodalEmbeddingResponding {
  func classifyImage(model: String, image: LocalImageInput, labels: [String]) async throws
    -> (NativeCLIPClassification, LocalMultimodalEmbeddingDescriptor)
}

/// Prompts are caller supplied and preserved. The model refuses text beyond its original window.
struct LocalCLIPClassificationRequest: Sendable {
  static let maximumImageBytes = 4 << 20
  static let maximumLabels = 64
  static let maximumLabelBytes = 4096
  static let maximumCombinedLabelBytes = 128 << 10
  let model: String
  let image: LocalImageInput
  let labels: [String]

  init(body: Data) throws {
    guard body.count <= LocalAPIRequest.maximumBodyBytes,
      let object = try? JSONSerialization.jsonObject(with: body) as? [String: Any] else {
      throw LocalAPIInputError.invalid("A JSON object of at most 8 MiB is required.")
    }
    try LocalMultimodalEmbeddingRequest.allowOnly(object, ["model", "image", "labels"])
    guard let model = object["model"] as? String, !model.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
      model.utf8.count <= 256,
      let labels = object["labels"] as? [String], (2...Self.maximumLabels).contains(labels.count),
      labels.allSatisfy({ !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && $0.utf8.count <= Self.maximumLabelBytes }),
      labels.reduce(0, { $0 + $1.utf8.count }) <= Self.maximumCombinedLabelBytes,
      let rawImage = object["image"] else {
      throw LocalAPIInputError.invalid("Choose a model, one image and 2–64 complete label prompts of at most 4 KiB each (128 KiB combined).")
    }
    let input = try LocalMultimodalEmbeddingRequest.parseInput(rawImage, budget: EngineImageBudget())
    guard case .image(let image) = input.content, image.data.count <= Self.maximumImageBytes else {
      throw LocalAPIInputError.invalid("Classification needs one inline image of at most 4 MiB.")
    }
    self.model = model; self.image = image; self.labels = labels
  }
}

enum LocalCLIPClassificationAPI {
  static func validate(_ result: NativeCLIPClassification, descriptor: LocalMultimodalEmbeddingDescriptor,
    request: LocalCLIPClassificationRequest) throws {
    let hash = descriptor.identity.hasPrefix("sha256:") ? String(descriptor.identity.dropFirst(7)) : ""
    let count = request.labels.count
    guard descriptor.id == request.model, descriptor.dimensions > 0,
      hash.utf8.count == 64, hash.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }),
      result.logitScale.isFinite, exp(result.logitScale).isFinite, exp(result.logitScale) > 0,
      result.logits.count == count, result.probabilities.count == count, result.labelInputIDs.count == count,
      result.logits.allSatisfy({ $0.isFinite && Float($0).isFinite }),
      result.probabilities.allSatisfy({ $0.isFinite && (0...1).contains($0) }),
      result.labelInputIDs.allSatisfy({ (2...77).contains($0.count) && $0.allSatisfy({ (0..<262144).contains($0) }) }),
      abs(result.probabilities.reduce(0, +) - 1) <= 1e-5 else {
      throw CoreFailure(code: "provider_failure", message: "The CLIP classifier returned invalid logits, probabilities, tokens or model identity.")
    }
    let maximum = result.logits.max()!
    let values = result.logits.map { exp($0 - maximum) }, sum = values.reduce(0, +)
    guard zip(values, result.probabilities).allSatisfy({ abs($0.0 / sum - $0.1) <= 1e-5 }) else {
      throw CoreFailure(code: "provider_failure", message: "The CLIP probabilities do not match the complete candidate logits.")
    }
  }

  static func bestIndex(_ result: NativeCLIPClassification) -> Int {
    result.logits.indices.reduce(0) { result.logits[$1] > result.logits[$0] ? $1 : $0 }
  }
}
