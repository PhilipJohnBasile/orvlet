// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import Testing
@testable import OrvletInferenceFFI

/// The versioned C ABI of the in-process inference library (specs/orvlet-engine-ffi-v153-row1220.md),
/// called the way a C client calls it. Tests without a model use an empty home. The real-model test
/// runs only when `ORVLET_ENGINE_TEST_MODEL_HOME` names a home whose Hugging Face cache holds
/// `mlx-community/Qwen3-0.6B-4bit`; otherwise it says it skipped.
@Suite(.serialized) struct OrvletInferenceFFITests {
  init() { FFIMetalLibraryAnchor.register }

  @Test func abiVersionIsCheckedBeforeAnythingIsCreated() throws {
    #expect(orvlet_inference_abi_version() == 1)
    let live = orvlet_inference_live_handles()
    let (handle, error) = create(abi: 2, #"{"homeDirectory":"/nonexistent"}"#)
    #expect(handle == 0)
    #expect(error?["code"] as? String == "abi_mismatch")
    #expect(orvlet_inference_live_handles() == live)
  }

  @Test func invalidConfigurationIsRefused() throws {
    #expect(create(#"{"homeDirectory":"/tmp","token":"x"}"#).error?["code"] as? String == "invalid_input")
    #expect(create("not json").error?["code"] as? String == "invalid_input")
    #expect(create(#"{"homeDirectory":"relative/path"}"#).error?["code"] as? String == "invalid_configuration")
    #expect(create(#"{"idleUnloadSeconds":-1}"#).error?["code"] as? String == "invalid_configuration")
    var error: UnsafeMutablePointer<CChar>?
    #expect(orvlet_inference_create(orvletInferenceABIVersion, nil, &error) == 0)
    #expect(Self.json(error)?["code"] as? String == "invalid_input")
  }

  @Test func unknownAndClosedHandlesAreRefusedNotDereferenced() async throws {
    let box = CallbackBox()
    let context = box.retainedContext()
    defer { box.release(context) }
    #expect(orvlet_inference_models(0, 0, CallbackBox.collect, context) == 0)
    #expect(orvlet_inference_complete(987_654_321, "{}", CallbackBox.collect, context) == 0)
    #expect(orvlet_inference_cancel(987_654_321, 1) == 0)
    #expect(orvlet_inference_close(987_654_321, CallbackBox.collect, context) == 0)

    let handle = try #require(create(Self.emptyHome()).handle.nonZero)
    #expect(orvlet_inference_models(handle, 0, nil, context) == 0, "a null callback is refused")
    let close = orvlet_inference_close(handle, CallbackBox.collect, context)
    #expect(close != 0)
    #expect(orvlet_inference_close(handle, CallbackBox.collect, context) == 0, "a second close is refused")
    let events = try await box.wait(count: 1)
    #expect(events.map(\.operation) == [close])
    #expect(events[0].json["ok"] as? Bool == true)
    #expect(orvlet_inference_models(handle, 0, CallbackBox.collect, context) == 0, "the closed handle is unknown")
    #expect(orvlet_inference_cancel(handle, close) == 0)
  }

  @Test func everyAcceptedOperationCallsBackExactlyOnceInOrderAndCloseIsLast() async throws {
    let box = CallbackBox()
    let context = box.retainedContext()
    defer { box.release(context) }
    let live = orvlet_inference_live_handles()
    let handle = try #require(create(Self.emptyHome()).handle.nonZero)
    #expect(orvlet_inference_live_handles() == live + 1)

    var submitted: [UInt64] = []
    submitted.append(orvlet_inference_models(handle, 1, CallbackBox.collect, context))
    submitted.append(orvlet_inference_complete(handle, "not json", CallbackBox.collect, context))
    submitted.append(orvlet_inference_complete(handle,
      #"{"model":"absent/model","messages":[{"role":"user","content":"Hi"}],"maxTokens":4}"#, CallbackBox.collect, context))
    submitted.append(orvlet_inference_load(handle, "", CallbackBox.collect, context))
    submitted.append(orvlet_inference_unload(handle, CallbackBox.collect, context))
    #expect(!submitted.contains(0))
    #expect(Set(submitted).count == submitted.count)
    let events = try await box.wait(count: submitted.count)
    #expect(events.map(\.operation) == submitted)
    #expect(events[0].json["ok"] as? Bool == true)
    #expect((events[0].json["result"] as? [Any])?.isEmpty == true)
    #expect(Self.code(events[1].json) == "invalid_input")
    #expect(Self.code(events[2].json) != nil)
    #expect(Self.code(events[3].json) == "invalid_input")
    #expect(events[4].json["ok"] as? Bool == true)

    // Work submitted together with a close either finishes or reports `closed`; the close comes last.
    var tail: [UInt64] = []
    for _ in 0..<6 { tail.append(orvlet_inference_models(handle, 1, CallbackBox.collect, context)) }
    let close = orvlet_inference_close(handle, CallbackBox.collect, context)
    #expect(orvlet_inference_models(handle, 0, CallbackBox.collect, context) == 0, "no work is admitted after close")
    let all = try await box.wait(count: submitted.count + tail.count + 1)
    #expect(Array(all.prefix(submitted.count)).map(\.operation) == submitted)
    #expect(Set(all.dropFirst(submitted.count).map(\.operation)) == Set(tail + [close]))
    #expect(all.last?.operation == close)
    #expect(Set(all.map(\.operation)).count == all.count, "each accepted operation reports once")
    for event in all[submitted.count..<(submitted.count + tail.count)] {
      #expect(event.json["ok"] as? Bool == true || Self.code(event.json) == "closed")
    }
    #expect(all.last?.json["ok"] as? Bool == true)
    #expect(orvlet_inference_live_handles() == live)
    try await Task.sleep(for: .milliseconds(200))
    #expect(box.count == all.count, "no callback arrives after the close callback")
  }

  @Test func cancellingAQueuedOperationReportsCancelled() async throws {
    let box = CallbackBox()
    let context = box.retainedContext()
    defer { box.release(context) }
    let handle = try #require(create(Self.emptyHome()).handle.nonZero)
    // Many submissions keep the handle busy long enough for a later one to still be queued.
    var operations: [UInt64] = []
    for _ in 0..<40 { operations.append(orvlet_inference_models(handle, 1, CallbackBox.collect, context)) }
    let last = try #require(operations.last)
    let accepted = orvlet_inference_cancel(handle, last)
    let close = orvlet_inference_close(handle, CallbackBox.collect, context)
    let events = try await box.wait(count: operations.count + 1)
    #expect(Set(events.map(\.operation)) == Set(operations + [close]))
    let lastEvent = try #require(events.first { $0.operation == last })
    if accepted == 1 {
      #expect(Self.code(lastEvent.json) == "cancelled")
    } else {
      #expect(lastEvent.json["ok"] as? Bool == true)
    }
    #expect(orvlet_inference_cancel(handle, last) == 0, "a finished operation cannot be cancelled again")
  }

  @Test func realModelLoadsCompletesCancelsAndReleasesThroughTheCABI() async throws {
    guard let home = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"] else {
      print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME"); return
    }
    let box = CallbackBox()
    let context = box.retainedContext()
    defer { box.release(context) }
    let handle = try #require(create(#"{"homeDirectory":"\#(home)","idleUnloadSeconds":0,"promptReuse":false}"#).handle.nonZero)

    #expect(orvlet_inference_models(handle, 1, CallbackBox.collect, context) != 0)
    let listing = try await box.wait(count: 1)
    let models = try #require(listing[0].json["result"] as? [[String: Any]])
    let model = try #require(models.compactMap { $0["id"] as? String }.first { $0.hasPrefix("mlx-community/Qwen3-0.6B-4bit") })
    #expect(!String(describing: models).contains(home), "the listing does not expose model paths")

    #expect(orvlet_inference_load(handle, model, CallbackBox.collect, context) != 0)
    #expect(try await box.wait(count: 2)[1].json["ok"] as? Bool == true)
    // MLX's own allocation counters, not phys_footprint: the test process's footprint is dominated by
    // allocations unrelated to the model and does not track MLX buffers.
    let loadedMLXBytes = Memory.activeMemory
    #expect(loadedMLXBytes > 100 << 20, "the loaded weights are MLX allocations")

    let request = #"{"model":"\#(model)","messages":[{"role":"user","content":"Reply with the single word: ready"}],"maxTokens":24,"temperature":0}"#
    #expect(orvlet_inference_complete(handle, request, CallbackBox.collect, context) != 0)
    let answer = try await box.wait(count: 3)[2].json
    let result = try #require(answer["result"] as? [String: Any], "\(answer)")
    #expect((result["text"] as? String)?.isEmpty == false)
    #expect((result["promptTokens"] as? Int ?? 0) > 0)
    #expect((1...24).contains(result["outputTokens"] as? Int ?? 0))

    let streamOp = orvlet_inference_complete_stream(handle, request, CallbackBox.collectDelta, CallbackBox.collect, context)
    #expect(streamOp != 0)
    let streamedAnswer = try await box.wait(count: 4)[3].json
    #expect(streamedAnswer["ok"] as? Bool == true)
    let streamedDeltas = box.deltas(for: streamOp)
    #expect(!streamedDeltas.isEmpty, "streaming FFI delivers incremental deltas before completion")

    let long = #"{"model":"\#(model)","messages":[{"role":"user","content":"Count from 1 to 2000, one number per line."}],"maxTokens":4000,"temperature":0}"#
    let running = orvlet_inference_complete(handle, long, CallbackBox.collect, context)
    let queued = orvlet_inference_complete(handle, request, CallbackBox.collect, context)
    try await Task.sleep(for: .milliseconds(150))
    #expect(orvlet_inference_cancel(handle, queued) == 1)
    let cancelledAt = ContinuousClock.now
    #expect(orvlet_inference_cancel(handle, running) == 1)
    let afterCancel = try await box.wait(count: 6)
    #expect(ContinuousClock.now - cancelledAt < .seconds(3))
    #expect(Self.code(try #require(afterCancel.first { $0.operation == queued }).json) == "cancelled")
    #expect(Self.code(try #require(afterCancel.first { $0.operation == running }).json) == "cancelled")

    #expect(orvlet_inference_complete(handle, request, CallbackBox.collect, context) != 0)
    #expect(try await box.wait(count: 7)[6].json["ok"] as? Bool == true, "the handle serves after a cancellation")

    let inFlight = orvlet_inference_complete(handle, long, CallbackBox.collect, context)
    try await Task.sleep(for: .milliseconds(150))
    let close = orvlet_inference_close(handle, CallbackBox.collect, context)
    let closed = try await box.wait(count: 9)
    #expect(Self.code(try #require(closed.first { $0.operation == inFlight }).json) == "closed")
    #expect(closed.last?.operation == close)
    // A few KB of process-global MLX arrays (for example random state) outlive any model.
    #expect(Memory.activeMemory < 1 << 20 && Memory.cacheMemory == 0,
      "close releases the model: active \(Memory.activeMemory), cache \(Memory.cacheMemory) bytes, \(loadedMLXBytes) after load")
  }

  @Test func streamingEntryPointValidatesHandlesAndInputs() async throws {
    let box = CallbackBox()
    let context = box.retainedContext()
    defer { box.release(context) }

    #expect(orvlet_inference_complete_stream(0, "{}", CallbackBox.collectDelta, CallbackBox.collect, context) == 0)
    #expect(orvlet_inference_complete_stream(987_654_321, "{}", CallbackBox.collectDelta, CallbackBox.collect, context) == 0)

    let handle = try #require(create(Self.emptyHome()).handle.nonZero)
    #expect(orvlet_inference_complete_stream(handle, "{}", CallbackBox.collectDelta, nil, context) == 0)

    let invalidJSON = orvlet_inference_complete_stream(handle, "not json", CallbackBox.collectDelta, CallbackBox.collect, context)
    let absentModel = orvlet_inference_complete_stream(
      handle,
      #"{"model":"absent/model","messages":[{"role":"user","content":"Hi"}],"maxTokens":4}"#,
      CallbackBox.collectDelta,
      CallbackBox.collect,
      context
    )
    let nullDeltaFallback = orvlet_inference_complete_stream(
      handle,
      #"{"model":"absent/model","messages":[{"role":"user","content":"Hi"}],"maxTokens":4}"#,
      nil,
      CallbackBox.collect,
      context
    )
    #expect(invalidJSON != 0 && absentModel != 0 && nullDeltaFallback != 0)

    let prior = try await box.wait(count: 3)
    #expect(prior.map(\.operation) == [invalidJSON, absentModel, nullDeltaFallback])
    #expect(Self.code(prior[0].json) == "invalid_input")
    #expect(Self.code(prior[1].json) != nil)
    #expect(Self.code(prior[2].json) != nil)

    let close = orvlet_inference_close(handle, CallbackBox.collect, context)
    let events = try await box.wait(count: 4)
    #expect(events[3].operation == close)
    #expect(events[3].json["ok"] as? Bool == true)
  }

  @Test func structuredSchemaToolsAndLogprobsValidation() async throws {
    let box = CallbackBox()
    let context = box.retainedContext()
    defer { box.release(context) }

    let handle = try #require(create(Self.emptyHome()).handle.nonZero)
    let badSchema = orvlet_inference_complete(
      handle,
      #"{"model":"absent/model","messages":[{"role":"user","content":"Hi"}],"responseSchema":"not-json"}"#,
      CallbackBox.collect,
      context
    )
    let badLogprobs = orvlet_inference_complete(
      handle,
      #"{"model":"absent/model","messages":[{"role":"user","content":"Hi"}],"topLogprobs":99}"#,
      CallbackBox.collect,
      context
    )
    let validShapeAbsentModel = orvlet_inference_complete_stream(
      handle,
      #"{"model":"absent/model","messages":[{"role":"user","content":"Hi"}],"maxTokens":8,"topP":0.9,"seed":7,"topLogprobs":2,"responseSchema":"{\"type\":\"object\",\"properties\":{\"ok\":{\"type\":\"boolean\"}}}","tools":[{"name":"ping","description":"Ping host","parametersJSON":"{\"type\":\"object\",\"properties\":{}}","strict":true}]}"#,
      CallbackBox.collectDelta,
      CallbackBox.collect,
      context
    )
    let prior = try await box.wait(count: 3)
    #expect(prior.map(\.operation) == [badSchema, badLogprobs, validShapeAbsentModel])
    #expect(Self.code(prior[0].json) == "invalid_input")
    #expect(Self.code(prior[1].json) == "invalid_input")
    // Valid schema + tools + logprobs passes input validation and reaches model lookup.
    #expect(Self.code(prior[2].json) != "invalid_input")

    let close = orvlet_inference_close(handle, CallbackBox.collect, context)
    let events = try await box.wait(count: 4)
    #expect(events[3].operation == close)
    #expect(events[3].json["ok"] as? Bool == true)
  }

  // MARK: - Helpers

  private func create(abi: UInt32 = orvletInferenceABIVersion, _ configuration: String) -> (handle: UInt64, error: [String: Any]?) {
    var error: UnsafeMutablePointer<CChar>?
    let handle = configuration.withCString { orvlet_inference_create(abi, $0, &error) }
    defer { orvlet_inference_free_string(error) }
    return (handle, Self.json(error))
  }

  private static func json(_ pointer: UnsafeMutablePointer<CChar>?) -> [String: Any]? {
    guard let pointer else { return nil }
    let object = (try? JSONSerialization.jsonObject(with: Data(String(cString: pointer).utf8))) as? [String: Any]
    return (object?["error"] as? [String: Any]) ?? object
  }

  private static func code(_ envelope: [String: Any]) -> String? {
    (envelope["error"] as? [String: Any])?["code"] as? String
  }

  private static func emptyHome() -> String {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-ffi-\(UUID().uuidString)")
    try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    return #"{"homeDirectory":"\#(directory.path)","modelsDirectory":"\#(directory.path)","idleUnloadSeconds":0}"#
  }
}

/// Under `swift test` the runner loads the test bundle without registering it with `Bundle`, so MLX
/// cannot find its Metal library; asking for the bundle of a class in it registers it.
final class FFIMetalLibraryAnchor {
  static let register: Void = { _ = Bundle(for: FFIMetalLibraryAnchor.self).resourceURL }()
}

/// Collects C callbacks; the context pointer is a retained reference to the box.
final class CallbackBox: @unchecked Sendable {
  struct Event { let operation: UInt64; let json: [String: Any] }
  private let lock = NSLock()
  private var events: [Event] = []
  private var streamDeltas: [UInt64: [[String: Any]]] = [:]

  static let collect: OrvletInferenceCallback = { context, operation, response in
    guard let context else { return }
    let box = Unmanaged<CallbackBox>.fromOpaque(context).takeUnretainedValue()
    let text = response.map { String(cString: $0) } ?? ""
    orvlet_inference_free_string(response)
    let json = (try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? [String: Any] ?? [:]
    box.lock.withLock { box.events.append(Event(operation: operation, json: json)) }
  }

  static let collectDelta: OrvletInferenceStreamCallback = { context, operation, delta in
    guard let context else { return }
    let box = Unmanaged<CallbackBox>.fromOpaque(context).takeUnretainedValue()
    let text = delta.map { String(cString: $0) } ?? ""
    orvlet_inference_free_string(delta)
    let json = (try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? [String: Any] ?? [:]
    box.lock.withLock { box.streamDeltas[operation, default: []].append(json) }
  }

  func deltas(for operation: UInt64) -> [[String: Any]] {
    lock.withLock { streamDeltas[operation] ?? [] }
  }

  func retainedContext() -> UnsafeMutableRawPointer { Unmanaged.passRetained(self).toOpaque() }
  func release(_ context: UnsafeMutableRawPointer) { Unmanaged<CallbackBox>.fromOpaque(context).release() }
  var count: Int { lock.withLock { events.count } }

  func wait(count: Int, timeout: Duration = .seconds(120)) async throws -> [Event] {
    let deadline = ContinuousClock.now + timeout
    while ContinuousClock.now < deadline {
      let snapshot = lock.withLock { events }
      if snapshot.count >= count { return snapshot }
      try await Task.sleep(for: .milliseconds(10))
    }
    throw CallbackTimeout(expected: count, received: self.count)
  }
}

struct CallbackTimeout: Error { let expected: Int; let received: Int }

private extension UInt64 {
  var nonZero: UInt64? { self == 0 ? nil : self }
}
