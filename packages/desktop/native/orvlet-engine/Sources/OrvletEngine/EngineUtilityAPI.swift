// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Tokenization and prompt rendering with a loaded model (specs/orvlet-engine-runtime-parity.md,
/// "Token utilities"). The engine's model host implements it; tests use fakes.
protocol LocalTokenUtilityResponding: Sendable {
  /// `model` nil means the loaded model. Each answer names the model that served it.
  func tokenize(model: String?, content: String, addSpecial: Bool, parseSpecial: Bool, pieces: Bool) async throws
    -> (model: String, ids: [Int], pieces: [NativeTokenPiece]?)
  func detokenize(model: String?, tokens: [Int]) async throws -> (model: String, content: String)
  func renderPrompt(model: String?, request: LocalInferenceRequest) async throws -> (model: String, prompt: String, tokens: Int)
  func countChatInputTokens(model: String?, request: LocalInferenceRequest) async throws -> (model: String, tokens: Int, contextSize: Int)
  func prepareLookaside(model: String?, request: LocalInferenceRequest, approvedText: [String]) async throws -> (model: String, preparation: NativeLookasidePrepared)
}

extension LocalTokenUtilityResponding {
  func countChatInputTokens(model: String?, request: LocalInferenceRequest) async throws -> (model: String, tokens: Int, contextSize: Int) {
    let rendered = try await renderPrompt(model: model, request: request)
    return (rendered.model, rendered.tokens, 0)
  }

  func prepareLookaside(model: String?, request: LocalInferenceRequest, approvedText: [String]) async throws -> (model: String, preparation: NativeLookasidePrepared) {
    throw CoreFailure(code: "unavailable_capability", message: "This model backend does not offer lookaside preparation.")
  }
}

/// What a route that writes its own reply tells the router to record.
typealias EngineRouteOutcome = OllamaCompatibleAPI.Outcome

/// `/tokenize`, `/detokenize`, `/apply-template`, `/v1/messages/count_tokens` and `/v1/rerank`
/// (llama.cpp, Anthropic and Jina/Cohere shapes).
struct EngineUtilityAPI {
  static let routes = ["/v1/lookaside/prepare", "/tokenize", "/v1/tokenize", "/detokenize", "/v1/detokenize", "/apply-template", "/v1/apply-template",
    "/v1/token_count", "/v1/messages/count_tokens", "/v1/responses/input_tokens", "/v1/rerank", "/rerank", "/reranking", "/v1/reranking",
    "/embedding", "/v1/multimodal/embeddings", "/v1/multimodal/rerank", "/v1/multimodal/classify", "/v1/encoder/predict", "/v1/seq2seq/generate", "/v1/vision/settings"]
  static let maximumRerankDocuments = 256
  static let textRerankRoutes = ["/v1/rerank", "/rerank", "/reranking", "/v1/reranking"]
  static let cancellableTextTaskRoutes = textRerankRoutes + ["/v1/encoder/predict", "/v1/multimodal/embeddings",
    "/v1/multimodal/rerank", "/v1/multimodal/classify", "/v1/seq2seq/generate"]

  let tokens: (any LocalTokenUtilityResponding)?
  let embeddings: (any LocalEmbeddingResponding)?
  let reranker: (any LocalQwenRerankResponding)?
  let cancellation: EngineCancellationRegistry.Handle?

  init(tokens: (any LocalTokenUtilityResponding)?, embeddings: (any LocalEmbeddingResponding)?,
    reranker: (any LocalQwenRerankResponding)? = nil, cancellation: EngineCancellationRegistry.Handle? = nil) {
    self.tokens = tokens; self.embeddings = embeddings; self.reranker = reranker; self.cancellation = cancellation
  }

  static func route(for path: String) -> String? {
    routes.first { path == $0 || path == $0 + "/" }
  }

  func serve(_ client: Int32, method: String, route: String, body: Data) async -> EngineRouteOutcome {
    if route == "/v1/vision/settings" { return visionSettings(client, method: method, body: body) }
    guard method == "POST" else {
      return EngineWire.error(client, status: 405, "\(method) is not allowed on \(route).", anthropic: false)
    }
    let anthropic = route == "/v1/messages/count_tokens"
    do {
      guard body.count <= LocalAPIRequest.maximumBodyBytes,
        let object = try? JSONSerialization.jsonObject(with: body) as? [String: Any] else {
        throw LocalAPIInputError.invalid("A JSON object body is required.")
      }
      switch route {
      case "/v1/lookaside/prepare": return try await prepareLookaside(client, object)
      case "/tokenize", "/v1/tokenize": return try await tokenize(client, object)
      case "/detokenize", "/v1/detokenize": return try await detokenize(client, object)
      case "/apply-template", "/v1/apply-template": return try await applyTemplate(client, object, body: body)
      case "/v1/token_count": return try await tokenCount(client, object, body: body)
      case "/v1/messages/count_tokens": return try await countTokens(client, object, body: body)
      case "/v1/responses/input_tokens": return try await responseInputTokens(client, object)
      case "/embedding": return try await embedding(client, object)
      case "/v1/multimodal/embeddings": return try await multimodalEmbeddings(client, body)
      case "/v1/multimodal/rerank": return try await multimodalRerank(client, body)
      case "/v1/multimodal/classify": return try await classifyImage(client, body)
      case "/v1/encoder/predict": return try await predictBert(client, object)
      case "/v1/seq2seq/generate": return try await generateT5(client, object)
      default: return try await rerank(client, object)
      }
    } catch {
      if let cancellation, !cancellation.claimCompletion() {
        var outcome = EngineWire.json(client, status: 499, ["error": ["type": "request_cancelled",
          "code": "request_cancelled", "message": "The request was cancelled."]])
        outcome.result = .cancelled
        return outcome
      }
      return EngineWire.failure(client, error, anthropic: anthropic)
    }
  }

  private func responder() throws -> any LocalTokenUtilityResponding {
    guard let tokens else { throw CoreFailure(code: "unavailable_capability", message: "This engine has no tokenizer utilities.") }
    return tokens
  }

  static func allowOnly(_ object: [String: Any], _ keys: Set<String>) throws {
    for key in object.keys.sorted() where !keys.contains(key) && !(object[key] is NSNull) {
      throw LocalAPIInputError.invalid("The field '\(key)' is not supported here; it is refused rather than ignored.")
    }
  }

  static func flag(_ object: [String: Any], _ key: String, default value: Bool) throws -> Bool {
    guard let raw = object[key], !(raw is NSNull) else { return value }
    guard let number = raw as? NSNumber, CFGetTypeID(number) == CFBooleanGetTypeID() else {
      throw LocalAPIInputError.invalid("\(key) must be a boolean.")
    }
    return number.boolValue
  }

  static func model(_ object: [String: Any]) throws -> String? {
    guard let raw = object["model"], !(raw is NSNull) else { return nil }
    guard let name = raw as? String, !name.isEmpty, name.utf8.count <= 2048 else { throw LocalAPIInputError.invalid("model must be a string.") }
    return name
  }

  /// Row 2637: the cap on pixels an incoming image keeps for the model, readable and settable while running.
  private func visionSettings(_ client: Int32, method: String, body: Data) -> EngineRouteOutcome {
    do {
      if method == "POST" {
        guard body.count <= 4096, let object = try? JSONSerialization.jsonObject(with: body) as? [String: Any] else {
          throw LocalAPIInputError.invalid("A JSON object body is required.")
        }
        try Self.allowOnly(object, ["max_image_pixels"])
        guard let number = object["max_image_pixels"] as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
          number.doubleValue.rounded() == number.doubleValue else {
          throw LocalAPIInputError.invalid("max_image_pixels must be an integer.")
        }
        try EngineImageLimits.setModelPixels(number.intValue)
      } else if method != "GET" {
        return EngineWire.error(client, status: 405, "\(method) is not allowed on /v1/vision/settings.", anthropic: false)
      }
      return EngineWire.json(client, status: 200, ["max_image_pixels": EngineImageLimits.modelPixels,
        "default_max_image_pixels": EngineImageLimits.defaultModelPixels])
    } catch { return EngineWire.failure(client, error, anthropic: false) }
  }

  private func tokenize(_ client: Int32, _ object: [String: Any]) async throws -> EngineRouteOutcome {
    try Self.allowOnly(object, ["content", "add_special", "parse_special", "with_pieces", "model"])
    guard let content = object["content"] as? String else { throw LocalAPIInputError.invalid("content must be a string.") }
    let pieces = try Self.flag(object, "with_pieces", default: false)
    let result = try await responder().tokenize(model: try Self.model(object), content: content,
      addSpecial: try Self.flag(object, "add_special", default: false),
      parseSpecial: try Self.flag(object, "parse_special", default: true), pieces: pieces)
    let tokens: [Any] = result.pieces.map { $0.map(Self.pieceJSON) } ?? result.ids
    var outcome = EngineWire.json(client, status: 200, ["tokens": tokens, "model": result.model])
    outcome.model = result.model
    return outcome
  }

  static func pieceJSON(_ piece: NativeTokenPiece) -> [String: Any] {
    if let text = String(bytes: piece.bytes, encoding: .utf8) { return ["id": piece.id, "piece": text] }
    return ["id": piece.id, "piece": piece.bytes.map(Int.init)]
  }

  private func detokenize(_ client: Int32, _ object: [String: Any]) async throws -> EngineRouteOutcome {
    try Self.allowOnly(object, ["tokens", "model"])
    guard let list = object["tokens"] as? [Any], list.count <= NativeMLXEngine.maximumUtilityTokens else {
      throw LocalAPIInputError.invalid("tokens must be a list of at most \(NativeMLXEngine.maximumUtilityTokens) token ids.")
    }
    let ids = try list.map { value -> Int in
      guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
        number.doubleValue.rounded() == number.doubleValue, number.doubleValue >= 0, number.doubleValue <= Double(Int32.max) else {
        throw LocalAPIInputError.invalid("Each token must be a non-negative integer id.")
      }
      return number.intValue
    }
    let result = try await responder().detokenize(model: try Self.model(object), tokens: ids)
    var outcome = EngineWire.json(client, status: 200, ["content": result.content, "model": result.model])
    outcome.model = result.model
    return outcome
  }

  private func prepareLookaside(_ client: Int32, _ object: [String: Any]) async throws -> EngineRouteOutcome {
    guard let approved = object["approved_text"] as? [String], approved.count <= 8,
      approved.allSatisfy({ $0.utf8.count <= 262_144 }) else {
      throw LocalAPIInputError.invalid("approved_text must contain at most eight bounded strings.")
    }
    var body = object
    for key in ["approved_text", "orvlet_lookaside_candidates", "orvlet_lookaside_preparation"] { body.removeValue(forKey: key) }
    let data = try JSONSerialization.data(withJSONObject: body, options: [.sortedKeys])
    var request = try LocalAPIRequest(body: data, anthropic: false)
    request.inference.lookasideRequestBinding = try NativeLookasidePreparationAuthority.requestBinding(body)
    let result = try await responder().prepareLookaside(model: request.model, request: request.inference, approvedText: approved)
    let prepared = result.preparation
    var outcome = EngineWire.json(client, status: 200, ["model": result.model,
      "tokenizer_revision": prepared.tokenizerRevision, "prompt_token_ids": prepared.promptTokens,
      "approved_token_ids": prepared.approvedTokens, "preparation_lease": prepared.lease])
    outcome.model = result.model
    return outcome
  }

  private func applyTemplate(_ client: Int32, _ object: [String: Any], body: Data) async throws -> EngineRouteOutcome {
    try Self.allowOnly(object, ["messages", "tools", "tool_choice", "parallel_tool_calls", "response_format", "model",
      "chat_template_kwargs", "enable_thinking", "reasoning_effort"])
    let request = try LocalAPIRequest(body: body, anthropic: false)
    let result = try await responder().renderPrompt(model: request.model, request: request.inference)
    var outcome = EngineWire.json(client, status: 200, ["prompt": result.prompt, "tokens": result.tokens, "model": result.model])
    outcome.model = result.model
    return outcome
  }

  /// OpenAI-shaped exact preflight token count (`POST /v1/token_count`), returning counts and
  /// serving context size without serializing the rendered prompt string.
  private func tokenCount(_ client: Int32, _ object: [String: Any], body: Data) async throws -> EngineRouteOutcome {
    try Self.allowOnly(object, ["messages", "tools", "tool_choice", "parallel_tool_calls", "response_format", "model",
      "chat_template_kwargs", "enable_thinking", "reasoning_effort", "max_tokens", "max_completion_tokens"])
    let request = try LocalAPIRequest(body: body, anthropic: false)
    let result = try await responder().countChatInputTokens(model: request.model, request: request.inference)
    let available = max(0, result.contextSize - result.tokens)
    var outcome = EngineWire.json(client, status: 200, [
      "token_count": result.tokens,
      "context_size": result.contextSize,
      "available_response_tokens": available,
      "model": result.model,
    ])
    outcome.model = result.model
    return outcome
  }

  private func countTokens(_ client: Int32, _ object: [String: Any], body: Data) async throws -> EngineRouteOutcome {
    try Self.allowOnly(object, ["model", "messages", "system", "tools", "tool_choice", "output_config", "output_format",
      "thinking", "max_tokens", "temperature", "top_p", "top_k", "stop_sequences", "metadata", "stream"])
    let request = try LocalAPIRequest(body: body, anthropic: true)
    let result = try await responder().renderPrompt(model: request.model, request: request.inference)
    var outcome = EngineWire.json(client, status: 200, ["input_tokens": result.tokens])
    outcome.model = result.model
    return outcome
  }

  /// OpenAI's `POST /v1/responses/input_tokens`: the Responses body's prompt, counted.
  private func responseInputTokens(_ client: Int32, _ object: [String: Any]) async throws -> EngineRouteOutcome {
    var body = object
    body.removeValue(forKey: "stream")
    let translated = try ResponsesAPI.translate(body)
    let request = try LocalAPIRequest(body: JSONSerialization.data(withJSONObject: translated.body), anthropic: false)
    let result = try await responder().renderPrompt(model: request.model, request: request.inference)
    var outcome = EngineWire.json(client, status: 200, ["object": "response.input_tokens", "input_tokens": result.tokens])
    outcome.model = result.model
    return outcome
  }

  /// The configured encoder, checked as `/v1/embeddings` checks it.
  private func encoder(named: String?) async throws -> (any LocalEmbeddingResponding, String) {
    guard let embeddings, let configured = await embeddings.configuredEmbeddingModel() else {
      throw CoreFailure(code: "unavailable_capability",
        message: "No embedding model is chosen. Choose one in Orvlet: Settings → Model library → Use for embeddings.")
    }
    if let named, named != configured {
      throw CoreFailure(code: "model_not_found", message: "This endpoint uses the embedding model '\(configured)' chosen in Orvlet's settings, not '\(named)'.")
    }
    guard await embeddings.embeddingModelIdentifiers().contains(configured) else {
      throw CoreFailure(code: "model_not_found", message: "The embedding model '\(configured)' chosen in Orvlet's settings is not a sentence encoder on this Mac. Choose another in Settings → Model library.")
    }
    return (embeddings, configured)
  }

  private func multimodalEncoder(named: String?) async throws -> (any LocalMultimodalEmbeddingResponding, String) {
    guard let embeddings = embeddings as? any LocalMultimodalEmbeddingResponding,
      let configured = await embeddings.configuredEmbeddingModel() else {
      throw CoreFailure(code: "unavailable_capability", message: "This engine does not expose a multimodal embedding model.")
    }
    if let named, named != configured {
      throw CoreFailure(code: "model_not_found", message: "This endpoint uses the embedding model '\(configured)' chosen in Orvlet's settings, not '\(named)'.")
    }
    guard await embeddings.embeddingModelIdentifiers().contains(configured) else {
      throw CoreFailure(code: "model_not_found", message: "The embedding model '\(configured)' chosen in Orvlet's settings is not available on this Mac.")
    }
    return (embeddings, configured)
  }

  private func classifyImage(_ client: Int32, _ body: Data) async throws -> EngineRouteOutcome {
    let request = try LocalCLIPClassificationRequest(body: body)
    let (embeddings, configured) = try await multimodalEncoder(named: request.model)
    guard let classifier = embeddings as? any LocalCLIPClassifyingResponding else {
      throw CoreFailure(code: "unavailable_capability", message: "This engine does not expose image classification.")
    }
    let (result, descriptor) = try await classifier.classifyImage(model: configured, image: request.image, labels: request.labels)
    try Task.checkCancellation()
    try LocalCLIPClassificationAPI.validate(result, descriptor: descriptor, request: request)
    let predictions: [[String: Any]] = request.labels.indices.map { index in
      ["index": index, "label": request.labels[index], "logit": result.logits[index],
        "probability": result.probabilities[index], "input_ids": result.labelInputIDs[index]]
    }
    if let cancellation, !cancellation.claimCompletion() { throw CancellationError() }
    var outcome = EngineWire.json(client, status: 200, ["object": "image_classification", "model": configured,
      "model_identity": descriptor.identity, "scoring": "clip-trained-logit-softmax", "logit_scale": result.logitScale,
      "best_index": LocalCLIPClassificationAPI.bestIndex(result), "predictions": predictions,
      "usage": ["prompt_tokens": result.promptTokens, "total_tokens": result.promptTokens]])
    outcome.model = configured; outcome.embeddingPromptTokens = result.promptTokens
    return outcome
  }

  private func multimodalEmbeddings(_ client: Int32, _ body: Data) async throws -> EngineRouteOutcome {
    let request = try LocalMultimodalEmbeddingRequest(body: body)
    let (embeddings, configured) = try await multimodalEncoder(named: request.model)
    let (completion, descriptor) = try await embeddings.embedMultimodal(model: configured, inputs: request.inputs)
    try Task.checkCancellation()
    try LocalMultimodalEmbeddingAPI.validate(completion, descriptor: descriptor, model: configured, count: request.inputs.count)
    if let cancellation, !cancellation.claimCompletion() { throw CancellationError() }
    let data = zip(request.inputs.indices, zip(request.inputs, completion.vectors)).map { index, item in
      let (input, vector) = item
      return ["object": "embedding", "index": index, "id": input.id, "type": input.content.type, "embedding": vector] as [String: Any]
    }
    var outcome = EngineWire.json(client, status: 200, ["object": "list", "model": configured, "model_identity": descriptor.identity,
      "dimensions": descriptor.dimensions, "data": data,
      "usage": ["prompt_tokens": completion.promptTokens, "total_tokens": completion.promptTokens]])
    outcome.model = configured
    outcome.embeddingPromptTokens = completion.promptTokens
    return outcome
  }

  private func multimodalRerank(_ client: Int32, _ body: Data) async throws -> EngineRouteOutcome {
    let request = try LocalMultimodalRerankRequest(body: body)
    let (embeddings, configured) = try await multimodalEncoder(named: request.model)
    let inputs = [request.query] + request.candidates
    let (completion, descriptor) = try await embeddings.embedMultimodal(model: configured, inputs: inputs)
    try Task.checkCancellation()
    try LocalMultimodalEmbeddingAPI.validate(completion, descriptor: descriptor, model: configured, count: inputs.count)
    if let cancellation, !cancellation.claimCompletion() { throw CancellationError() }
    let query = completion.vectors[0]
    let ranked = LocalMultimodalEmbeddingAPI.rank(query: query,
      candidates: Array(completion.vectors.dropFirst()), topN: request.topN)
    let results: [[String: Any]] = ranked.enumerated().map { rank, item in
      let input = request.candidates[item.index]
      return ["index": item.index, "id": input.id, "type": input.content.type,
        "relevance_score": item.score, "rank": rank + 1]
    }
    var outcome = EngineWire.json(client, status: 200, ["object": "list", "model": configured, "model_identity": descriptor.identity,
      "scoring": "clip-bi-encoder-cosine", "results": results,
      "usage": ["prompt_tokens": completion.promptTokens, "total_tokens": completion.promptTokens]])
    outcome.model = configured
    outcome.embeddingPromptTokens = completion.promptTokens
    return outcome
  }

  /// llama.cpp's `POST /embedding`: `{content}` (a string or up to 64 strings) → `[{index, embedding}]`.
  private func embedding(_ client: Int32, _ object: [String: Any]) async throws -> EngineRouteOutcome {
    try Self.allowOnly(object, ["content", "model"])
    let inputs: [String]
    if let text = object["content"] as? String { inputs = [text] }
    else if let list = object["content"] as? [String], (1...64).contains(list.count) { inputs = list }
    else { throw LocalAPIInputError.invalid("content must be a string or a list of 1–64 strings.") }
    let (embeddings, configured) = try await encoder(named: try Self.model(object))
    let (result, _) = try await embeddings.embed(model: configured, inputs: inputs)
    try Task.checkCancellation()
    let items: [[String: Any]] = result.vectors.enumerated().map { ["index": $0.offset, "embedding": $0.element] }
    var outcome = EngineWire.jsonArray(client, items, computePlan: result.computePlan)
    outcome.model = configured
    return outcome
  }

  private func rerank(_ client: Int32, _ object: [String: Any]) async throws -> EngineRouteOutcome {
    try Self.allowOnly(object, ["model", "query", "documents", "top_n", "return_documents", "instruction"])
    guard let query = object["query"] as? String, !query.isEmpty else { throw LocalAPIInputError.invalid("query must be a non-empty string.") }
    guard let list = object["documents"] as? [Any], (1...Self.maximumRerankDocuments).contains(list.count) else {
      throw LocalAPIInputError.invalid("documents must be a list of 1–\(Self.maximumRerankDocuments) strings or {text} objects.")
    }
    let documents = try list.map { value -> String in
      if let text = value as? String { return text }
      if let item = value as? [String: Any], let text = item["text"] as? String, Set(item.keys).isSubset(of: ["text"]) { return text }
      throw LocalAPIInputError.invalid("Each document must be a string or {\"text\": string}.")
    }
    guard documents.allSatisfy({ !$0.isEmpty }) else { throw LocalAPIInputError.invalid("Documents must contain text.") }
    let top: Int
    if let raw = object["top_n"], !(raw is NSNull) {
      guard let number = raw as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(), number.doubleValue.rounded() == number.doubleValue,
        number.intValue >= 1 else { throw LocalAPIInputError.invalid("top_n must be a positive integer.") }
      top = min(number.intValue, documents.count)
    } else { top = documents.count }
    let returnDocuments = try Self.flag(object, "return_documents", default: false)
    let named = try Self.model(object)
    if let named, named.hasPrefix(NativeQwenReranker.prefix) || named.hasPrefix(NativeEncoderReranker.prefix)
        || named.hasPrefix(NativeGGUFReranker.prefix) {
      return try await nativeRerank(client, model: named, query: query, documents: documents,
        instruction: object["instruction"], top: top, returnDocuments: returnDocuments)
    }
    if let instruction = object["instruction"], !(instruction is NSNull) {
      throw LocalAPIInputError.invalid("instruction is supported only by the explicit qwen3-reranker: model selector.")
    }
    let (embeddings, configured) = try await encoder(named: named)
    if let cross = try await embeddings.rerankCrossEncoder(model: configured, query: query, documents: documents) {
      try Task.checkCancellation()
      guard cross.scores.count == documents.count, cross.scores.allSatisfy(\.isFinite) else {
        throw CoreFailure(code: "provider_failure", message: "The cross-encoder reranker returned invalid scores.")
      }
      let ranked = cross.scores.enumerated().sorted { $0.element != $1.element ? $0.element > $1.element : $0.offset < $1.offset }.prefix(top)
      let results: [[String: Any]] = ranked.map { item in
        var entry: [String: Any] = ["index": item.offset, "relevance_score": item.element]
        if returnDocuments { entry["document"] = ["text": documents[item.offset]] }
        return entry
      }
      let response: [String: Any] = ["object": "list", "model": configured, "scoring": cross.scoring.rawValue,
        "results": results, "usage": ["prompt_tokens": cross.promptTokens, "total_tokens": cross.promptTokens]]
      try claimRerankCompletion()
      var outcome = EngineWire.json(client, status: 200, response)
      outcome.model = configured
      return outcome
    }
    let (result, _) = try await embeddings.embed(model: configured, inputs: [query] + documents)
    try Task.checkCancellation()
    guard result.vectors.count == documents.count + 1 else {
      throw CoreFailure(code: "provider_failure", message: "The embedding model returned the wrong number of vectors.")
    }
    let scores = Self.scores(query: result.vectors[0], documents: Array(result.vectors.dropFirst()))
    let ranked = scores.enumerated().sorted { $0.element != $1.element ? $0.element > $1.element : $0.offset < $1.offset }.prefix(top)
    let results: [[String: Any]] = ranked.map { item in
      var entry: [String: Any] = ["index": item.offset, "relevance_score": item.element]
      if returnDocuments { entry["document"] = ["text": documents[item.offset]] }
      return entry
    }
    var response: [String: Any] = ["object": "list", "model": configured, "scoring": "bi-encoder-cosine",
      "results": results, "usage": ["prompt_tokens": result.promptTokens, "total_tokens": result.promptTokens]]
    if let computePlan = result.computePlan { response["orvlet"] = ["embedding_execution": computePlan.responseObject] }
    try claimRerankCompletion()
    var outcome = EngineWire.json(client, status: 200, response)
    outcome.model = configured
    return outcome
  }

  private func nativeRerank(_ client: Int32, model: String, query: String, documents: [String],
    instruction raw: Any?, top: Int, returnDocuments: Bool) async throws -> EngineRouteOutcome {
    guard EngineCallerScope.current == nil else {
      throw CoreFailure(code: "unavailable_capability", message: "Absolute-folder native reranking is available only to the owner loopback caller.")
    }
    let encoder = model.hasPrefix(NativeEncoderReranker.prefix)
    let gguf = model.hasPrefix(NativeGGUFReranker.prefix)
    if gguf {
      _ = try NativeGGUFReranker.file(model: model)
    } else if encoder {
      _ = try NativeEncoderReranker.directory(model: model)
    } else {
      _ = try NativeQwenReranker.directory(model: model)
    }
    let instruction: String?
    if let raw, !(raw is NSNull) {
      guard let value = raw as? String else { throw LocalAPIInputError.invalid("instruction must be a string.") }
      instruction = value
    } else { instruction = nil }
    if (encoder || gguf), instruction != nil {
      throw LocalAPIInputError.invalid(gguf ? "instruction is not supported by a GGUF cross encoder." : "instruction is not supported by a BERT cross encoder.")
    }
    try NativeQwenReranker.validateInputs(query: query, documents: documents, instruction: instruction)
    guard let reranker else { throw CoreFailure(code: "unavailable_capability", message: "This engine has no native reranker responder.") }
    let result = try await reranker.rerank(model: model, query: query, documents: documents, instruction: instruction)
    try Task.checkCancellation()
    let matchingScoring: Bool
    if gguf {
      matchingScoring = result.scoring == .ggufRank
    } else if encoder {
      matchingScoring = result.scoring == .bertLogit || result.scoring == .bertSigmoid
    } else {
      matchingScoring = result.scoring == .qwenYesNo
    }
    let boundedScore = result.scoring == .bertLogit || result.scoring == .ggufRank
    guard matchingScoring, result.scores.count == documents.count, (1...NativeQwenReranker.maximumBatchTokens).contains(result.promptTokens),
      result.scores.allSatisfy({ $0.isFinite && (boundedScore || (0...1).contains($0)) }) else {
      throw CoreFailure(code: "provider_failure", message: "The native reranker returned invalid scores, score semantics or token usage.")
    }
    let ranked = result.scores.enumerated().sorted { $0.element != $1.element ? $0.element > $1.element : $0.offset < $1.offset }.prefix(top)
    let entries: [[String: Any]] = ranked.map {
      var item: [String: Any] = ["index": $0.offset, "relevance_score": $0.element]
      if returnDocuments { item["document"] = ["text": documents[$0.offset]] }
      return item
    }
    try claimRerankCompletion()
    var outcome = EngineWire.json(client, status: 200, ["object": "list", "model": model,
      "scoring": result.scoring.rawValue, "results": entries,
      "usage": ["prompt_tokens": result.promptTokens, "total_tokens": result.promptTokens]])
    outcome.model = model
    return outcome
  }

  private func claimRerankCompletion() throws {
    try Task.checkCancellation()
    if let cancellation, !cancellation.claimCompletion() { throw CancellationError() }
  }

  private func generateT5(_ client: Int32, _ object: [String: Any]) async throws -> EngineRouteOutcome {
    guard EngineCallerScope.current == nil else {
      throw CoreFailure(code: "unavailable_capability", message: "T5 generation is available only to the owner loopback caller.")
    }
    let request = try NativeT5TaskRequest(object: object)
    guard let responder = reranker as? any LocalT5Generating else {
      throw CoreFailure(code: "unavailable_capability", message: "This engine has no native T5 generation adapter.")
    }
    let result = try await responder.generateT5(request)
    let payload = try Self.t5Response(result, request: request)
    try claimRerankCompletion()
    var outcome = EngineWire.json(client, status: 200, payload)
    outcome.model = request.model
    return outcome
  }

  static func t5Response(_ result: NativeT5TaskResult, request: NativeT5TaskRequest) throws -> [String: Any] {
    try result.validate(for: request)
    let policy = result.policy
    var payload: [String: Any] = ["object": "seq2seq.generation", "model": result.model, "task": result.task as Any? ?? NSNull(),
      "text": result.text, "token_ids": result.tokenIDs, "finish_reason": result.stoppedByEOS ? "eos" : "length",
      "usage": ["input_tokens": result.inputTokens, "output_tokens": result.outputTokens],
      "generation_policy": ["max_length": policy.maximumLength, "min_length": policy.minimumLength,
        "num_beams": policy.beams, "early_stopping": policy.earlyStopping, "length_penalty": policy.lengthPenalty,
        "no_repeat_ngram_size": policy.noRepeatNGram, "decoder_start_token_id": 0, "eos_token_id": 1, "pad_token_id": 0]]
    if let layerDevices = result.layerDevices { payload["layer_devices"] = layerDevices.json }
    if let storage = result.weightStorage { payload["weight_storage"] = storage.rawValue }
    return payload
  }

  private func predictBert(_ client: Int32, _ object: [String: Any]) async throws -> EngineRouteOutcome {
    try Self.allowOnly(object, ["model", "task", "text", "text_pair", "top_k"])
    guard EngineCallerScope.current == nil else {
      throw CoreFailure(code: "unavailable_capability", message: "BERT text analysis is available only to the owner loopback caller.")
    }
    guard let model = try Self.model(object), let name = object["task"] as? String,
      let task = NativeBertTask(rawValue: name), let text = object["text"] as? String else {
      throw LocalAPIInputError.invalid("Choose a checkpoint, fill-mask, next-sentence, classify, detect-replaced or token-classify task, and text.")
    }
    let second: String?
    if let raw = object["text_pair"], !(raw is NSNull) {
      guard let value = raw as? String else { throw LocalAPIInputError.invalid("text_pair must be a string.") }
      second = value
    } else { second = nil }
    var top = task == .nextSentence ? 2 : 5
    if let raw = object["top_k"], !(raw is NSNull) {
      guard task == .fillMask, let number = raw as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
        number.doubleValue.rounded() == number.doubleValue, (1...50).contains(number.doubleValue) else {
        throw LocalAPIInputError.invalid("top_k must be an integer from 1 to 50 and is supported only by fill-mask prediction.")
      }
      top = number.intValue
    }
    let request = NativeBertTaskRequest(model: model, task: task, text: text, textPair: second, topK: top)
    try request.validate()
    guard let responder = reranker as? any LocalBertPredicting else {
      throw CoreFailure(code: "unavailable_capability", message: "This engine has no native BERT task adapter.")
    }
    let result = try await responder.predictBert(request)
    let payload = try Self.bertResponse(result, request: request)
    try claimRerankCompletion()
    var outcome = EngineWire.json(client, status: 200, payload)
    outcome.model = model
    return outcome
  }

  static func bertResponse(_ result: NativeBertTaskResult, request: NativeBertTaskRequest) throws -> [String: Any] {
    func invalid() -> CoreFailure { .init(code: "provider_failure", message: "The BERT task returned predictions that do not match this request.") }
    guard result.task == request.task, (3...512).contains(result.ids.count), result.ids.count == result.segments.count,
      result.ids.allSatisfy({ (0..<262144).contains($0) }), result.segments.allSatisfy({ (0...1).contains($0) }) else { throw invalid() }
    let predictions: [[String: Any]]
    if request.task != .classify, !result.classifications.isEmpty || result.classificationMode != nil { throw invalid() }
    if request.task != .detectReplaced, !result.replacedTokens.isEmpty { throw invalid() }
    if request.task != .tokenClassify, !result.tokenLabels.isEmpty || !result.tokenClassLabels.isEmpty { throw invalid() }
    if request.task == .tokenClassify {
      // One record per decorated input token, in position order (specs/orvlet-engine-bert-tasks.md).
      guard result.masks.isEmpty, result.relationships.isEmpty, result.classifications.isEmpty,
        result.tokenLabels.count == result.ids.count, result.segments.allSatisfy({ $0 == 0 }),
        (2...256).contains(result.tokenClassLabels.count), Set(result.tokenClassLabels).count == result.tokenClassLabels.count,
        result.tokenLabels.first?.special == true, result.tokenLabels.last?.special == true else { throw invalid() }
      predictions = try result.tokenLabels.enumerated().map { position, item in
        guard item.position == position, item.tokenID == result.ids[position], !item.token.isEmpty,
          item.token.utf8.count <= 65_536, (0..<result.tokenClassLabels.count).contains(item.labelIndex),
          result.tokenClassLabels[item.labelIndex] == item.label, item.probability.isFinite,
          (0...1).contains(item.probability) else { throw invalid() }
        return ["position": position, "token_id": item.tokenID, "token": item.token, "special": item.special,
          "label_index": item.labelIndex, "label": item.label, "probability": item.probability]
      }
    } else if request.task == .detectReplaced {
      guard result.masks.isEmpty, result.relationships.isEmpty, result.replacedTokens.count == result.ids.count,
        result.segments.allSatisfy({ $0 == 0 }), result.replacedTokens.first?.special == true,
        result.replacedTokens.last?.special == true else { throw invalid() }
      predictions = try result.replacedTokens.enumerated().map { position, item in
        guard item.position == position, item.tokenID == result.ids[position], !item.token.isEmpty,
          item.token.utf8.count <= 65_536, item.logit.isFinite, item.probability.isFinite,
          (0...1).contains(item.probability) else { throw invalid() }
        return ["position": position, "token_id": item.tokenID, "token": item.token, "special": item.special,
          "logit": item.logit, "probability": item.probability]
      }
    } else if request.task == .classify {
      let validSegments = request.textPair == nil ? result.segments.allSatisfy({ $0 == 0 }) :
        result.segments.first == 0 && result.segments.last == 1 &&
          zip(result.segments, result.segments.dropFirst()).allSatisfy({ $0 <= $1 })
      guard result.masks.isEmpty, result.relationships.isEmpty, let mode = result.classificationMode,
        validSegments, (2...256).contains(result.classifications.count),
        Set(result.classifications.map(\.index)) == Set(0..<result.classifications.count),
        Set(result.classifications.map(\.label)).count == result.classifications.count,
        mode == .multiLabel || abs(result.classifications.reduce(0) { $0 + $1.probability } - 1) < 0.0001 else { throw invalid() }
      var previous: NativeBertClass?
      predictions = try result.classifications.map { item in
        guard item.logit.isFinite, item.probability.isFinite, (0...1).contains(item.probability),
          !item.label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, item.label.utf8.count <= 1024 else { throw invalid() }
        if let prior = previous, item.probability > prior.probability ||
          (item.probability == prior.probability && item.index < prior.index) { throw invalid() }
        previous = item
        return ["index": item.index, "label": item.label, "logit": item.logit, "probability": item.probability]
      }
    } else if request.task == .fillMask {
      guard result.relationships.isEmpty, (1...8).contains(result.masks.count), result.segments.allSatisfy({ $0 == 0 }),
        result.masks.map(\.position) == result.masks.map(\.position).sorted(),
        Set(result.masks.map(\.position)).count == result.masks.count else { throw invalid() }
      predictions = try result.masks.map { mask in
        guard (1..<(result.ids.count - 1)).contains(mask.position), mask.candidates.count == request.topK,
          Set(mask.candidates.map(\.tokenID)).count == mask.candidates.count else { throw invalid() }
        var previous: NativeBertWord?
        let candidates: [[String: Any]] = try mask.candidates.map { word in
          guard (0..<262144).contains(word.tokenID), word.logit.isFinite, word.probability.isFinite,
            (0...1).contains(word.probability), !word.token.isEmpty, word.token.utf8.count <= 65_536,
            word.text.utf8.count <= 65_536 else { throw invalid() }
          if let prior = previous, word.probability > prior.probability ||
            (word.probability == prior.probability && word.tokenID < prior.tokenID) { throw invalid() }
          previous = word
          return ["token_id": word.tokenID, "token": word.token, "logit": word.logit, "probability": word.probability, "text": word.text]
        }
        return ["position": mask.position, "candidates": candidates]
      }
    } else {
      guard result.masks.isEmpty, result.relationships.count == 2, Set(result.relationships.map(\.index)) == [0, 1],
        result.segments.first == 0, result.segments.last == 1,
        result.segments == result.segments.sorted(),
        abs(result.relationships.reduce(0) { $0 + $1.probability } - 1) < 0.0001 else { throw invalid() }
      var previous: NativeBertRelationship?
      predictions = try result.relationships.map { relationship in
        guard relationship.logit.isFinite, relationship.probability.isFinite,
          (0...1).contains(relationship.probability) else { throw invalid() }
        if let prior = previous, relationship.probability > prior.probability ||
          (relationship.probability == prior.probability && relationship.index < prior.index) { throw invalid() }
        previous = relationship
        return ["index": relationship.index, "label": relationship.index == 0 ? "IsNext" : "NotNext",
          "logit": relationship.logit, "probability": relationship.probability]
      }
    }
    var payload: [String: Any] = ["object": "encoder_prediction", "model": request.model, "task": result.task.rawValue,
      "input_ids": result.ids, "token_type_ids": result.segments, "predictions": predictions,
      "usage": ["prompt_tokens": result.ids.count, "total_tokens": result.ids.count],
      "execution": ["engine": "mlx-swift", "neural_device": "gpu", "precision": "float32",
        "preprocessing": "cpu", "postprocessing": "cpu"]]
    if let mode = result.classificationMode { payload["classification_mode"] = mode.rawValue }
    if request.task == .tokenClassify { payload["labels"] = result.tokenClassLabels }
    return payload
  }

  /// Cosine similarity of the query with each document.
  static func scores(query: [Double], documents: [[Double]]) -> [Double] {
    func norm(_ vector: [Double]) -> Double { vector.reduce(0) { $0 + $1 * $1 }.squareRoot() }
    let queryNorm = norm(query)
    return documents.map { document in
      let dot = zip(query, document).reduce(0) { $0 + $1.0 * $1.1 }
      let denominator = queryNorm * norm(document)
      return denominator > 0 ? dot / denominator : 0
    }
  }
}

/// JSON replies and server-sent events for routes that write their own reply, in the OpenAI or
/// Anthropic error shape.
enum EngineWire {
  static func json(_ client: Int32, status: Int, _ object: [String: Any], headers: [String: String] = [:]) -> EngineRouteOutcome {
    OllamaWire.json(client, status: status, object, headers: headers)
  }

  static func error(_ client: Int32, status: Int, _ message: String, anthropic: Bool, headers: [String: String] = [:],
    code: String? = nil) -> EngineRouteOutcome {
    let type = status == 400 ? "invalid_request_error" : status == 404 ? (anthropic ? "not_found_error" : "invalid_request_error")
      : status == 405 ? "invalid_request_error" : status == 503 ? (anthropic ? "overloaded_error" : "server_error")
      : anthropic ? "api_error" : "server_error"
    var details: [String: Any] = ["type": type, "message": message]
    if status == 404 { details["code"] = "model_not_found" }
    if let code { details["code"] = code }
    return json(client, status: status, anthropic ? ["type": "error", "error": details] : ["error": details], headers: headers)
  }

  /// A JSON array reply (llama.cpp's `/embedding`).
  static func jsonArray(_ client: Int32, _ items: [[String: Any]], computePlan: CoreMLComputePlanReportRow1122? = nil) -> EngineRouteOutcome {
    let body = (try? JSONSerialization.data(withJSONObject: items, options: [.withoutEscapingSlashes, .sortedKeys])) ?? Data("[]".utf8)
    let head = "HTTP/1.1 200 OK\r\nContent-Length: \(body.count)\r\nContent-Type: application/json; charset=utf-8\r\n"
      + "Cache-Control: no-store\r\nConnection: \(HTTPConnection.header)\r\n" + (computePlan?.responseHeaders ?? "") + "\r\n"
    let written = OllamaWire.write(client, Data(head.utf8)) && (!HTTPConnection.writesBody || OllamaWire.write(client, body))
    return .init(status: 200, model: nil, completion: nil, result: written ? .completed : .cancelled)
  }

  static func failure(_ client: Int32, _ error: Error, anthropic: Bool) -> EngineRouteOutcome {
    let status = LocalModelServer.status(for: error)
    var outcome = Self.error(client, status: status, LocalModelServer.message(for: error, anthropic: anthropic), anthropic: anthropic,
      headers: status == 503 ? ["Retry-After": String(LocalModelServer.retryAfterSeconds(for: error))] : [:],
      code: LocalModelServer.wireCode(for: error))
    if Task.isCancelled || error is CancellationError { outcome.result = .cancelled }
    return outcome
  }

  static func beginEventStream(_ client: Int32) -> Bool {
    OllamaWire.write(client, Data(("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-store\r\n"
      + "Connection: \(HTTPConnection.streamHeader())\r\nTransfer-Encoding: chunked\r\n\r\n").utf8))
  }

  static func event(_ client: Int32, name: String, _ payload: [String: Any]) -> Bool {
    guard let data = try? JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys, .withoutEscapingSlashes]) else { return false }
    var body = Data("event: \(name)\ndata: ".utf8)
    body.append(data)
    body.append(Data("\n\n".utf8))
    var frame = Data(String(body.count, radix: 16).utf8)
    frame.append(Data("\r\n".utf8)); frame.append(body); frame.append(Data("\r\n".utf8))
    return OllamaWire.write(client, frame)
  }

  static func endEventStream(_ client: Int32) -> Bool { OllamaWire.write(client, Data("0\r\n\r\n".utf8)) }
}
