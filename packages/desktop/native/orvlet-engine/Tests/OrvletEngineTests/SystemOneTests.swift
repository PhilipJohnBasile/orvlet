// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import Foundation
import Testing
@testable import OrvletEngine

private final class SystemOneFakeResponder: LocalModelResponding, @unchecked Sendable {
  let lock = NSLock()
  var requests: [LocalInferenceRequest] = []
  /// Log score per option text; unlisted options score -5.
  var scores: [String: Double] = [:]
  /// When set, every answer is this text (to check that a mismatch is refused).
  var forcedAnswer: String?
  var loaded = true
  var failAfter: Int?
  var failureCode: String?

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
    let count = lock.withLock { requests.append(request); return requests.count }
    if let failAfter, count > failAfter { throw CancellationError() }
    if let failureCode { throw CoreFailure(code: failureCode, message: "Temporary test failure") }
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


@Suite(.serialized) struct SystemOneTests {
  static let body = #"{"model":"loaded-model","state":{"ticket":"server failed"},"questions":{"label":{"type":"choice","instructions":"Classify","criteria":{"z":"last letter","a":null,"m":"middle"}},"urgent":{"type":"noul","instructions":"Urgent?"},"impact":{"type":"score","instructions":["Rate impact"],"criteria":["low","high"]}}}"#
  @Test func imageEnvelopeCountsAgainstTextBodyBound() throws {
    let data = visionTestImage(width: 4, height: 4, text: nil).base64EncodedString()
    var object = try #require(JSONSerialization.jsonObject(with: Data(Self.body.utf8)) as? [String: Any])
    object["state"] = ""
    object["images"] = [["url": "data:image/png;base64," + data, "detail": "low"]]
    let overhead = try JSONSerialization.data(withJSONObject: object, options: .withoutEscapingSlashes).count - data.utf8.count
    object["state"] = String(repeating: "x", count: SystemOneRequest.maximumTextBodyBytes - overhead)
    let exact = try JSONSerialization.data(withJSONObject: object, options: .withoutEscapingSlashes)
    #expect(exact.count - data.utf8.count == SystemOneRequest.maximumTextBodyBytes)
    #expect(try SystemOneRequest(body: exact).images.count == 1)
    object["state"] = (object["state"] as! String) + "x"
    let oversized = try JSONSerialization.data(withJSONObject: object, options: .withoutEscapingSlashes)
    #expect(throws: SystemOneRequest.BodyTooLarge.self) { try SystemOneRequest(body: oversized) }
  }

  @Test func explicitBatchContractValidationAndCapabilityRefusal() async throws {
    let text = Self.body.replacingOccurrences(of: "\"model\":", with: "\"scoring\":\"batched_candidate_logits\",\"model\":")
    let request = try SystemOneRequest(body: Data(text.utf8))
    #expect(request.batched)
    #expect(request.questions[0].instructions == "Classify")
    let prompt = SystemOneBatchPrompt.prompts(request)[0]
    #expect(prompt.hasPrefix("Decide each question using the supplied state."))
    #expect(prompt.contains("A: z — last letter\nB: a — a\nC: m — middle"))
    #expect(prompt.hasSuffix("</options>\nAnswer: "))
    #expect(SystemOneBatchPrompt.prefixLength([[1, 2, 3], [1, 2, 4]]) == 1)
    #expect(SystemOneBatchPrompt.prefixLength([[1, 2, 3], [1, 2, 3]]) == 1)
    #expect(SystemOneBatchPrompt.prefixLength([[1], [2]]) == 0)
    for value in ["\"unknown\"", "null", "false", "{}"] {
      let invalid = text.replacingOccurrences(of: "\"batched_candidate_logits\"", with: value)
      #expect(throws: (any Error).self) { _ = try SystemOneRequest(body: Data(invalid.utf8)) }
    }
    let fake = SystemOneFakeResponder()
    do { _ = try await SystemOneAPI(responder: fake).answer(request); Issue.record("Missing batch capability was accepted") }
    catch { #expect((error as? CoreFailure)?.code == "unavailable_capability") }
    #expect(fake.requests.isEmpty, "No sequential fallback or model generation")
  }
  @Test func candidateBudgetIsReservedRatherThanClamped() throws {
    #expect(try LocalAPIRequest.outputTokens(requested: 66, promptTokens: 447, contextTokens: 512) == 65)
    #expect(throws: (any Error).self) { try LocalAPIRequest.outputTokens(requested: 66, promptTokens: 447, contextTokens: 512, requiresFullContext: true) }
    #expect(try LocalAPIRequest.outputTokens(requested: 66, promptTokens: 446, contextTokens: 512, requiresFullContext: true) == 66)
  }
  @Test func strictBoundaryAndWireOrder() throws {
    let parsed = try SystemOneRequest(body: Data(Self.body.utf8))
    #expect(parsed.questions.map(\.name) == ["label", "urgent", "impact"])
    #expect(parsed.questions[0].keys == ["z", "a", "m"])
    #expect(parsed.questions[0].descriptions == ["last letter", "a", "middle"])
    for text in [Self.body.replacingOccurrences(of: "\"state\":", with: "\"stream\":false,\"state\":"),
      Self.body.replacingOccurrences(of: "\"urgent\":", with: "\"__proto__\":"),
      Self.body.replacingOccurrences(of: "\"z\":\"last letter\"", with: "\"a\":\"duplicate\""),
      Self.body.replacingOccurrences(of: "\"state\":{\"ticket\":\"server failed\"}", with: "\"state\":null"), "{invalid", String(repeating: " ", count: 65537)] {
      #expect(throws: (any Error).self) { _ = try SystemOneRequest(body: Data(text.utf8)) }
    }
  }
  @Test func probabilitiesConfidenceUsageAndIndependentQuestions() async throws {
    let fake = SystemOneFakeResponder()
    let request = try SystemOneRequest(body: Data(Self.body.utf8))
    let result = try await SystemOneAPI(responder: fake).answer(request, allowsModelLoad: false)
    let answers = try #require(result.json["answers"] as? [String: [String: Any]])
    let label = try #require(answers["label"])
    #expect(label["choice"] as? String == "z", "wire-first tie break")
    #expect(abs((label["confidence"] as? Double ?? -1)) < 1e-12)
    #expect(answers["urgent"]?["noul"] as? Double == 0.5)
    #expect(answers["impact"]?["score"] as? Double == 0.5)
    #expect(result.usage.promptTokens == 280 && result.usage.outputTokens == 21)
    #expect((result.json["orvlet"] as? [String: Any])?["generations"] as? Int == 7)
    #expect(fake.requests.allSatisfy { !$0.allowsModelLoad && $0.requiresFullContext })
    #expect(fake.requests[3].messages.map(\.content).joined().contains("server failed"))
    #expect(!fake.requests[3].messages.map(\.content).joined().contains("last letter"), "other answers and questions do not enter context")
    #expect(SystemOneAPI.confidence([1, 0]) == 1)
  }
  @Test func cancellationDoesNotReturnPartialAnswers() async throws {
    let fake = SystemOneFakeResponder(); fake.failAfter = 3
    let request = try SystemOneRequest(body: Data(Self.body.utf8))
    await #expect(throws: CancellationError.self) { try await SystemOneAPI(responder: fake).answer(request) }
    #expect(fake.requests.count == 4)
  }
  @Test func imageContextIsIdenticalForEveryQuestionAndCandidate() async throws {
    let url = "data:image/png;base64," + visionTestImage(width: 16, height: 16, text: nil).base64EncodedString()
    let body = Self.body.replacingOccurrences(of: "{\"model\":", with: "{\"images\":[" + (try TypedDecisionRequest.canonicalText(url)) + "],\"model\":")
    let request = try SystemOneRequest(body: Data(body.utf8))
    let fake = SystemOneFakeResponder()
    fake.scores = ["0": -0.1, "1": -2.4, "2": -4]
    let result = try await SystemOneAPI(responder: fake).answer(request)
    #expect(request.images.count == 1 && fake.requests.count == 7)
    #expect(fake.requests.allSatisfy { $0.messages[1].images == request.images && $0.requiresFullContext })
    #expect(fake.requests.allSatisfy { $0.messages[0].images.isEmpty && $0.messages[1].images[0].sourceWidth == 16 })
    let metadata = try #require(result.json["orvlet"] as? [String: Any])
    #expect(metadata["image_count"] as? Int == 1 && metadata["calibration"] as? String == "uncalibrated")
    #expect(request.questions[0].keys == ["z", "a", "m"])
    fake.requests = []; fake.failAfter = 1
    await #expect(throws: CancellationError.self) { try await SystemOneAPI(responder: fake).answer(request) }
  }
  @Test func invalidImageRequestsFailBeforeInference() async throws {
    let url = "data:image/png;base64," + visionTestImage(width: 16, height: 16, text: nil).base64EncodedString()
    for images in ["[]", "null", "[\"https://example.invalid/image.png\"]", "[\"data:image/png;base64,ZmFrZQ==\"]", "[" + Array(repeating: try TypedDecisionRequest.canonicalText(url), count: 17).joined(separator: ",") + "]"] {
      let body = Self.body.replacingOccurrences(of: "{\"model\":", with: "{\"images\":" + images + ",\"model\":")
      #expect(throws: (any Error).self) { _ = try SystemOneRequest(body: Data(body.utf8)) }
    }
    let batched = Self.body.replacingOccurrences(of: "{\"model\":", with: "{\"scoring\":\"batched_candidate_logits\",\"images\":[" + (try TypedDecisionRequest.canonicalText(url)) + "],\"model\":")
    #expect(throws: (any Error).self) { _ = try SystemOneRequest(body: Data(batched.utf8)) }
    let tooMuchText = Self.body.replacingOccurrences(of: "server failed", with: String(repeating: "x", count: 65536))
    #expect(throws: SystemOneRequest.BodyTooLarge.self) { _ = try SystemOneRequest(body: Data(tooMuchText.utf8)) }
  }
  @Test func authenticatedHTTPRouteAndValidationBeforeInference() async throws {
    let fake = SystemOneFakeResponder()
    let server = LocalModelServer(responder: fake, port: 0, accessToken: String(repeating: "7", count: 64))
    try server.start(); defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    let valid = try await http(port, "POST", path: "/v1/systemone", token: String(repeating: "7", count: 64), body: Data(Self.body.utf8), contentType: "application/json")
    #expect(valid.status == 200)
    let count = fake.requests.count
    let invalid = try await http(port, "POST", path: "/v1/systemone", token: String(repeating: "7", count: 64), body: Data(Self.body.replacingOccurrences(of: "\"impact\":", with: "\"constructor\":").utf8), contentType: "application/json")
    #expect(invalid.status == 400 && fake.requests.count == count)
    let noAuth = try await http(port, "POST", path: "/v1/systemone", token: "wrong", body: Data(Self.body.utf8), contentType: "application/json")
    #expect(noAuth.status == 401 && fake.requests.count == count)
    let oversized = try await http(port, "POST", path: "/v1/systemone", token: String(repeating: "7", count: 64), body: Data(repeating: 32, count: 65537), contentType: "application/json")
    #expect(oversized.status == 413 && fake.requests.count == count)
    fake.failureCode = "resource_pressure"
    var retryRequest = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/v1/systemone")!)
    retryRequest.httpMethod = "POST"; retryRequest.httpBody = Data(Self.body.utf8)
    retryRequest.setValue("Bearer " + String(repeating: "7", count: 64), forHTTPHeaderField: "Authorization")
    retryRequest.setValue("application/json", forHTTPHeaderField: "Content-Type")
    let session = freshSession(); defer { session.finishTasksAndInvalidate() }
    let (retryBody, response) = try await session.data(for: retryRequest)
    #expect((response as? HTTPURLResponse)?.statusCode == 503)
    #expect((response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Retry-After") == "30")
    #expect(String(decoding: retryBody, as: UTF8.self).contains("server_error"))
  }
}
