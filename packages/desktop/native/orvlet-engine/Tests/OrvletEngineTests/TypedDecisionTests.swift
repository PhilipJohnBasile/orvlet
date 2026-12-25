// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// A responder that answers a constrained decision generation with exactly the option its `const`
/// schema names, scored from a table, and records every request it saw.
private final class ScriptedDecisionResponder: LocalModelResponding, @unchecked Sendable {
  let lock = NSLock()
  var requests: [LocalInferenceRequest] = []
  /// Log score per option text; unlisted options score -5.
  var scores: [String: Double] = [:]
  /// When set, every answer is this text (to check that a mismatch is refused).
  var forcedAnswer: String?
  var loaded = true
  /// When set, every generation fails with this error (a cancelled turn, for example).
  var failure: Error?

  func modelIdentifiers() async -> [String] { loaded ? ["loaded-model"] : [] }
  func modelListing() async -> [LocalModelListing] {
    [.init(id: "loaded-model", loaded: loaded, format: "mlx", contextTokens: 4096)]
  }
  func complete(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalChatCompletion {
    throw CoreFailure(code: "unavailable_capability", message: "unused")
  }
  func stream(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalModelStream {
    throw CoreFailure(code: "unavailable_capability", message: "unused")
  }
  func stream(model: String, request: LocalInferenceRequest) async throws -> LocalModelStream {
    throw CoreFailure(code: "unavailable_capability", message: "unused")
  }

  func complete(model: String, request: LocalInferenceRequest) async throws -> LocalChatCompletion {
    lock.withLock { requests.append(request) }
    if let failure { throw failure }
    guard case .jsonSchema(let schema) = request.responseFormat,
      let object = try JSONSerialization.jsonObject(with: Data(schema.utf8)) as? [String: Any] else {
      throw CoreFailure(code: "provider_failure", message: "not a decision")
    }
    let text: String
    let option: String
    let answer = (object["properties"] as? [String: Any])?["answer"] as? [String: Any]
    if object["$defs"] == nil, let value = answer?["const"] {
      option = try TypedDecisionRequest.canonicalText(value)
      text = forcedAnswer ?? #"{"answer":"# + option + "}"
    } else {
      option = "sampled"
      text = forcedAnswer ?? #"{"answer":"free text"}"#
    }
    let score = scores[option] ?? -5
    var completion = LocalChatCompletion(text: text, promptTokens: 40, outputTokens: 3, cachedPromptTokens: 30)
    completion.logprobs = [
      .init(bytes: Array(#"{"answer":"#.utf8), logprob: -0.01, top: []),
      .init(bytes: Array(text.utf8.dropFirst(10)), logprob: score + 0.01, top: []),
    ]
    return completion
  }
}

@Suite(.serialized) struct TypedDecisionTests {
  static let token = String(repeating: "5", count: 64)

  private func request(_ object: [String: Any]) throws -> TypedDecisionRequest {
    try TypedDecisionRequest(body: try JSONSerialization.data(withJSONObject: object))
  }

  private func refused(_ object: [String: Any]) -> Bool {
    (try? request(object)) == nil
  }

  // MARK: Parsing and enumeration

  @Test func parsesTheOptionTypes() throws {
    let enumeration = try request(["question": "Spam?", "options": ["type": "enum", "values": ["spam", "ham"]]])
    #expect(enumeration.options == [#""spam""#, #""ham""#])
    #expect(enumeration.method == .exhaustive)
    #expect(try request(["question": "Q", "options": ["type": "boolean"]]).options == ["true", "false"])
    #expect(try request(["question": "Q", "options": ["type": "integer", "minimum": 1, "maximum": 5]]).options == ["1", "2", "3", "4", "5"])
    #expect(try request(["question": "Q", "options": ["type": "number", "minimum": 0, "maximum": 1, "step": 0.25]]).options
      == ["0", "0.25", "0.5", "0.75", "1"])
    #expect(try request(["question": "Q", "options": ["type": "number", "minimum": 0.1, "maximum": 0.3, "step": 0.1]]).options
      == ["0.1", "0.2", "0.3"])
  }

  @Test func fractionsAreWrittenTheWayAModelWritesThem() throws {
    #expect(String(decoding: try StructuredSchema.canonical(0.3), as: UTF8.self) == "0.3")
    #expect(String(decoding: try StructuredSchema.canonical(["b": 0.1, "a": [1, 2.5]] as [String: Any]), as: UTF8.self)
      == #"{"a":[1,2.5],"b":0.1}"#)
    #expect(String(decoding: try StructuredSchema.canonical(["b": 1, "a": "x"] as [String: Any]), as: UTF8.self) == #"{"a":"x","b":1}"#)
    let schema = try StructuredSchema(json: Data(#"{"enum":[0.1,0.3]}"#.utf8))
    #expect(schema.validate(text: "0.3"))
    #expect(schema.validate(text: "0.30"))
    #expect(!schema.validate(text: "0.2"))
    let matcher = StructuredOutputMatcher(schema: schema)
    #expect(matcher.advance(matcher.initial, bytes: Array("0.3".utf8)).map(matcher.canEnd) == true)
    #expect(matcher.advance(matcher.initial, bytes: Array("0.29999999999999999".utf8)) == nil)
  }

  @Test func refusesWhatItCannotHonor() {
    #expect(refused(["question": "Q", "options": ["type": "boolean"], "temperature": 0.2]))
    #expect(refused(["options": ["type": "boolean"]]))
    #expect(refused(["question": "", "options": ["type": "boolean"]]))
    #expect(refused(["question": "Q", "options": ["type": "enum", "values": ["only"]]]))
    #expect(refused(["question": "Q", "options": ["type": "enum", "values": ["a", "a"]]]))
    #expect(refused(["question": "Q", "options": ["type": "integer", "minimum": 0, "maximum": 64]]))
    #expect(refused(["question": "Q", "options": ["type": "integer", "minimum": 1.5, "maximum": 3]]))
    #expect(refused(["question": "Q", "options": ["type": "number", "minimum": 0, "maximum": 1, "step": 0]]))
    #expect(refused(["question": "Q", "options": ["type": "boolean", "values": [true]]]))
    #expect(refused(["question": "Q", "options": ["type": "maybe"]]))
    #expect(refused(["question": "Q", "options": ["type": "schema", "schema": ["type": "string", "pattern": "a+"]]]))
    #expect(refused(["question": "Q", "options": ["type": "schema", "schema": ["anyOf": [["$ref": "#"], ["type": "null"]]]]]))
  }

  @Test func enumeratesFiniteSchemas() throws {
    let object: [String: Any] = [
      "type": "object",
      "properties": ["label": ["$ref": "#/$defs/label"], "urgent": ["type": "boolean"]],
      "required": ["label", "urgent"], "additionalProperties": false,
      "$defs": ["label": ["enum": ["bug", "feature"]]],
    ]
    let decision = try request(["question": "Q", "options": ["type": "schema", "schema": object]])
    #expect(decision.method == .exhaustive)
    #expect(Set(decision.options) == [#"{"label":"bug","urgent":true}"#, #"{"label":"bug","urgent":false}"#,
      #"{"label":"feature","urgent":true}"#, #"{"label":"feature","urgent":false}"#])
    let bounded = try request(["question": "Q", "options": ["type": "schema",
      "schema": ["anyOf": [["type": "integer", "minimum": 1, "exclusiveMaximum": 4], ["type": "null"]]]]])
    #expect(bounded.options == ["1", "2", "3", "null"])
    // Candidates are filtered by the validator: an enum value of the wrong type is not an option.
    let filtered = try request(["question": "Q", "options": ["type": "schema", "schema": ["type": "string", "enum": ["a", 1, "b"]]]])
    #expect(filtered.options == [#""a""#, #""b""#])
  }

  @Test func samplesInfiniteSchemasWithDefinitionsAtTheRoot() throws {
    let schema: [String: Any] = ["type": "object", "properties": ["name": ["$ref": "#/$defs/name"]], "required": ["name"],
      "additionalProperties": false, "$defs": ["name": ["type": "string", "maxLength": 8]]]
    let decision = try request(["question": "Q", "options": ["type": "schema", "schema": schema]])
    #expect(decision.method == .sampled)
    #expect(decision.options.isEmpty)
    let wrapped = try #require(try JSONSerialization.jsonObject(with: Data(try decision.constraint(option: nil).utf8)) as? [String: Any])
    #expect(wrapped["$defs"] != nil)
    let answer = try #require((wrapped["properties"] as? [String: Any])?["answer"] as? [String: Any])
    #expect(answer["$defs"] == nil)
    let compiled = try StructuredSchema(json: Data(try decision.constraint(option: nil).utf8))
    #expect(compiled.validate(text: #"{"answer":{"name":"Ada"}}"#))
    #expect(!compiled.validate(text: #"{"answer":{"name":"far too long"}}"#))
  }

  @Test func everyOptionSeesTheSamePrompt() throws {
    let decision = try request(["question": "Is it spam?", "context": "Win money now", "system": "Be careful.",
      "options": ["type": "enum", "values": ["spam", "ham"]]])
    let first = try decision.inference(option: decision.options[0])
    let second = try decision.inference(option: decision.options[1])
    #expect(first.messages == second.messages)
    #expect(first.policyInstruction == nil)
    #expect(second.policyInstruction == nil)
    #expect(first.temperature == 0 && first.logprobs == 0)
    #expect(first.messages[0].content.hasPrefix("Be careful.\n\nDecide the question."))
    #expect(first.messages[0].content.contains(#""spam", "ham""#))
    #expect(first.messages[1].content == "Win money now\n\nIs it spam?")
    // Each generation is constrained to exactly its option.
    let schema = try StructuredSchema(json: Data(try decision.constraint(option: decision.options[0]).utf8))
    #expect(schema.validate(text: #"{"answer":"spam"}"#))
    #expect(!schema.validate(text: #"{"answer":"ham"}"#))
  }

  @Test func probabilitiesAndTies() throws {
    let probabilities = try #require(TypedDecisionMath.probabilities([log(0.2), log(0.6), -.infinity, log(0.2)]))
    #expect(abs(probabilities.reduce(0, +) - 1) < 1e-12)
    #expect(abs(probabilities[1] - 0.6) < 1e-12)
    #expect(probabilities[2] == 0)
    #expect(TypedDecisionMath.choice(probabilities) == 1)
    #expect(TypedDecisionMath.choice([0.5, 0.5]) == 0)
    #expect(TypedDecisionMath.probabilities([-.infinity, -.infinity]) == nil)
    // The opening `{"answer` is not part of the answer's score; the colon's token onwards is.
    let tokens: [(String, Double)] = [(#"{""#, -3), ("answer", -0.1), (#"":"#, -0.01), (" true", -0.5), ("}", -0.2)]
    let score = TypedDecisionMath.answerScore(tokens.map { LocalTokenLogprob(bytes: Array($0.0.utf8), logprob: $0.1, top: []) })
    #expect(abs(score - -0.71) < 1e-12)
  }

  // MARK: The route

  private func withServer(_ body: (ScriptedDecisionResponder, UInt16) async throws -> Void) async throws {
    let responder = ScriptedDecisionResponder()
    let server = LocalModelServer(responder: responder, port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    try await body(responder, UInt16(try #require(server.endpoint?.port)))
  }

  private func decide(_ port: UInt16, _ object: [String: Any], token: String? = TypedDecisionTests.token) async throws
    -> (status: Int, json: [String: Any]) {
    let reply = try await http(port, "POST", path: "/v1/decisions", token: token,
      body: try JSONSerialization.data(withJSONObject: object), contentType: "application/json")
    return (reply.status, (try? JSONSerialization.jsonObject(with: reply.body) as? [String: Any]) ?? [:])
  }

  @Test func routeChoosesTheMostProbableOption() async throws {
    try await withServer { responder, port in
      responder.scores = [#""spam""#: log(0.3), #""ham""#: log(0.1)]
      let reply = try await decide(port, ["question": "Spam?", "options": ["type": "enum", "values": ["ham", "spam"]]])
      #expect(reply.status == 200)
      #expect(reply.json["object"] as? String == "orvlet.decision")
      #expect(reply.json["model"] as? String == "loaded-model")
      #expect(reply.json["method"] as? String == "exhaustive")
      #expect(reply.json["choice"] as? String == "spam")
      let confidence = try #require(reply.json["confidence"] as? Double)
      #expect(abs(confidence - 0.75) < 1e-9)
      let options = try #require(reply.json["options"] as? [[String: Any]])
      #expect(options.map { $0["value"] as? String } == ["spam", "ham"])
      let usage = try #require(reply.json["usage"] as? [String: Any])
      #expect(usage["generations"] as? Int == 2)
      #expect(usage["prompt_tokens"] as? Int == 80)
      #expect(responder.requests.count == 2)
      #expect(responder.requests.allSatisfy { $0.temperature == 0 && $0.logprobs == 0 })
      #expect(responder.requests.allSatisfy { $0.messages == responder.requests[0].messages })
    }
  }

  @Test func routeReportsSampledConfidence() async throws {
    try await withServer { responder, port in
      responder.scores = ["sampled": log(0.5)]
      let reply = try await decide(port, ["question": "Name?", "options": ["type": "schema", "schema": ["type": "string"]]])
      #expect(reply.status == 200)
      #expect(reply.json["method"] as? String == "sampled")
      #expect(reply.json["choice"] as? String == "free text")
      #expect(abs((reply.json["confidence"] as? Double ?? 0) - 0.5) < 1e-9)
      #expect(reply.json["options"] == nil)
    }
  }

  // Row 2372: a cancelled decision is answered 499 `request_cancelled` (like the chat routes), never a 502 failure.
  @Test func cancelledDecisionsAnswerFourNineNine() async throws {
    try await withServer { responder, port in
      responder.failure = CancellationError()
      let reply = try await decide(port, ["question": "Q", "options": ["type": "boolean"]])
      #expect(reply.status == 499)
      let error = reply.json["error"] as? [String: Any]
      #expect(error?["code"] as? String == "request_cancelled")
      responder.failure = CoreFailure(code: "cancelled", message: "stopped")
      #expect(try await decide(port, ["question": "Q", "options": ["type": "boolean"]]).status == 499)
      responder.failure = CoreFailure(code: "provider_failure", message: "boom")
      #expect(try await decide(port, ["question": "Q", "options": ["type": "boolean"]]).status == 502)
    }
  }

  @Test func routeRefusals() async throws {
    try await withServer { responder, port in
      do { let value = try await decide(port, ["question": "Q", "options": ["type": "boolean"]], token: nil).status; #expect(value == 401) }
      do { let value = try await decide(port, ["question": "Q", "options": ["type": "boolean"], "stream": true]).status; #expect(value == 400) }
      do { let value = try await decide(port, ["question": "Q", "options": ["type": "boolean"], "model": "missing"]).status; #expect(value == 404) }
      responder.forcedAnswer = #"{"answer":"neither"}"#
      let mismatch = try await decide(port, ["question": "Q", "options": ["type": "enum", "values": ["a", "b"]]])
      #expect(mismatch.status == 502)
      responder.forcedAnswer = nil
      responder.loaded = false
      do { let value = try await decide(port, ["question": "Q", "options": ["type": "boolean"]]).status; #expect(value == 400) }
      let get = try await http(port, "GET", path: "/v1/decisions", token: Self.token)
      #expect(get.status == 405)
    }
  }
}
