// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import Foundation

/// Orvlet's generic constrained-sequence backend, not a specialized System One scoring head.
struct SystemOneRequest: Sendable {
  static let maximumTextBodyBytes = 64 * 1024
  static let maximumBodyBytes = EngineImageLimits.maximumChatBodyBytes
  struct BodyTooLarge: Error {}
  struct Question: Sendable {
    let name: String
    let type: String
    let keys: [String]
    let descriptions: [String]
    let instructions: String
    let decision: TypedDecisionRequest
  }
  let model: String
  let state: String
  let batched: Bool
  let images: [LocalImageInput]
  let questions: [Question]
  static func invalid(_ text: String) -> LocalAPIInputError { .invalid(text) }
  static func only(_ object: [String: Any], _ allowed: Set<String>) throws {
    guard object.keys.allSatisfy(allowed.contains) else { throw invalid("System One received an unsupported field. Streaming, tools, keep_alive and generation controls are not supported.") }
  }
  static func name(_ value: String) -> Bool {
    value.utf8.count <= 256 && !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !["__proto__", "prototype", "constructor"].contains(value)
  }
  static func content(_ raw: Any?) throws -> String {
    if let text = raw as? String, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return text }
    if let raw, raw is [String: Any] || raw is [Any] { return try TypedDecisionRequest.canonicalText(raw) }
    throw invalid("System One state and instructions must be nonblank text, an object or an array.")
  }
  init(body: Data) throws {
    guard body.count <= Self.maximumBodyBytes else { throw BodyTooLarge() }
    guard let object = try? JSONSerialization.jsonObject(with: body) as? [String: Any] else {
      if body.count > Self.maximumTextBodyBytes { throw BodyTooLarge() }
      throw Self.invalid("System One requires a JSON object.")
    }
    try Self.only(object, ["model", "state", "questions", "scoring", "images"])
    let rawImages: [Any]
    if let raw = object["images"] {
      guard let list = raw as? [Any], (1...EngineImageLimits.maximumImages).contains(list.count) else {
        throw Self.invalid("System One images must contain 1 to 16 inline images.")
      }
      rawImages = list
    } else { rawImages = [] }
    // Bound text before canonicalizing it for as many as 64 candidate sets or decoding any image.
    let inlineCharacters = rawImages.reduce(0) { total, image in
      let url = image as? String ?? (image as? [String: Any])?["url"] as? String ?? ""
      guard url.lowercased().hasPrefix("data:"), let comma = url.firstIndex(of: ",") else { return total }
      return total + url[url.index(after: comma)...].utf8.count
    }
    guard body.count - inlineCharacters <= Self.maximumTextBodyBytes else { throw BodyTooLarge() }
    let order = try SystemOneKeyOrder(body)
    if let scoring = object["scoring"] {
      guard scoring as? String == "batched_candidate_logits" else { throw Self.invalid("Unknown System One scoring method.") }
    }
    batched = object["scoring"] != nil
    guard let model = object["model"] as? String, !model.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, model.utf8.count <= 2048 else { throw Self.invalid("System One needs a nonblank local model id.") }
    self.model = model
    let state = try Self.content(object["state"])
    self.state = state
    guard let map = object["questions"] as? [String: Any], (1...64).contains(map.count) else { throw Self.invalid("System One needs 1 to 64 named questions.") }
    var parsed: [Question] = []
    for name in order.objects[["questions"]] ?? [] {
      guard Self.name(name), let question = map[name] as? [String: Any] else { throw Self.invalid("System One question names must be nonblank and each question must be an object.") }
      try Self.only(question, ["type", "instructions", "criteria"])
      let instruction = try Self.content(question["instructions"])
      guard let type = question["type"] as? String else { throw Self.invalid("Every System One question needs a type.") }
      let keys: [String], descriptions: [String]
      switch type {
      case "choice":
        guard let criteria = question["criteria"] as? [String: Any], (2...26).contains(criteria.count) else { throw Self.invalid("Choice criteria must hold 2 to 26 named options.") }
        keys = order.objects[["questions", name, "criteria"]] ?? []
        descriptions = try keys.map { key in
          guard Self.name(key), let raw = criteria[key], raw is String || raw is NSNull else { throw Self.invalid("Choice criteria need nonblank names and text or null descriptions.") }
          return raw as? String ?? key
        }
      case "noul":
        let criteria: [String: Any]
        if let raw = question["criteria"] { guard let object = raw as? [String: Any] else { throw Self.invalid("Noul criteria must be an object.") }; criteria = object }
        else { criteria = [:] }
        try Self.only(criteria, ["false", "true"])
        guard criteria.values.allSatisfy({ $0 is String }) else { throw Self.invalid("Noul criteria descriptions must be text.") }
        keys = ["false", "true"]; descriptions = [criteria["false"] as? String ?? "No", criteria["true"] as? String ?? "Yes"]
      case "score":
        guard let criteria = question["criteria"] as? [String], (2...26).contains(criteria.count) else { throw Self.invalid("Score criteria must be an ordered list of 2 to 26 descriptions.") }
        keys = criteria.indices.map(String.init); descriptions = criteria
      default: throw Self.invalid("System One question type must be choice, noul or score.")
      }
      let legend = zip(keys.indices, zip(keys, descriptions)).map { index, item in "\(index): \(item.0) — \(item.1)" }.joined(separator: "\n")
      let decisionBody: [String: Any] = ["model": model, "context": state,
        "question": instruction + "\nChoose the criterion index for this question:\n" + legend,
        "options": ["type": "enum", "values": Array(keys.indices)]]
      // Every question is compiled before the first call to the inference owner.
      let decision = try TypedDecisionRequest(body: JSONSerialization.data(withJSONObject: decisionBody))
      parsed.append(Question(name: name, type: type, keys: keys, descriptions: descriptions, instructions: instruction, decision: decision))
    }
    questions = parsed
    if !rawImages.isEmpty {
      guard !batched else { throw Self.invalid("Image decisions use exhaustive scoring; the native candidate-logit batch is text-only.") }
      let budget = EngineImageBudget()
      images = try rawImages.map { try EngineImageInput.openAIImage($0, budget: budget) }
    } else { images = [] }
    let imageBytes = images.reduce(0) { $0 + $1.encodedBytes }
    guard body.count - imageBytes <= Self.maximumTextBodyBytes else { throw BodyTooLarge() }
  }
}

struct SystemOneAPI {
  static let route = "/v1/systemone"
  let responder: any LocalModelResponding
  static func matches(_ path: String) -> Bool { path == route || path == route + "/" }
  static func confidence(_ probabilities: [Double]) -> Double {
    let entropy = -probabilities.filter { $0 > 0 }.reduce(0) { $0 + $1 * log($1) }
    return min(1, max(0, 1 - entropy / log(Double(probabilities.count))))
  }
  func answer(_ request: SystemOneRequest, allowsModelLoad: Bool = true) async throws -> TypedDecisionAPI.Result {
    let decisions = TypedDecisionAPI(responder: responder)
    let model = try await decisions.resolveModel(request.model)
    let batch: SystemOneBatchResult?
    if request.batched {
      guard let scorer = responder as? any SystemOneBatchResponding else {
        throw SystemOneBatchPrompt.unsupported("This responder has no native batched candidate-logit scorer.")
      }
      batch = try await scorer.scoreSystemOne(request, model: model, allowsModelLoad: allowsModelLoad)
    } else { batch = nil }
    var answers: [String: Any] = [:], input = 0, output = 0, cached = 0, generations = 0
    for (questionIndex, question) in request.questions.enumerated() {
      try Task.checkCancellation()
      var probabilities: [Double]
      if let batch {
        guard batch.logits.indices.contains(questionIndex), batch.logits[questionIndex].count == question.keys.count,
          batch.logits[questionIndex].allSatisfy(\.isFinite),
          let normalized = TypedDecisionMath.probabilities(batch.logits[questionIndex]) else {
          throw CoreFailure(code: "provider_failure", message: "The native batch returned invalid candidate logits.")
        }
        probabilities = normalized
      } else {
        let result = try await decisions.decide(question.decision, model: model, allowsModelLoad: allowsModelLoad, requiresFullContext: true, images: request.images)
        guard let options = result.json["options"] as? [[String: Any]] else { throw CoreFailure(code: "provider_failure", message: "System One received no candidate scores.") }
        probabilities = Array(repeating: 0.0, count: question.keys.count)
        for option in options {
          guard let index = option["value"] as? Int, probabilities.indices.contains(index), let probability = option["probability"] as? Double else { throw CoreFailure(code: "provider_failure", message: "System One received an invalid candidate score.") }
          probabilities[index] = probability
        }
        input += result.usage.promptTokens; output += result.usage.outputTokens; cached += result.usage.cachedPromptTokens
        generations += question.keys.count
      }
      let keyed = Dictionary(uniqueKeysWithValues: zip(question.keys, probabilities))
      var answer: [String: Any] = ["type": question.type]
      switch question.type {
      case "noul": answer["noul"] = probabilities[1]
      case "score":
        answer["score"] = probabilities.enumerated().reduce(0.0) { $0 + Double($1.offset) * $1.element }
        answer["legend"] = Dictionary(uniqueKeysWithValues: zip(question.keys, question.descriptions))
        answer["probabilities"] = keyed; answer["confidence"] = Self.confidence(probabilities)
      default:
        answer["choice"] = question.keys[TypedDecisionMath.choice(probabilities)]
        answer["probabilities"] = keyed; answer["confidence"] = Self.confidence(probabilities)
      }
      answers[question.name] = answer
    }
    try Task.checkCancellation()
    var metadata: [String: Any] = ["method": "exhaustive_constrained_sequence", "calibration": "uncalibrated", "generations": generations]
    if let batch {
      input = batch.inputTokens
      metadata = ["method": "batched_candidate_logits", "calibration": "uncalibrated", "generations": 0,
        "prompt_revision": SystemOneBatchPrompt.revision, "temperature": 1, "compute_precision": batch.precision, "compute": batch.compute]
    }
    if !request.images.isEmpty { metadata["image_count"] = request.images.count }
    return TypedDecisionAPI.Result(json: ["model": model, "answers": answers,
      "usage": ["input_tokens": input, "output_tokens": output],
      "orvlet": metadata],
      usage: LocalChatCompletion(text: "", promptTokens: input, outputTokens: output, cachedPromptTokens: cached))
  }
  func serve(_ client: Int32, method: String, body: Data, allowsModelLoad: Bool) async -> OllamaCompatibleAPI.Outcome {
    guard method == "POST" else { return OllamaWire.json(client, status: 405, ["error": ["message": "System One accepts POST only."]]) }
    guard body.count <= SystemOneRequest.maximumBodyBytes else { return OllamaWire.json(client, status: 413, ["error": ["message": "System One requests must not exceed 40 MiB including inline images."]]) }
    do {
      let request = try SystemOneRequest(body: body)
      let result = try await answer(request, allowsModelLoad: allowsModelLoad)
      var outcome = OllamaWire.json(client, status: 200, result.json)
      outcome.model = request.model; outcome.completion = result.usage
      return outcome
    } catch {
      let oversized = error is SystemOneRequest.BodyTooLarge
      let status = oversized ? 413 : LocalModelServer.status(for: error)
      var details: [String: Any] = ["message": oversized ? "System One allows 64 KiB of text and fields, with at most 40 MiB including inline images." : LocalModelServer.message(for: error),
        "type": status == 400 || status == 404 || status == 413 ? "invalid_request_error" : status == 403 ? "permission_error" : "server_error"]
      if status == 404 { details["code"] = "model_not_found" }
      if let code = LocalModelServer.wireCode(for: error) { details["code"] = code }
      return OllamaWire.json(client, status: status, ["error": details],
        headers: status == 503 ? ["Retry-After": String(LocalModelServer.retryAfterSeconds(for: error))] : [:])
    }
  }
}
