// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import Foundation
import XCTest
@testable import OrvletEngine
final class NativeQualificationTokenIDsTests: XCTestCase {
  func testLiteralOrderMultiplicityAndVocabularyIdentityRetained() {
    let value = NativeQualificationTokenIDs()
    for id in [17, 17, 2048, 3] { value.append(id) }
    XCTAssertEqual(value.completed(outputTokens: 4), [17, 17, 2048, 3])
    XCTAssertNotEqual(value.completed(outputTokens: 4), [17, 2048, 17, 3])
  }
  func testAbsentOrCountMismatchDoesNotQualify() {
    let value = NativeQualificationTokenIDs()
    XCTAssertNil(value.completed(outputTokens: 0))
    XCTAssertNil(value.completed(outputTokens: 1))
    value.append(9)
    XCTAssertNil(value.completed(outputTokens: 2))
  }
  func testInvalidIntegerPermanentlyRefusesPartialReceipt() {
    for id in [-1, Int(Int32.max) + 1] {
      let value = NativeQualificationTokenIDs(); value.append(4); value.append(id); value.append(5)
      XCTAssertNil(value.completed(outputTokens: 2))
    }
  }
  func testOverflowCannotReturnTruncatedPrefix() {
    let value = NativeQualificationTokenIDs()
    for id in 0...NativeQualificationTokenIDs.maximumCount { value.append(id) }
    XCTAssertNil(value.completed(outputTokens: NativeQualificationTokenIDs.maximumCount))
  }
  func testSnapshotHasValueSemantics() {
    let value = NativeQualificationTokenIDs(); value.append(7)
    var snapshot = value.completed(outputTokens: 1)!
    snapshot[0] = 8
    XCTAssertEqual(value.completed(outputTokens: 1), [7])
  }
  func testDefaultBenchmarkDoesNotCaptureAndFollowupFlagRefuses() throws {
    var settings = EngineBenchmark.Settings()
    XCTAssertFalse(settings.qualificationTokenIDs)
    settings.qualificationTokenIDs = true; settings.followUp = true
    XCTAssertThrowsError(try settings.validated())
  }
  func testControlOptInRequiresAnActualBooleanAndIsAbsentByDefault() throws {
    let plain = try EngineControl.parseRequest(Data(#"{"type":"request","id":"1","method":"benchmark"}"#.utf8))
    XCTAssertNil(plain.params?.qualificationTokenIDs)
    let requested = try EngineControl.parseRequest(Data(#"{"type":"request","id":"2","method":"benchmark","params":{"qualificationTokenIDs":true}}"#.utf8))
    XCTAssertEqual(requested.params?.qualificationTokenIDs, true)
    XCTAssertThrowsError(try EngineControl.parseRequest(Data(#"{"type":"request","id":"3","method":"benchmark","params":{"qualificationTokenIDs":"true"}}"#.utf8)))
  }
  func testHTTPInputCannotOptIntoInternalTokenCapture() throws {
    for anthropic in [false, true] {
      let data = Data(#"{"model":"fixture-model","messages":[{"role":"user","content":"hi"}],"max_tokens":4,"qualificationTokenIDs":true}"#.utf8)
      XCTAssertFalse(try LocalAPIRequest(body: data, anthropic: anthropic).inference.qualificationTokenIDsRequested)
    }
  }
  func testBenchmarkEncodingOmitsDefaultAndRoundTripsExplicitLiteralIDs() throws {
    var run = EngineBenchmark.Run(promptTokens: 3, cachedTokens: 0, outputTokens: 2,
      timeToFirstTokenMs: 1, promptTokensPerSecond: 3, generationTokensPerSecond: 2, durationMs: 2)
    let ordinary = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(run)) as? [String: Any])
    XCTAssertNil(ordinary["qualificationTokenIDs"])
    XCTAssertNil(ordinary["tokenIdentityScope"])
    XCTAssertNil(ordinary["tokenIdentityFinishReason"])
    run.qualificationTokenIDs = [17, 17]
    run.tokenIdentityScope = "emitted_nonterminal_token_ids"
    run.tokenIdentityFinishReason = "length"
    XCTAssertEqual(try JSONDecoder().decode(EngineBenchmark.Run.self, from: JSONEncoder().encode(run)), run)
  }
  func testOrdinaryHTTPAndSSEDoNotSerializeInternalTokenIDs() async throws {
    let token = String(repeating: "a", count: 64)
    let server = LocalModelServer(responder: QualificationHTTPResponder(), port: 0, accessToken: token)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try XCTUnwrap(server.endpoint?.port))
    for path in ["/v1/chat/completions", "/v1/messages"] {
      for streaming in [false, true] {
        let object: [String: Any] = ["model": "fixture-model", "messages": [["role": "user", "content": "hi"]],
          "max_tokens": 4, "stream": streaming, "qualificationTokenIDs": true]
        let reply = try await http(port, "POST", path: path, token: token,
          body: JSONSerialization.data(withJSONObject: object), contentType: "application/json")
        XCTAssertEqual(reply.status, 200)
        let body = String(decoding: reply.body, as: UTF8.self)
        XCTAssertTrue(body.contains("ok"))
        XCTAssertFalse(body.contains("qualificationTokenIDs"))
        XCTAssertFalse(body.contains("tokenIdentity"))
        XCTAssertFalse(body.contains("555557"))
        XCTAssertFalse(body.contains("555559"))
      }
    }
  }
}

/// Deliberately carries internal IDs to exercise actual HTTP/SSE omission without a model.
private struct QualificationHTTPResponder: LocalModelResponding {
  func modelIdentifiers() async -> [String] { ["fixture-model"] }
  func value() -> LocalChatCompletion {
    var value = LocalChatCompletion(text: "ok", promptTokens: 3, outputTokens: 2)
    value.qualificationTokenIDs = [555557, 555559]
    return value
  }
  func complete(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalChatCompletion { value() }
  func complete(model: String, request: LocalInferenceRequest) async throws -> LocalChatCompletion {
    guard !request.qualificationTokenIDsRequested else { throw CoreFailure(code: "provider_failure", message: "HTTP must not enable token capture.") }
    return value()
  }
  func stream(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalModelStream {
    let value = value()
    let events = AsyncThrowingStream<LocalModelStreamEvent, Error> { continuation in
      continuation.yield(.text("ok")); continuation.yield(.completion(value)); continuation.finish()
    }
    return LocalModelStream(events: events, cancel: {}, wait: {})
  }
  func stream(model: String, request: LocalInferenceRequest) async throws -> LocalModelStream {
    guard !request.qualificationTokenIDsRequested else { throw CoreFailure(code: "provider_failure", message: "HTTP must not enable token capture.") }
    return try await stream(model: model, messages: request.messages, maxTokens: request.maxTokens, temperature: request.temperature)
  }
}
