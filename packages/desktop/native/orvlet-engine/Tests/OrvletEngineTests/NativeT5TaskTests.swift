// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation
import XCTest
@testable import OrvletEngine

private actor T5TaskFake: LocalQwenRerankResponding, LocalT5Generating {
  let result: NativeT5TaskResult
  private(set) var calls = 0
  init(_ result: NativeT5TaskResult) { self.result = result }
  func rerank(model: String, query: String, documents: [String], instruction: String?) async throws -> NativeQwenRerankResult {
    throw CoreFailure(code: "unavailable_capability", message: "Wrong task.")
  }
  func generateT5(_ request: NativeT5TaskRequest) async throws -> NativeT5TaskResult { calls += 1; return result }
}

private actor T5TaskTurns: EngineSpeechModelTurns {
  private(set) var began = 0
  private(set) var ended: [Bool] = []
  func beginSpeechModelTurn() async throws { began += 1 }
  func endSpeechModelTurn(counted: Bool) async { ended.append(counted) }
}

/// Pure validation and fake route/owner-failure tests. These do not execute a model.
final class NativeT5TaskTests: XCTestCase {
  func request() -> NativeT5TaskRequest { .init(model: "t5-task:/tmp/orvlet-test-checkpoint", text: "Translate this.") }
  func policy(_ values: [String: Any] = [:]) throws -> NativeT5TaskPolicy {
    let geometry = try HF2000T5Geometry(json: ["model_type": "t5", "architectures": ["T5ForConditionalGeneration"],
      "is_encoder_decoder": true, "vocab_size": 32128, "d_model": 8, "d_kv": 2,
      "d_ff": 16, "num_heads": 4, "num_layers": 1, "decoder_start_token_id": 0, "eos_token_id": 1, "pad_token_id": 0])
    return try .init(NativeT5GenerationPolicy.resolve(configuration: [:], generation: values,
      task: nil, geometry: geometry).policy)
  }
  func result(model: String? = nil, task: String? = nil, tokens: [Int] = [0, 31, 1],
    input: Int = 4, output: Int? = nil, eos: Bool = true, values: [String: Any] = [:]) throws -> NativeT5TaskResult {
    try .init(model: model ?? request().model, task: task, text: "A result.", tokenIDs: tokens,
      inputTokens: input, outputTokens: output ?? tokens.count - 1, stoppedByEOS: eos, policy: policy(values))
  }

  func testRequestRefusesUnsupportedFieldsAndInvalidInputBeforeDispatch() throws {
    let good: [String: Any] = ["model": request().model, "text": request().text]
    try NativeT5TaskRequest(object: good).validate()
    for patch: [String: Any] in [["model": "relative"], ["model": "t5-task:relative"],
      ["model": "t5-task:/tmp/bad\npath"], ["text": ""], ["text": "  \n"], ["text": false],
      ["text": String(repeating: "x", count: 32_769)], ["task": false], ["task": ""],
      ["task": "\n"], ["task": String(repeating: "x", count: 129)], ["stream": true],
      ["temperature": NSNull()], ["max_new_tokens": 10], ["text_pair": "second"]] {
      XCTAssertThrowsError(try NativeT5TaskRequest(object: good.merging(patch) { _, value in value }))
    }
    XCTAssertNil(try NativeT5TaskRequest(object: good.merging(["task": NSNull()]) { _, value in value }).task)
    XCTAssertEqual(try NativeT5TaskRequest(object: good.merging(["task": "translation_en_to_de"]) { _, value in value }).task, "translation_en_to_de")
  }

  func testResponseRequiresCorrelationCompleteTokensAndActualFinishReason() throws {
    try result().validate(for: request())
    try result(tokens: [0, 4, 5], eos: false, values: ["max_length": 3]).validate(for: request())
    for bad in [try result(model: "t5-task:/tmp/other"), try result(task: "summarization"),
      try result(tokens: [0, 31, 1], input: 513), try result(output: 10),
      try result(tokens: [3, 31, 1]), try result(tokens: [0, -1, 1]), try result(tokens: [0, 32128, 1]),
      try result(tokens: [0, 1, 31, 1]), try result(tokens: [0, 31, 1], eos: false),
      try result(tokens: [0, 31, 2]), try result(tokens: [0, 31, 2], eos: false),
      try result(tokens: [0, 1], values: ["min_length": 2])] {
      XCTAssertThrowsError(try bad.validate(for: request()))
    }
    let payload = try EngineUtilityAPI.t5Response(result(), request: request())
    XCTAssertEqual(payload["finish_reason"] as? String, "eos")
    XCTAssertEqual(payload["token_ids"] as? [Int], [0, 31, 1])
    XCTAssertTrue(payload["task"] is NSNull)
  }

  func testDefaultLengthResponseAccountsForTheDecoderStartSeparately() throws {
    let complete = try result(tokens: [0] + Array(repeating: 31, count: 20), eos: false)
    try complete.validate(for: request())
    let payload = try EngineUtilityAPI.t5Response(complete, request: request())
    XCTAssertEqual((payload["generation_policy"] as? [String: Any])?["max_length"] as? Int, 21)
    XCTAssertEqual((payload["usage"] as? [String: Any])?["output_tokens"] as? Int, 20)
    XCTAssertEqual(payload["finish_reason"] as? String, "length")
    XCTAssertThrowsError(try result(tokens: [0] + Array(repeating: 31, count: 19), eos: false).validate(for: request()))
    XCTAssertThrowsError(try result(tokens: [0] + Array(repeating: 31, count: 21), eos: false).validate(for: request()))
  }

  private func response(_ api: EngineUtilityAPI, patch: [String: Any] = [:]) async throws -> (Int, [String: Any]) {
    var sockets: [Int32] = [-1, -1]
    guard socketpair(AF_UNIX, SOCK_STREAM, 0, &sockets) == 0 else { throw CoreFailure(code: "test", message: "socketpair failed") }
    defer { close(sockets[0]); close(sockets[1]) }
    let object: [String: Any] = ["model": request().model, "text": request().text]
    let body = try JSONSerialization.data(withJSONObject: object.merging(patch) { _, value in value })
    let outcome = await api.serve(sockets[0], method: "POST", route: "/v1/seq2seq/generate", body: body)
    shutdown(sockets[0], SHUT_WR)
    var bytes = [UInt8](repeating: 0, count: 65_536)
    let count = read(sockets[1], &bytes, bytes.count)
    guard count > 0 else { throw CoreFailure(code: "test", message: "empty response") }
    let data = Data(bytes.prefix(count))
    guard let boundary = data.range(of: Data("\r\n\r\n".utf8)),
      let object = try JSONSerialization.jsonObject(with: data.suffix(from: boundary.upperBound)) as? [String: Any] else {
      throw CoreFailure(code: "test", message: "invalid JSON response")
    }
    return (outcome.status, object)
  }

  func testRouteUsesValidatedOriginalResponseAndOwnerScope() async throws {
    let fake = try T5TaskFake(result()), api = EngineUtilityAPI(tokens: nil, embeddings: nil, reranker: fake)
    let success = try await response(api)
    XCTAssertEqual(success.0, 200)
    XCTAssertEqual(success.1["object"] as? String, "seq2seq.generation")
    let denied = try await EngineCallerScope.$current.withValue("key:test") { try await response(api) }
    XCTAssertNotEqual(denied.0, 200)
    let calls = await fake.calls
    XCTAssertEqual(calls, 1)
    XCTAssertEqual(EngineUtilityAPI.route(for: "/v1/seq2seq/generate/"), "/v1/seq2seq/generate")
    XCTAssertTrue(EngineUtilityAPI.cancellableTextTaskRoutes.contains("/v1/seq2seq/generate"))
    XCTAssertFalse(EngineKeyTable.routes.contains { $0.path == "/v1/seq2seq/generate" })
  }

  func testRouteRefusesOptionsBeforeCallingTheResponder() async throws {
    let fake = try T5TaskFake(result()), api = EngineUtilityAPI(tokens: nil, embeddings: nil, reranker: fake)
    for patch: [String: Any] in [["task": 5], ["text": ""], ["temperature": NSNull()],
      ["stream": false], ["model": "t5-task:relative"]] {
      let reply = try await response(api, patch: patch)
      XCTAssertEqual(reply.0, 400)
    }
    let calls = await fake.calls
    XCTAssertEqual(calls, 0)
  }

  func testCancelWinsOverAValidLateResponseAndFinishedRequestsAreNotCanceled() async throws {
    let registry = EngineCancellationRegistry()
    let cancelled = try XCTUnwrap(registry.register("chatcmpl-t5-cancel", cancel: {}))
    XCTAssertTrue(registry.cancel(cancelled.id).cancelled)
    let late = try await response(.init(tokens: nil, embeddings: nil, reranker: T5TaskFake(result()), cancellation: cancelled))
    XCTAssertEqual(late.0, 499)
    XCTAssertNil(late.1["text"])
    registry.unregister(cancelled)
    let finished = try XCTUnwrap(registry.register("chatcmpl-t5-finish", cancel: {}))
    let success = try await response(.init(tokens: nil, embeddings: nil, reranker: T5TaskFake(result()), cancellation: finished))
    XCTAssertEqual(success.0, 200)
    XCTAssertFalse(registry.cancel(finished.id).cancelled)
    registry.unregister(finished)
    XCTAssertEqual(registry.activeCount, 0)
  }

  func testMissingCheckpointReleasesTheExistingTurnAndMemory() async throws {
    let turns = T5TaskTurns(), governor = EngineGovernor(observeSystem: false)
    let owner = NativeQwenReranker(governor: governor, turns: turns)
    let invalid = NativeT5TaskRequest(model: "t5-task:/tmp/missing-\(UUID().uuidString)", text: "test")
    do { _ = try await owner.generateT5(invalid); XCTFail("Missing original checkpoint must not load.") }
    catch { XCTAssertEqual((error as? CoreFailure)?.code, "invalid_input") }
    let began = await turns.began, ended = await turns.ended
    XCTAssertEqual(began, 1); XCTAssertEqual(ended, [false])
    XCTAssertEqual(governor.reservedBytes, 0)
    let queued = await owner.queuedRequestsForTesting()
    XCTAssertEqual(queued, 0)
  }

  func testAlreadyCanceledRequestDoesNotBeginAModelTurn() async throws {
    let turns = T5TaskTurns(), governor = EngineGovernor(observeSystem: false)
    let owner = NativeQwenReranker(governor: governor, turns: turns)
    let request = request()
    let work = Task {
      withUnsafeCurrentTask { $0?.cancel() }
      return try await owner.generateT5(request)
    }
    do { _ = try await work.value; XCTFail("Canceled request must not generate.") }
    catch { XCTAssertTrue(error is CancellationError) }
    let began = await turns.began
    XCTAssertEqual(began, 0); XCTAssertEqual(governor.reservedBytes, 0)
  }
}
