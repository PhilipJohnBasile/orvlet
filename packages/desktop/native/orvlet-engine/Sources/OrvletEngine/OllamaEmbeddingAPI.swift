// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// The literal Ollama embedding dialect over the existing settings-owned encoder.
struct OllamaEmbeddingRequest {
  let embedding: LocalEmbeddingRequest
  let policy: NativeEmbeddingInputPolicy
  let contextTokens: Int?
  let keepAlive: NativeEmbeddingKeepAlive?

  init(body: Data) throws {
    guard body.count <= 196_608,
      let object = try? JSONSerialization.jsonObject(with: body) as? [String: Any] else {
      throw LocalAPIInputError.invalid("Embeddings require a JSON object of at most 192 KiB.")
    }
    let allowed: Set<String> = ["model", "input", "dimensions", "truncate", "options", "keep_alive"]
    guard Set(object.keys).isSubset(of: allowed) else {
      throw LocalAPIInputError.invalid("Unsupported Ollama embedding field. Use model, input, truncate, dimensions, options or keep_alive.")
    }
    keepAlive = try object["keep_alive"].flatMap { $0 is NSNull ? nil : try NativeEmbeddingKeepAlive.parse($0) }
    var context: Int?
    if let options = object["options"], !(options is NSNull) {
      guard let options = options as? [String: Any] else { throw LocalAPIInputError.invalid("options must be an object.") }
      for key in options.keys.sorted() where key != "num_ctx" {
        let sampler = ["temperature", "top_p", "top_k", "min_p", "seed", "repeat_penalty", "presence_penalty", "frequency_penalty", "stop", "num_predict"].contains(key)
        throw LocalAPIInputError.invalid("The embedding option '\(key)' is unsupported: " + (sampler
          ? "sentence encoders do not sample generated tokens." : "this native encoder does not expose that backend setting."))
      }
      if let raw = options["num_ctx"] {
        guard let number = raw as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(), number.doubleValue.rounded() == number.doubleValue,
          (1...1_048_576).contains(number.doubleValue) else { throw LocalAPIInputError.invalid("options.num_ctx must be an integer from 1 to 1048576; it is capped at the encoder's native window.") }
        context = number.intValue
      }
    }
    contextTokens = context
    if let truncate = object["truncate"] {
      guard let value = truncate as? NSNumber, CFGetTypeID(value) == CFBooleanGetTypeID() else {
        throw LocalAPIInputError.invalid("truncate must be a boolean.")
      }
      policy = value.boolValue ? .truncate : .reject
    } else { policy = .truncate }
    var translated: [String: Any] = [:]
    for key in ["model", "input", "dimensions"] { translated[key] = object[key] }
    embedding = try LocalEmbeddingRequest(body: JSONSerialization.data(withJSONObject: translated), allowEmptyInputs: true)
  }
}

enum OllamaEmbeddingAPI {
  static func serve(_ client: Int32, body: Data, responder: (any LocalEmbeddingResponding)?) async -> OllamaCompatibleAPI.Outcome {
    let started = ContinuousClock.now
    do {
      let request = try OllamaEmbeddingRequest(body: body)
      let embedding = request.embedding
      guard let responder, let configured = await responder.configuredEmbeddingModel() else {
        throw CoreFailure(code: "unavailable_capability", message: "No embedding model is chosen. Choose one in Orvlet: Settings → Model library → Use for embeddings.")
      }
      guard embedding.model == configured else {
        throw CoreFailure(code: "model_not_found", message: "This engine serves the embedding model '\(configured)' chosen in Orvlet's settings.")
      }
      guard await responder.embeddingModelIdentifiers().contains(configured) else {
        throw CoreFailure(code: "model_not_found", message: "The configured embedding model is not a sentence encoder on this Mac. Choose another in Settings → Model library.")
      }
      let (completion, descriptor) = try await responder.embed(model: configured, inputs: embedding.inputs,
        options: .init(policy: request.policy, contextTokens: request.contextTokens, keepAlive: request.keepAlive))
      try Task.checkCancellation()
      try LocalEmbeddingRequest.validateCompletion(completion, descriptor: descriptor, model: configured, count: embedding.inputs.count, allowEmptyInputs: true)
      let vectors = try reduce(completion.vectors, dimensions: embedding.dimensions)
      let duration = NativeEmbeddingInputPolicy.nanoseconds(started.duration(to: .now))
      guard completion.loadDurationNanoseconds <= duration else {
        throw CoreFailure(code: "provider_failure", message: "The embedding provider returned inconsistent timing.")
      }
      var response: [String: Any] = ["model": configured, "embeddings": vectors,
        "total_duration": duration, "load_duration": completion.loadDurationNanoseconds, "prompt_eval_count": completion.promptTokens]
      if let computePlan = completion.computePlan { response["orvlet"] = ["embedding_execution": computePlan.responseObject] }
      var outcome = OllamaWire.json(client, status: 200, response)
      outcome.model = configured
      outcome.embeddingPromptTokens = completion.promptTokens
      return outcome
    } catch {
      if Task.isCancelled || error is CancellationError {
        return .init(status: 499, model: nil, completion: nil, result: .cancelled)
      }
      return OllamaWire.failure(client, error)
    }
  }

  /// Ollama dimensions: explicitly selected prefix, normalized again after projection.
  static func reduce(_ vectors: [[Double]], dimensions: Int?) throws -> [[Double]] {
    try vectors.map { vector in
      guard let dimensions, dimensions < vector.count else { return vector }
      let prefix = Array(vector.prefix(dimensions))
      let norm = sqrt(prefix.reduce(0) { $0 + $1 * $1 })
      guard norm.isFinite, norm > 1e-12 else {
        throw CoreFailure(code: "provider_failure", message: "The requested embedding dimensions have no finite nonzero norm.")
      }
      return prefix.map { $0 / norm }
    }
  }
}
