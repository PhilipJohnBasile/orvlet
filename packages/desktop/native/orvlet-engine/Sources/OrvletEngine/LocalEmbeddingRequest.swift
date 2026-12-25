// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Philip John Basile. Licensed under the Apache License, Version 2.0.
// Modified for the Orvlet Engine: the embedding model is chosen in settings and loads on its first
// request.

import Foundation

struct LocalEmbeddingDescriptor: Sendable, Equatable {
  let id: String
  let label: String
  let dimensions: Int
}

struct LocalEmbeddingCompletion: Sendable {
  let model: String
  let vectors: [[Double]]
  let promptTokens: Int
  var loadDurationNanoseconds: Int64 = 0
  var computePlan: CoreMLComputePlanReportRow1122? = nil
  var checkpointPipeline: NativeCheckpointEmbeddingPipeline? = nil
  /// `KnowledgeEmbeddingIdentity.compatibilityKey` of every returned vector.
  var identity: String? = nil
}

protocol LocalEmbeddingResponding: Sendable {
  /// The embedding model chosen in settings, whether or not it is on this Mac.
  func configuredEmbeddingModel() async -> String?
  /// Identifiers of the embedding models a request may name: the configured one when it is a
  /// sentence encoder on this Mac.
  func embeddingModelIdentifiers() async -> [String]
  /// Loads the configured model when it is not loaded, then encodes the inputs.
  func embed(model: String, inputs: [String]) async throws -> (LocalEmbeddingCompletion, LocalEmbeddingDescriptor)
  func embed(model: String, inputs: [String], options: NativeEmbeddingRequestOptions) async throws -> (LocalEmbeddingCompletion, LocalEmbeddingDescriptor)
  /// When the configured model is a cross-encoder reranker (e.g. GGUF rank pooling), scores
  /// query/document pairs directly; returns nil for bi-encoder sentence models.
  func rerankCrossEncoder(model: String, query: String, documents: [String]) async throws -> NativeQwenRerankResult?
}

extension LocalEmbeddingResponding {
  func embed(model: String, inputs: [String], options: NativeEmbeddingRequestOptions) async throws -> (LocalEmbeddingCompletion, LocalEmbeddingDescriptor) {
    guard options.policy == .completeWindows, options.contextTokens == nil, options.keepAlive == nil,
      options.profile == .orvlet else {
      throw CoreFailure(code: "unavailable_capability", message: "This encoder does not support the requested input-window policy.")
    }
    return try await embed(model: model, inputs: inputs)
  }
  func rerankCrossEncoder(model: String, query: String, documents: [String]) async throws -> NativeQwenRerankResult? {
    nil
  }
}

struct LocalEmbeddingRequest: Sendable {
  let model: String
  let inputs: [String]
  let dimensions: Int?
  let base64: Bool
  let profile: NativeEmbeddingProfile

  init(body: Data, allowEmptyInputs: Bool = false) throws {
    guard body.count <= 196_608,
      let object = try? JSONSerialization.jsonObject(with: body) as? [String: Any],
      let model = object["model"] as? String, !model.isEmpty, model.utf8.count <= 256 else {
      throw LocalAPIInputError.invalid("Embeddings require a model ID and a JSON body of at most 192 KiB.")
    }
    guard Set(object.keys).isSubset(of: ["model", "input", "encoding_format", "dimensions", "user", "orvlet"]) else {
      throw LocalAPIInputError.invalid("Unsupported embedding options. Use model, input, encoding_format, optional dimensions and the orvlet embedding profile.")
    }
    if let raw = object["orvlet"], !(raw is NSNull) {
      guard let extensionOptions = raw as? [String: Any],
        Set(extensionOptions.keys) == ["embedding_profile"],
        let name = extensionOptions["embedding_profile"] as? String,
        let profile = NativeEmbeddingProfile(rawValue: name) else {
        throw LocalAPIInputError.invalid("orvlet must contain only embedding_profile: orvlet or checkpoint.")
      }
      self.profile = profile
    } else { profile = .orvlet }
    self.model = model
    if allowEmptyInputs, object["input"] == nil || object["input"] is NSNull { inputs = [] }
    else if let text = object["input"] as? String { inputs = allowEmptyInputs && text.isEmpty ? [] : [text] }
    else if let texts = object["input"] as? [String] { inputs = texts }
    else { throw LocalAPIInputError.invalid("Embedding input must be text or an array of texts. Pretokenized input is not supported.") }
    if allowEmptyInputs {
      guard inputs.count <= 64, inputs.reduce(0, { $0 + $1.utf8.count }) <= 65_536 else {
        throw LocalAPIInputError.invalid("Send at most 64 texts with at most 64 KiB combined UTF-8 content.")
      }
    } else { try Self.validateInputs(inputs) }
    if let raw = object["dimensions"], !(raw is NSNull) {
      guard let number = raw as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
        number.doubleValue.rounded() == number.doubleValue, (1...4096).contains(number.doubleValue) else {
        throw LocalAPIInputError.invalid("dimensions must be a positive integer matching the native model.")
      }
      dimensions = number.intValue
    } else { dimensions = nil }
    let format = object["encoding_format"]
    guard format == nil || format is NSNull || format as? String == "float" || format as? String == "base64" else {
      throw LocalAPIInputError.invalid("encoding_format must be float or base64.")
    }
    base64 = format as? String == "base64"
    if let user = object["user"], !(user is NSNull), !(user is String) {
      throw LocalAPIInputError.invalid("user must be a string. It is not stored by this local endpoint.")
    }
  }

  static func validateInputs(_ inputs: [String]) throws {
    guard (1...64).contains(inputs.count), inputs.allSatisfy({ !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }),
      inputs.reduce(0, { $0 + $1.utf8.count }) <= 65_536 else {
      throw LocalAPIInputError.invalid("Send 1–64 nonempty texts with at most 64 KiB combined UTF-8 content.")
    }
  }

  func response(_ completion: LocalEmbeddingCompletion, descriptor: LocalEmbeddingDescriptor) throws -> [String: Any] {
    try Self.validateCompletion(completion, descriptor: descriptor, model: model, count: inputs.count)
    guard (profile == .checkpoint) == (completion.checkpointPipeline != nil) else {
      throw CoreFailure(code: "provider_failure", message: "The embedding provider returned a different pipeline than requested.")
    }
    let data: [[String: Any]] = completion.vectors.enumerated().map { index, vector in
      let encoded: Any
      if base64 {
        var bytes = Data(capacity: vector.count * 4)
        for value in vector {
          var bits = Float(value).bitPattern.littleEndian
          withUnsafeBytes(of: &bits) { bytes.append(contentsOf: $0) }
        }
        encoded = bytes.base64EncodedString()
      } else { encoded = vector }
      return ["object": "embedding", "index": index, "embedding": encoded]
    }
    var response: [String: Any] = ["object": "list", "data": data, "model": model,
      "usage": ["prompt_tokens": completion.promptTokens, "total_tokens": completion.promptTokens]]
    var execution: [String: Any] = [:]
    if let computePlan = completion.computePlan { execution["embedding_execution"] = computePlan.responseObject }
    if let pipeline = completion.checkpointPipeline { execution["embedding_pipeline"] = pipeline.responseObject }
    if let identity = completion.identity { execution["embedding_identity"] = identity }
    if !execution.isEmpty { response["orvlet"] = execution }
    return response
  }

  static func validateCompletion(_ completion: LocalEmbeddingCompletion, descriptor: LocalEmbeddingDescriptor,
    model: String, count: Int, allowEmptyInputs: Bool = false) throws {
    guard completion.model == model, descriptor.id == model,
      completion.vectors.count == count,
      (completion.promptTokens > 0 || (allowEmptyInputs && count == 0 && completion.promptTokens == 0)), descriptor.dimensions > 0,
      completion.loadDurationNanoseconds >= 0,
      completion.vectors.allSatisfy({ $0.count == descriptor.dimensions && $0.allSatisfy { $0.isFinite && Float($0).isFinite } }) else {
      throw CoreFailure(code: "provider_failure", message: "The embedding provider returned invalid vectors, usage or model identity.")
    }
  }
}
