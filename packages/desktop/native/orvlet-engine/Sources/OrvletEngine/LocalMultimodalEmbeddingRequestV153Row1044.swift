// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CoreFoundation
import Foundation

enum LocalMultimodalEmbeddingContent: Sendable {
  case text(String)
  case image(LocalImageInput)

  var type: String {
    switch self {
    case .text: "text"
    case .image: "image"
    }
  }
}

struct LocalMultimodalEmbeddingInput: Sendable {
  let id: String
  let content: LocalMultimodalEmbeddingContent
}

/// The additional capability offered by a selected dual encoder. Text-only encoders remain
/// usable through their existing `NativeSentenceEncoder` interface.
protocol NativeMultimodalEmbeddingEncoder: NativeSentenceEncoder {
  var multimodalIdentity: String { get }
  func multimodalVector(_ input: LocalMultimodalEmbeddingInput, maximumTextWindows: Int) async throws
    -> (vector: [Double], promptTokens: Int, textWindows: Int)
}

struct LocalMultimodalEmbeddingCompletion: Sendable {
  let model: String
  let vectors: [[Double]]
  let promptTokens: Int
  let loadDurationNanoseconds: Int64
}

struct LocalMultimodalEmbeddingDescriptor: Sendable {
  let id: String
  let dimensions: Int
  let identity: String
}

protocol LocalMultimodalEmbeddingResponding: LocalEmbeddingResponding {
  func embedMultimodal(model: String, inputs: [LocalMultimodalEmbeddingInput]) async throws
    -> (LocalMultimodalEmbeddingCompletion, LocalMultimodalEmbeddingDescriptor)
}

struct LocalMultimodalEmbeddingRequest: Sendable {
  static let maximumBodyBytes = LocalAPIRequest.maximumBodyBytes
  static let maximumInputs = 64
  static let maximumTotalTextBytes = 256 * 1024
  static let maximumTextWindows = 512

  let model: String
  let inputs: [LocalMultimodalEmbeddingInput]

  init(body: Data) throws {
    guard body.count <= Self.maximumBodyBytes,
      let object = try? JSONSerialization.jsonObject(with: body) as? [String: Any] else {
      throw LocalAPIInputError.invalid("A JSON object of at most 8 MiB is required.")
    }
    try Self.allowOnly(object, ["model", "input"])
    guard let model = object["model"] as? String, !model.isEmpty, model.utf8.count <= 256,
      let rawInputs = object["input"] as? [Any], (1...Self.maximumInputs).contains(rawInputs.count) else {
      throw LocalAPIInputError.invalid("Multimodal embeddings require a model id and 1–\(Self.maximumInputs) typed inputs.")
    }
    self.model = model
    let budget = EngineImageBudget()
    var ids = Set<String>()
    var textBytes = 0
    inputs = try rawInputs.map { raw in
      let input = try Self.parseInput(raw, budget: budget)
      guard ids.insert(input.id).inserted else { throw LocalAPIInputError.invalid("Input ids must be unique within a request.") }
      if case .text(let text) = input.content {
        textBytes += text.utf8.count
        guard textBytes <= Self.maximumTotalTextBytes else {
          throw LocalAPIInputError.invalid("Text in one multimodal request is limited to 256 KiB combined.")
        }
      }
      return input
    }
  }

  static func parseInput(_ raw: Any, budget: EngineImageBudget) throws -> LocalMultimodalEmbeddingInput {
    guard let object = raw as? [String: Any] else { throw LocalAPIInputError.invalid("Each input must be a typed object.") }
    try allowOnly(object, ["id", "type", "content", "mimeType"])
    guard let id = object["id"] as? String, !id.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
      id.utf8.count <= 128, !id.unicodeScalars.contains(where: { $0.value < 32 || $0.value == 127 }),
      let type = object["type"] as? String, let content = object["content"] as? String else {
      throw LocalAPIInputError.invalid("Each input needs a non-empty id, type and content string.")
    }
    switch type {
    case "text":
      guard object["mimeType"] == nil || object["mimeType"] is NSNull,
        !content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, content.utf8.count <= 65_536 else {
        throw LocalAPIInputError.invalid("Text input must contain 1–65,536 UTF-8 bytes and cannot include mimeType.")
      }
      return .init(id: id, content: .text(content))
    case "image":
      if let scheme = URLComponents(string: content)?.scheme, scheme.lowercased() != "data" {
        throw LocalAPIInputError.invalid("Remote and file image URLs are not fetched by the Orvlet Engine. Send the image inline.")
      }
      let image: LocalImageInput
      if content.lowercased().hasPrefix("data:") {
        guard object["mimeType"] == nil || object["mimeType"] is NSNull else {
          throw LocalAPIInputError.invalid("An image data URL already declares its media type; omit mimeType.")
        }
        image = try EngineImageInput.dataURL(content, detail: .auto, budget: budget)
      } else {
        guard let mediaType = object["mimeType"] as? String else {
          throw LocalAPIInputError.invalid("Raw image base64 requires mimeType.")
        }
        image = try EngineImageInput.base64(content, mediaType: mediaType.lowercased(), detail: .auto, budget: budget)
      }
      return .init(id: id, content: .image(image))
    default:
      throw LocalAPIInputError.invalid("Input type must be text or image.")
    }
  }

  static func allowOnly(_ object: [String: Any], _ keys: Set<String>) throws {
    for key in object.keys where !keys.contains(key) && !(object[key] is NSNull) {
      throw LocalAPIInputError.invalid("The field '\(key)' is not supported by this multimodal endpoint.")
    }
  }
}

struct LocalMultimodalRerankRequest: Sendable {
  static let maximumCandidates = 256

  let model: String
  let query: LocalMultimodalEmbeddingInput
  let candidates: [LocalMultimodalEmbeddingInput]
  let topN: Int

  init(body: Data) throws {
    guard body.count <= LocalMultimodalEmbeddingRequest.maximumBodyBytes,
      let object = try? JSONSerialization.jsonObject(with: body) as? [String: Any] else {
      throw LocalAPIInputError.invalid("A JSON object of at most 8 MiB is required.")
    }
    try LocalMultimodalEmbeddingRequest.allowOnly(object, ["model", "query", "candidates", "top_n"])
    guard let model = object["model"] as? String, !model.isEmpty, model.utf8.count <= 256,
      let rawCandidates = object["candidates"] as? [Any], (1...Self.maximumCandidates).contains(rawCandidates.count) else {
      throw LocalAPIInputError.invalid("Multimodal reranking requires a model id and 1–\(Self.maximumCandidates) typed candidates.")
    }
    let budget = EngineImageBudget()
    guard let rawQuery = object["query"] else { throw LocalAPIInputError.invalid("query must be a typed input object.") }
    let query = try LocalMultimodalEmbeddingRequest.parseInput(rawQuery, budget: budget)
    var ids: Set<String> = [query.id]
    var textBytes: Int = { if case .text(let text) = query.content { return text.utf8.count }; return 0 }()
    let candidates = try rawCandidates.map { raw -> LocalMultimodalEmbeddingInput in
      let candidate = try LocalMultimodalEmbeddingRequest.parseInput(raw, budget: budget)
      guard ids.insert(candidate.id).inserted else { throw LocalAPIInputError.invalid("Query and candidate ids must be unique.") }
      if case .text(let text) = candidate.content {
        textBytes += text.utf8.count
        guard textBytes <= LocalMultimodalEmbeddingRequest.maximumTotalTextBytes else {
          throw LocalAPIInputError.invalid("Text in one multimodal request is limited to 256 KiB combined.")
        }
      }
      return candidate
    }
    let top: Int
    if let raw = object["top_n"], !(raw is NSNull) {
      guard let number = raw as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
        number.doubleValue.rounded() == number.doubleValue, number.intValue > 0 else {
        throw LocalAPIInputError.invalid("top_n must be a positive integer.")
      }
      top = min(number.intValue, candidates.count)
    } else { top = candidates.count }
    self.model = model; self.query = query; self.candidates = candidates; topN = top
  }
}

enum LocalMultimodalEmbeddingAPI {
  static func validate(_ completion: LocalMultimodalEmbeddingCompletion, descriptor: LocalMultimodalEmbeddingDescriptor,
    model: String, count: Int) throws {
    let hash = descriptor.identity.hasPrefix("sha256:") ? String(descriptor.identity.dropFirst("sha256:".count)) : ""
    guard completion.model == model, descriptor.id == model, descriptor.dimensions > 0,
      hash.utf8.count == 64, hash.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }),
      completion.vectors.count == count, completion.promptTokens >= 0, completion.loadDurationNanoseconds >= 0,
      completion.vectors.allSatisfy({ vector in
        guard vector.count == descriptor.dimensions, vector.allSatisfy({ $0.isFinite && Float($0).isFinite }) else { return false }
        let norm = sqrt(vector.reduce(0) { $0 + $1 * $1 })
        return norm.isFinite && abs(norm - 1) <= 1e-3
      }) else {
      throw CoreFailure(code: "provider_failure", message: "The multimodal embedding model returned an invalid vector, dimension or model identity.")
    }
  }

  static func score(query: [Double], candidate: [Double]) -> Double {
    guard query.count == candidate.count, !query.isEmpty else { return 0 }
    let cosine = zip(query, candidate).reduce(0) { $0 + $1.0 * $1.1 }
    return (1 + max(-1, min(1, cosine))) / 2
  }

  static func rank(query: [Double], candidates: [[Double]], topN: Int) -> [(index: Int, score: Double)] {
    var ranked: [(index: Int, score: Double)] = []
    ranked.reserveCapacity(candidates.count)
    for (index, candidate) in candidates.enumerated() {
      ranked.append((index: index, score: score(query: query, candidate: candidate)))
    }
    ranked.sort { left, right in
      left.score == right.score ? left.index < right.index : left.score > right.score
    }
    return Array(ranked.prefix(max(0, topN)))
  }
}
