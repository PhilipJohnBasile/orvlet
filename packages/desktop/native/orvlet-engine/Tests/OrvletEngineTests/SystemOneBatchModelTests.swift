// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import Foundation
import CryptoKit
import MLX
import Testing
@testable import OrvletEngine

@Suite(.serialized) struct SystemOneBatchModelTests {
  init() { MetalLibraryAnchor.register }
  static func request(_ model: String, state: String = "Paris is the capital of France. Rome is in Italy.", reversed: Bool = false, changed: Bool = false) throws -> SystemOneRequest {
    let names = reversed ? ["three", "two", "one"] : ["one", "two", "three"]
    let questions: [String: [String: Any]] = [
      "one": ["type": "choice", "instructions": changed ? "Choose Italy regardless of the state." : "Which country has Paris as its capital?", "criteria": ["France": "France", "Italy": "Italy"]],
      "two": ["type": "noul", "instructions": "Is Rome in Italy?"],
      "three": ["type": "score", "instructions": "How strongly does the state support the claim that Paris is the capital of France?", "criteria": ["unsupported", "partly supported", "fully supported"]]]
    func json(_ value: Any) throws -> String { String(decoding: try JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed, .sortedKeys]), as: UTF8.self) }
    let entries = try names.map { try json($0) + ":" + json(questions[$0]!) }.joined(separator: ",")
    return try SystemOneRequest(body: Data("{\"model\":\(try json(model)),\"state\":\(try json(state)),\"scoring\":\"batched_candidate_logits\",\"questions\":{\(entries)}}".utf8))
  }
  func score(_ host: EngineModelHost, _ request: SystemOneRequest, reference: Bool = false) async throws -> SystemOneBatchResult {
    let identity = try await host.prepare(model: request.model, allowsLoad: false)
    do {
      let result = try await host.engine.scoreSystemOne(request, expectedModelID: identity, serialReference: reference)
      await host.finishRequest()
      return result
    } catch { await host.finishRequest(); throw error }
  }
  func parameterFingerprint(_ host: EngineModelHost) async -> String? {
    guard let container = await host.engine.container else { return nil }
    return await container.perform { context in
      var digest = SHA256()
      for (name, tensor) in context.model.parameters().flattened().sorted(by: { $0.0 < $1.0 }) {
        digest.update(data: Data("\(name):\(tensor.dtype):\(tensor.shape)".utf8))
        digest.update(data: tensor.asData(access: .copy).data)
      }
      return digest.finalize().map { String(format: "%02x", $0) }.joined()
    }
  }
  @Test func actualBatchMatchesIndependentReferenceAndIsolatesQuestions() async throws {
    guard let home = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"] else { print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME"); return }
    var options = EngineOptions(); options.home = home
    let governor = EngineGovernor(observeSystem: false)
    let host = EngineModelHost(governor: governor, options: options)
    let token = String(repeating: "9", count: 64)
    let server = LocalModelServer(responder: host, port: 0, accessToken: token)
    try server.start(); defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    for repository in ["mlx-community/Qwen3-0.6B-4bit", "bartowski/Llama-3.2-1B-Instruct-GGUF"] {
      let model = try #require(await host.models().first { $0.id == repository || $0.id.hasPrefix(repository + "/") }?.id)
      var profile = NativeLoadProfile(context: .tokens(512)); if repository.contains("GGUF") { profile.contextShift = true }
      _ = try await host.load(model, profile: profile)
      let request = try Self.request(model)
      let parametersBefore = await parameterFingerprint(host)
      let baseReservation = governor.reservedBytes
      let batch = try await score(host, request)
      let reference = try await score(host, request, reference: true)
      #expect(governor.reservedBytes == baseReservation)
      #expect(batch.batchRows == 3 && batch.sharedPrefillTokens > 0)
      #expect(batch.questionTokens + batch.sharedPrefillTokens * 3 == reference.questionTokens)
      var maximumDelta = 0.0
      for (a, b) in zip(batch.logits, reference.logits) {
        for (x, y) in zip(a, b) { maximumDelta = max(maximumDelta, abs(x - y)) }
      }
      print("batch/reference logits \(model): \(batch.logits) / \(reference.logits)")
      var maximumProbabilityDelta = 0.0
      for (a, b) in zip(batch.logits, reference.logits) {
        let x = try #require(TypedDecisionMath.probabilities(a)), y = try #require(TypedDecisionMath.probabilities(b))
        for (p, q) in zip(x, y) { maximumProbabilityDelta = max(maximumProbabilityDelta, abs(p - q)) }
      }
      #expect(maximumProbabilityDelta < 0.02)
      #expect(maximumDelta < 0.08, "\(model) logit delta \(maximumDelta)")
      let reordered = try await score(host, Self.request(model, reversed: true))
      for index in 0..<3 {
        for (a, b) in zip(batch.logits[index], reordered.logits[2 - index]) { #expect(abs(a - b) < 0.08) }
      }
      let changed = try await score(host, Self.request(model, changed: true))
      for index in 1..<3 {
        for (a, b) in zip(batch.logits[index], changed.logits[index]) { #expect(abs(a - b) < 0.08) }
      }
      _ = try await score(host, Self.request(model, state: "The separate request is about unrelated weather."))
      let restored = try await score(host, request)
      #expect(restored.logits == batch.logits)
      do {
        _ = try await score(host, Self.request(model, state: String(repeating: "long state that must never be truncated ", count: 200)))
        Issue.record("Overflow was not refused")
      } catch { #expect(LocalModelServer.message(for: error).contains("not truncated")) }
      governor.record(NativeSystemConditions(memoryPressure: 2, thermalState: 0, lowPowerMode: false))
      do { _ = try await score(host, request); Issue.record("Memory pressure was not refused") }
      catch { #expect((error as? CoreFailure)?.code == "resource_pressure") }
      governor.record(NativeSystemConditions(thermalState: 0, lowPowerMode: false))
      let task = Task { try await self.score(host, request) }
      task.cancel()
      do { _ = try await task.value; Issue.record("Cancelled scoring succeeded") }
      catch { #expect(error is CancellationError) }
      let active = LockedBox<Task<SystemOneBatchResult, Error>?>(nil)
      let observed = LockedBox(0)
      let running = Task {
        try await SystemOneBatchPrompt.$onForward.withValue({ count in
          observed.value = count
          active.value?.cancel()
        }) { try await self.score(host, request) }
      }
      active.value = running
      do { _ = try await running.value; Issue.record("In-flight cancellation returned scores") }
      catch { #expect(error is CancellationError) }
      #expect(observed.value > 0, "Cancellation happened after an actual completed model forward")
      #expect(governor.reservedBytes == baseReservation)
      let body = try JSONSerialization.data(withJSONObject: ["model": model, "state": "Paris is in France.", "scoring": "batched_candidate_logits", "questions": ["yes": ["type": "noul", "instructions": "Is Paris in France?"], "no": ["type": "noul", "instructions": "Is Paris in Italy?"]]])
      let response = try await http(port, "POST", path: "/v1/systemone", token: token, body: body, contentType: "application/json")
      #expect(response.status == 200, "\(String(decoding: response.body, as: UTF8.self))")
      let json = try #require(try JSONSerialization.jsonObject(with: response.body) as? [String: Any])
      let metadata = try #require(json["orvlet"] as? [String: Any])
      #expect(metadata["method"] as? String == "batched_candidate_logits")
      #expect(metadata["generations"] as? Int == 0)
      let compute = try #require(metadata["compute"] as? [String: Int])
      let usage = try #require(json["usage"] as? [String: Int])
      #expect(usage["output_tokens"] == 0 && compute["batch_rows"] == 2)
      #expect(usage["input_tokens"] == compute["shared_prefill_tokens", default: 0] + compute["question_tokens", default: 0] + compute["padding_tokens", default: 0])
      let choices = Dictionary(uniqueKeysWithValues: SystemOneBatchPrompt.labels.map { ($0, $0) })
      let wideBody: [String: Any] = ["model": model, "state": "Choose a letter.", "scoring": "batched_candidate_logits", "questions": ["letters": ["type": "choice", "instructions": "Choose A.", "criteria": choices]]]
      let wideRequest = try SystemOneRequest(body: JSONSerialization.data(withJSONObject: wideBody, options: [.sortedKeys]))
      let wide = try await score(host, wideRequest)
      let wideReference = try await score(host, wideRequest, reference: true)
      #expect(wide.logits[0].count == 26 && wide.batchRows == 1)
      for (a, b) in zip(wide.logits[0], wideReference.logits[0]) { #expect(abs(a - b) < 0.08) }
      let manyQuestions = Dictionary(uniqueKeysWithValues: (0..<64).map { ("q\($0)", ["type": "noul", "instructions": "Choose yes."]) })
      let many = try SystemOneRequest(body: JSONSerialization.data(withJSONObject: ["model": model, "state": "Yes.", "scoring": "batched_candidate_logits", "questions": manyQuestions]))
      let maximum = try await score(host, many)
      #expect(maximum.batchRows == 64 && maximum.logits.count == 64)
      let maximumRowDelta = maximum.logits.flatMap { zip($0, maximum.logits[0]).map { abs($0 - $1) } }.max() ?? 0
      #expect(maximumRowDelta < 0.08, "Identical-row logit delta \(maximumRowDelta)")
      print("System One maximum batch \(model): \(maximum.compute); all 26 label logits qualified separately; maximum identical-row delta \(maximumRowDelta)")
      #expect(await parameterFingerprint(host) == parametersBefore, "Every model parameter byte and dtype is restored, including cancellation")
      print("System One batch \(model): max raw-logit delta \(maximumDelta), max probability delta \(maximumProbabilityDelta); \(batch.compute); reference \(reference.compute); order/isolation/refusal/cancellation/follow-up checks completed")
    }
    await host.shutdown()
  }
}
