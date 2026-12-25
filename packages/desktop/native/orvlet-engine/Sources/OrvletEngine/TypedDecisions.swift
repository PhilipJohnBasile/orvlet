// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// `POST /v1/decisions` (specs/orvlet-engine-decisions.md): one option from a closed, typed set,
/// with a probability computed from token log-probabilities. Every answer comes out of constrained
/// generation and is checked again by the independent structured-output validator.
struct TypedDecisionRequest: Sendable, Equatable {
  enum Method: String, Sendable { case exhaustive, sampled }

  static let maximumOptions = 64
  static let maximumOptionBytes = 1024
  static let maximumQuestionBytes = 32 * 1024
  static let maximumContextBytes = 1024 * 1024
  static let maximumSystemBytes = 64 * 1024
  static let maximumSchemaBytes = 16 * 1024

  let model: String?
  let question: String
  let context: String?
  let system: String?
  /// Canonical JSON text of every option (exhaustive), in the client's order.
  let options: [String]
  /// The client's schema for a sampled decision, canonical JSON.
  let schema: String?
  /// What the instruction describes: the option list or the schema.
  let instruction: String

  var method: Method { options.isEmpty ? .sampled : .exhaustive }

  static func invalid(_ message: String) -> LocalAPIInputError { .invalid(message) }

  init(body: Data) throws {
    guard let object = try? JSONSerialization.jsonObject(with: body) as? [String: Any] else {
      throw Self.invalid("The request body must be a JSON object.")
    }
    let allowed: Set<String> = ["model", "question", "context", "system", "options"]
    for key in object.keys.sorted() where !allowed.contains(key) {
      throw Self.invalid("The field '\(key)' is not supported by /v1/decisions; it is refused rather than ignored.")
    }
    model = try Self.text(object["model"], name: "model", maximum: 2048, required: false)
    guard let question = try Self.text(object["question"], name: "question", maximum: Self.maximumQuestionBytes, required: true) else {
      throw Self.invalid("question is required.")
    }
    self.question = question
    context = try Self.text(object["context"], name: "context", maximum: Self.maximumContextBytes, required: false)
    system = try Self.text(object["system"], name: "system", maximum: Self.maximumSystemBytes, required: false)
    guard let spec = object["options"] as? [String: Any], let type = spec["type"] as? String else {
      throw Self.invalid("options must be an object with a type: enum, boolean, integer, number or schema.")
    }
    func only(_ keys: Set<String>) throws {
      for key in spec.keys.sorted() where !keys.contains(key) {
        throw Self.invalid("options.\(key) is not supported for type \(type).")
      }
    }
    var values: [Any] = []
    var schemaText: String?
    switch type {
    case "enum":
      try only(["type", "values"])
      guard let list = spec["values"] as? [Any] else { throw Self.invalid("options.values must be an array.") }
      values = list
    case "boolean":
      try only(["type"])
      values = [true, false]
    case "integer":
      try only(["type", "minimum", "maximum"])
      let low = try Self.integer(spec["minimum"], name: "options.minimum")
      let high = try Self.integer(spec["maximum"], name: "options.maximum")
      guard low < high, high - low < Int64(Self.maximumOptions) else {
        throw Self.invalid("An integer range must hold 2 to \(Self.maximumOptions) values.")
      }
      values = (low...high).map { NSNumber(value: $0) }
    case "number":
      try only(["type", "minimum", "maximum", "step"])
      values = try Self.steps(minimum: spec["minimum"], maximum: spec["maximum"], step: spec["step"])
    case "schema":
      try only(["type", "schema"])
      guard let schema = spec["schema"] as? [String: Any] else { throw Self.invalid("options.schema must be a JSON Schema object.") }
      let data = try Self.canonical(schema)
      guard data.count <= Self.maximumSchemaBytes else {
        throw Self.invalid("options.schema is larger than \(Self.maximumSchemaBytes / 1024) KiB.")
      }
      guard !Self.hasRootReference(schema) else {
        throw Self.invalid("options.schema refers to its own root (\"$ref\": \"#\"), which a decision cannot nest under \"answer\".")
      }
      let compiled: StructuredSchema
      do { compiled = try StructuredSchema(json: data) } catch { throw Self.invalid(LocalModelServer.message(for: error)) }
      if let finite = TypedDecisionEnumerator(root: schema).values(schema) {
        values = finite.filter { value in
          (try? Self.canonicalText(value)).map { compiled.validate(text: $0) } ?? false
        }
        guard !values.isEmpty else { throw Self.invalid("options.schema accepts no value.") }
      } else {
        schemaText = String(decoding: data, as: UTF8.self)
      }
    default:
      throw Self.invalid("options.type must be enum, boolean, integer, number or schema.")
    }
    var seen = Set<String>(), texts: [String] = []
    for value in values {
      let text = try Self.canonicalText(value)
      guard text.utf8.count <= Self.maximumOptionBytes else {
        throw Self.invalid("Each option must be at most \(Self.maximumOptionBytes) bytes of JSON.")
      }
      guard seen.insert(text).inserted else { throw Self.invalid("The options must be distinct; \(text) appears twice.") }
      texts.append(text)
    }
    if schemaText == nil {
      guard texts.count >= (type == "schema" ? 1 : 2), texts.count <= Self.maximumOptions else {
        throw Self.invalid("A decision needs 2 to \(Self.maximumOptions) options.")
      }
    }
    options = texts
    schema = schemaText
    if let schemaText {
      instruction = "Decide the question. Answer only with a JSON object {\"answer\": X} where X is a JSON value that matches this JSON Schema: \(schemaText)"
    } else {
      instruction = "Decide the question. Answer only with a JSON object {\"answer\": X} where X is exactly one of these JSON values: "
        + texts.joined(separator: ", ")
    }
  }

  /// The conversation every generation of this decision sees; identical for every option.
  var messages: [LocalChatMessage] {
    let systemText = [system, instruction].compactMap { $0 }.joined(separator: "\n\n")
    let userText = [context, question].compactMap { $0 }.joined(separator: "\n\n")
    return [.init(role: .system, content: systemText), .init(role: .user, content: userText)]
  }

  /// The schema one generation is constrained by: exactly `{"answer": option}`, or the client's
  /// schema under `answer` (its definitions moved to the root, where its references point).
  ///
  /// Objects are described key by key rather than as one `const`, so the model keeps the
  /// whitespace it prefers between JSON tokens: forced compact JSON (`{"answer":5}`) is off the
  /// model's distribution (models write `"answer": 5`, and a value right after a colon is a rarer
  /// token), which made both test models answer easy questions wrongly with high confidence.
  func constraint(option: String?) throws -> String {
    if let option {
      let value = try JSONSerialization.jsonObject(with: Data(option.utf8), options: [.fragmentsAllowed])
      return try Self.canonicalText(Self.exactly(["answer": value]))
    }
    guard let schema, var client = try JSONSerialization.jsonObject(with: Data(schema.utf8)) as? [String: Any] else {
      throw CoreFailure(code: "invalid_input", message: "The decision has no schema.")
    }
    var wrapper: [String: Any] = ["type": "object", "required": ["answer"], "additionalProperties": false]
    for key in ["$defs", "definitions"] {
      if let definitions = client.removeValue(forKey: key) { wrapper[key] = definitions }
    }
    wrapper["properties"] = ["answer": client]
    return try Self.canonicalText(wrapper)
  }

  /// One constrained, greedy generation with log-probabilities.
  func inference(option: String?) throws -> LocalInferenceRequest {
    let constraint = try constraint(option: option)
    var request = LocalInferenceRequest(messages: messages, tools: [], toolChoice: .none, parallelTools: false,
      maxTokens: option.map { min(2048, 64 + $0.utf8.count) } ?? 1024, temperature: 0)
    request.responseFormat = .jsonSchema(schema: constraint)
    // The decision's own instruction (all options) stays the only one, so every option's
    // generation sees the same prompt and the option being scored is never named on its own.
    request.formatInstruction = ""
    request.logprobs = 0
    return request
  }

  /// A schema that accepts exactly `value`: objects key by key (all required, nothing else),
  /// every other value as a `const`.
  static func exactly(_ value: Any) -> [String: Any] {
    guard let object = value as? [String: Any] else { return ["const": value] }
    return ["type": "object", "properties": object.mapValues { exactly($0) }, "required": object.keys.sorted(),
      "additionalProperties": false]
  }

  // MARK: Parsing helpers

  static func text(_ value: Any?, name: String, maximum: Int, required: Bool) throws -> String? {
    guard let value, !(value is NSNull) else {
      if required { throw invalid("\(name) is required.") }
      return nil
    }
    guard let text = value as? String else { throw invalid("\(name) must be a string.") }
    guard !text.isEmpty || !required else { throw invalid("\(name) must not be empty.") }
    guard text.utf8.count <= maximum else { throw invalid("\(name) is longer than \(maximum) bytes.") }
    return text.isEmpty ? nil : text
  }

  static func number(_ value: Any?) -> NSNumber? {
    guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(), number.doubleValue.isFinite else { return nil }
    return number
  }

  static func integer(_ value: Any?, name: String) throws -> Int64 {
    guard let number = number(value), number.doubleValue == number.doubleValue.rounded(),
      abs(number.doubleValue) <= Double(StructuredSchema.integerLimit) else {
      throw invalid("\(name) must be an integer within ±2^53.")
    }
    return number.int64Value
  }

  static func steps(minimum: Any?, maximum: Any?, step: Any?) throws -> [Any] {
    guard let low = number(minimum)?.doubleValue, let high = number(maximum)?.doubleValue, let size = number(step)?.doubleValue,
      size > 0, low < high else {
      throw invalid("A number range needs a minimum below its maximum and a step above 0.")
    }
    let decimals = min(6, Self.decimals(of: size))
    let scale = pow(10, Double(decimals))
    let count = Int(((high - low) / size + 1e-9).rounded(.down)) + 1
    guard (2...maximumOptions).contains(count) else {
      throw invalid("A number range must hold 2 to \(maximumOptions) values.")
    }
    return (0..<count).map { index in
      let value = ((low + Double(index) * size) * scale).rounded() / scale
      return value == value.rounded() && abs(value) < 1e15 ? NSNumber(value: Int64(value)) : NSNumber(value: value)
    }
  }

  /// Decimal places of a step as written in its shortest representation (0.25 → 2).
  static func decimals(of value: Double) -> Int {
    let text = "\(value)"
    if let exponent = text.range(of: "e-") {
      let mantissa = text[..<exponent.lowerBound]
      let fraction = mantissa.split(separator: ".").dropFirst().first?.count ?? 0
      return fraction + (Int(text[exponent.upperBound...]) ?? 0)
    }
    guard let dot = text.firstIndex(of: ".") else { return 0 }
    let fraction = text[text.index(after: dot)...]
    return fraction == "0" ? 0 : fraction.count
  }

  static func canonical(_ value: Any) throws -> Data {
    guard JSONSerialization.isValidJSONObject([value]) else { throw invalid("An option is not a JSON value.") }
    return try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys, .withoutEscapingSlashes, .fragmentsAllowed])
  }

  /// The structured-output generator's encoding, so an option's text is exactly what its
  /// constrained generation writes (fractions in shortest form: `0.3`).
  static func canonicalText(_ value: Any) throws -> String {
    guard JSONSerialization.isValidJSONObject([value]) else { throw invalid("An option is not a JSON value.") }
    return String(decoding: try StructuredSchema.canonical(value), as: UTF8.self)
  }

  static func hasRootReference(_ value: Any) -> Bool {
    if let object = value as? [String: Any] {
      if object["$ref"] as? String == "#" { return true }
      return object.values.contains { hasRootReference($0) }
    }
    if let array = value as? [Any] { return array.contains { hasRootReference($0) } }
    return false
  }
}

/// The values a schema accepts, when they are finite and at most 64 (before validation, which the
/// caller applies). nil means "infinite or too many": the decision is then sampled.
struct TypedDecisionEnumerator {
  let root: [String: Any]
  var limit = TypedDecisionRequest.maximumOptions

  func values(_ schema: Any, depth: Int = 0) -> [Any]? {
    guard depth <= 16 else { return nil }
    if let flag = schema as? Bool { return flag ? nil : [] }
    guard let object = schema as? [String: Any] else { return nil }
    if let constant = object["const"] { return [constant] }
    if let list = object["enum"] as? [Any] { return list.count <= limit ? list : nil }
    if let reference = object["$ref"] as? String {
      return resolve(reference).flatMap { values($0, depth: depth + 1) }
    }
    if let all = object["allOf"] as? [Any] {
      return all.count == 1 ? values(all[0], depth: depth + 1) : nil
    }
    if let any = object["anyOf"] as? [Any] {
      var result: [Any] = [], seen = Set<String>()
      for option in any {
        guard let found = values(option, depth: depth + 1) else { return nil }
        for value in found {
          guard let key = try? TypedDecisionRequest.canonicalText(value) else { return nil }
          if seen.insert(key).inserted { result.append(value) }
        }
        guard result.count <= limit else { return nil }
      }
      return result
    }
    let types: [String]
    if let type = object["type"] as? String { types = [type] }
    else if let list = object["type"] as? [String] { types = list }
    else { return nil }
    var result: [Any] = []
    for type in types {
      guard let found = values(of: type, object, depth: depth) else { return nil }
      result += found
      guard result.count <= limit else { return nil }
    }
    return result
  }

  private func values(of type: String, _ object: [String: Any], depth: Int) -> [Any]? {
    switch type {
    case "boolean": return [true, false]
    case "null": return [NSNull()]
    case "integer":
      var low = TypedDecisionRequest.number(object["minimum"]).map { Int64($0.doubleValue.rounded(.up)) }
      var high = TypedDecisionRequest.number(object["maximum"]).map { Int64($0.doubleValue.rounded(.down)) }
      if let exclusive = TypedDecisionRequest.number(object["exclusiveMinimum"]) {
        low = max(low ?? .min, Int64(exclusive.doubleValue.rounded(.down)) + 1)
      }
      if let exclusive = TypedDecisionRequest.number(object["exclusiveMaximum"]) {
        high = min(high ?? .max, Int64(exclusive.doubleValue.rounded(.up)) - 1)
      }
      guard let low, let high, abs(low) <= StructuredSchema.integerLimit, abs(high) <= StructuredSchema.integerLimit else { return nil }
      guard low <= high else { return [] }
      guard high - low < Int64(limit) else { return nil }
      return (low...high).map { NSNumber(value: $0) }
    case "object":
      guard let properties = object["properties"] as? [String: Any], object["additionalProperties"] as? Bool == false,
        let required = object["required"] as? [String], Set(required) == Set(properties.keys) else { return nil }
      var combinations: [[String: Any]] = [[:]]
      for name in properties.keys.sorted() {
        guard let choices = values(properties[name]!, depth: depth + 1), !choices.isEmpty,
          combinations.count * choices.count <= limit else { return nil }
        combinations = combinations.flatMap { partial in
          choices.map { choice in var next = partial; next[name] = choice; return next }
        }
      }
      return combinations
    default:
      return nil
    }
  }

  private func resolve(_ reference: String) -> Any? {
    for prefix in ["#/$defs/", "#/definitions/"] where reference.hasPrefix(prefix) {
      let container = prefix == "#/$defs/" ? "$defs" : "definitions"
      let name = String(reference.dropFirst(prefix.count))
      return (root[container] as? [String: Any])?[name]
    }
    return nil
  }
}

/// A decision's arithmetic: scores to probabilities, ties to the first listed option.
enum TypedDecisionMath {
  /// The log-probability of the answer: the tokens from the one that completes `"answer":` to the
  /// end. The opening `{"answer":` is the same for every option (it cancels in an exhaustive
  /// decision) and says nothing about the answer; counting it made a sampled confidence mostly a
  /// measure of how much the model wanted to open with something else (a code fence, say).
  static func answerScore(_ logprobs: [LocalTokenLogprob]) -> Double {
    let bytes = logprobs.flatMap(\.bytes)
    let key = Array(#""answer""#.utf8)
    var start = 0
    if let keyEnd = firstIndex(of: key, in: bytes).map({ $0 + key.count }),
      let colon = bytes[keyEnd...].firstIndex(where: { $0 == UInt8(ascii: ":") }) {
      var offset = 0
      for (index, entry) in logprobs.enumerated() {
        offset += entry.bytes.count
        if offset > colon { start = index; break }
      }
    }
    return logprobs[start...].reduce(0) { $0 + $1.logprob }
  }

  private static func firstIndex(of needle: [UInt8], in haystack: [UInt8]) -> Int? {
    guard needle.count <= haystack.count else { return nil }
    for index in 0...(haystack.count - needle.count) where Array(haystack[index..<(index + needle.count)]) == needle { return index }
    return nil
  }

  /// Softmax of log scores; -infinity is probability zero. nil when every score is -infinity.
  static func probabilities(_ scores: [Double]) -> [Double]? {
    guard let best = scores.filter(\.isFinite).max() else { return nil }
    let weights = scores.map { $0.isFinite ? exp($0 - best) : 0 }
    let total = weights.reduce(0, +)
    return weights.map { $0 / total }
  }

  /// The index of the most probable option; the first on a tie.
  static func choice(_ probabilities: [Double]) -> Int {
    var best = 0
    for index in probabilities.indices where probabilities[index] > probabilities[best] { best = index }
    return best
  }
}

/// Serves `/v1/decisions` on the loopback API. Writes its own reply, like the Ollama routes.
struct TypedDecisionAPI {
  static let route = "/v1/decisions"
  let responder: any LocalModelResponding

  static func matches(_ path: String) -> Bool { path == route || path == route + "/" }

  func serve(_ client: Int32, method: String, body: Data) async -> OllamaCompatibleAPI.Outcome {
    guard method == "POST" else {
      return OllamaWire.json(client, status: 405, ["error": ["message": "\(method) is not allowed on \(Self.route).", "type": "invalid_request_error"]])
    }
    do {
      let request = try TypedDecisionRequest(body: body)
      let model = try await resolveModel(request.model)
      let result = try await decide(request, model: model)
      var outcome = OllamaWire.json(client, status: 200, result.json)
      outcome.model = model
      outcome.completion = result.usage
      return outcome
    } catch {
      // A client that went away (or a cancelled turn) is a cancellation, recorded and answered like the chat routes: 499 `request_cancelled`.
      if error is CancellationError || Task.isCancelled || (error as? CoreFailure)?.code == "cancelled" {
        var cancelled = OllamaWire.json(client, status: 499, ["error": ["type": "request_cancelled", "code": "request_cancelled", "message": "The request was cancelled."]])
        cancelled.result = .cancelled
        return cancelled
      }
      let status = LocalModelServer.status(for: error)
      var details: [String: Any] = ["message": LocalModelServer.message(for: error),
        "type": status == 400 || status == 404 ? "invalid_request_error" : status == 403 ? "permission_error" : "server_error"]
      if status == 404 { details["code"] = "model_not_found" }
      if let code = LocalModelServer.wireCode(for: error) { details["code"] = code }
      return OllamaWire.json(client, status: status, ["error": details],
        headers: status == 503 ? ["Retry-After": String(LocalModelServer.retryAfterSeconds(for: error))] : [:])
    }
  }

  struct Result {
    let json: [String: Any]
    let usage: LocalChatCompletion
  }

  func resolveModel(_ named: String?) async throws -> String {
    let listing = await responder.modelListing()
    if let named {
      guard listing.contains(where: { $0.id == named }) else {
        throw CoreFailure(code: "model_not_found", message: "This endpoint does not serve '\(named)'. It serves: \(LocalModelServer.names(listing)).")
      }
      return named
    }
    if let loaded = listing.first(where: \.loaded) { return loaded.id }
    throw LocalAPIInputError.invalid(listing.isEmpty
      ? "No model is loaded in the Orvlet Engine and none is available. Add an MLX or GGUF chat model, then retry."
      : "No model is loaded in the Orvlet Engine, so name one: GET /v1/models lists the models on this Mac.")
  }

  func decide(_ request: TypedDecisionRequest, model: String, allowsModelLoad: Bool = true, requiresFullContext: Bool = false,
    images: [LocalImageInput] = []) async throws -> Result {
    var prompt = 0, output = 0, cached = 0, generations = 0
    func generate(_ option: String?) async throws -> (text: String, score: Double) {
      try Task.checkCancellation()
      var inference = try request.inference(option: option)
      inference.allowsModelLoad = allowsModelLoad
      inference.requiresFullContext = requiresFullContext
      // Native System One validates these once; every candidate receives the same prepared context.
      if !images.isEmpty { inference.messages[1].images = images }
      let completion = try await responder.complete(model: model, request: inference)
      try Task.checkCancellation()
      prompt += completion.promptTokens; output += completion.outputTokens; cached += completion.cachedPromptTokens
      generations += 1
      guard completion.finishReason == "stop" else {
        throw CoreFailure(code: "provider_failure", message: "The decision's answer did not fit in \(inference.maxTokens ?? 0) tokens.")
      }
      guard let schema = try? StructuredSchema(json: Data(try request.constraint(option: option).utf8)),
        schema.validate(text: completion.text) else {
        throw CoreFailure(code: "provider_failure", message: "The model's answer does not match the decision's options.")
      }
      guard let logprobs = completion.logprobs, !logprobs.isEmpty else {
        throw CoreFailure(code: "provider_failure", message: "The model did not report log-probabilities for the decision.")
      }
      return (completion.text, TypedDecisionMath.answerScore(logprobs))
    }
    var json: [String: Any] = ["object": "orvlet.decision", "model": model, "method": request.method.rawValue,
      "id": "dec_" + UUID().uuidString.replacingOccurrences(of: "-", with: "").prefix(24)]
    switch request.method {
    case .exhaustive:
      var scores: [Double] = []
      for option in request.options { scores.append(try await generate(option).score) }
      guard let probabilities = TypedDecisionMath.probabilities(scores) else {
        throw CoreFailure(code: "provider_failure", message: "The model gave every option a probability of zero.")
      }
      let values = try request.options.map { try JSONSerialization.jsonObject(with: Data($0.utf8), options: [.fragmentsAllowed]) }
      let chosen = TypedDecisionMath.choice(probabilities)
      json["choice"] = values[chosen]
      json["confidence"] = probabilities[chosen]
      json["options"] = request.options.indices
        .sorted { probabilities[$0] != probabilities[$1] ? probabilities[$0] > probabilities[$1] : $0 < $1 }
        .map { ["value": values[$0], "probability": probabilities[$0], "logprob": LocalTokenLogprob.finite(scores[$0])] as [String: Any] }
    case .sampled:
      let answer = try await generate(nil)
      guard let object = try JSONSerialization.jsonObject(with: Data(answer.text.utf8)) as? [String: Any],
        let value = object["answer"] else {
        throw CoreFailure(code: "provider_failure", message: "The model's answer has no \"answer\" field.")
      }
      json["choice"] = value
      json["confidence"] = exp(answer.score)
      json["logprob"] = LocalTokenLogprob.finite(answer.score)
    }
    json["usage"] = ["prompt_tokens": prompt, "completion_tokens": output, "cached_tokens": cached, "generations": generations]
    return Result(json: json, usage: LocalChatCompletion(text: "", promptTokens: prompt, outputTokens: output, cachedPromptTokens: cached))
  }
}
