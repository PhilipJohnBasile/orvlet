// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import Foundation
import Testing
@testable import OrvletEngine

@Suite struct GGUFReasoningProjectionRow2760Tests {
  static func request(_ extra: [String: Any] = [:]) throws -> LocalInferenceRequest {
    var body: [String: Any] = ["messages": [["role": "user", "content": "One short sentence."]]]
    body.merge(extra) { _, new in new }
    return try LocalAPIRequest(body: JSONSerialization.data(withJSONObject: body), anthropic: false).inference
  }
  @Test(arguments: ["low", "medium", "high"])
  func genericEffortReachesTheExistingTemplateOwner(_ effort: String) throws {
    let request = try Self.request(["reasoning_effort": effort])
    let body = try NativeChatInput.ggufBody(request)
    #expect((body["chat_template_kwargs"] as? [String: String])?["reasoning_effort"] == effort)
    #expect(body["enable_thinking"] as? Bool == true)
  }
  @Test func absentEffortPreservesTemplateDefault() throws {
    #expect(try NativeChatInput.ggufBody(Self.request())["chat_template_kwargs"] == nil)
  }
  @Test func explicitBudgetAndReserveReachTheSamplerPlan() throws {
    let request = try Self.request(["reasoning_effort": "low", "thinking_budget": 8, "thinking_reserve": 24, "max_tokens": 32])
    let limits = NativeAPIGeneration.ggufReasoningLimits(request)
    #expect(limits.budget == 8)
    #expect(limits.maximumTokens == 56)
    let capped = NativeAPIGeneration.ggufReasoningLimits(try Self.request([
      "reasoning_effort": "low", "thinking_budget": 32, "thinking_reserve": 8, "max_tokens": 32768]))
    #expect(capped.budget == 8)
    #expect(capped.maximumTokens == NativeAPIGeneration.ggufResponseTokens)
  }
  @Test func absentBudgetRemainsUnlimitedAndReserveAloneHasItsDocumentedBound() throws {
    #expect(NativeAPIGeneration.ggufReasoningLimits(try Self.request()).budget == nil)
    let limits = NativeAPIGeneration.ggufReasoningLimits(try Self.request([
      "reasoning_effort": "low", "thinking_reserve": 16, "max_tokens": 32]))
    #expect(limits.budget == 16)
    #expect(limits.maximumTokens == 48)
  }
  @Test func bufferedVisibleDeliveryDoesNotInflateTheMeasuredPhaseRate() throws {
    var record = LocalAPIRequestRecord(id: UUID(), timestamp: Date(), method: "POST", route: "/v1/chat/completions",
      model: "fixture", status: 200, outcome: .completed, promptTokens: 17, outputTokens: 6,
      firstTextMilliseconds: 999, durationMilliseconds: 1000)
    record.timings = .init(admittedMilliseconds: 0, firstTokenMilliseconds: 300,
      lastTokenMilliseconds: 800, promptDoneMilliseconds: 200, chunks: 6)
    let line = try #require(EngineMetricsFile.line(for: record))
    let object = try #require(try JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any])
    #expect(object["decode_tokens_per_second"] as? Double == 10)
    #expect(object["decode_rate_basis"] as? String == "server_phase_timing")
    record.timings?.promptDoneMilliseconds = nil
    let unknown = try #require(EngineMetricsFile.line(for: record))
    #expect(!unknown.contains("decode_tokens_per_second"))
  }
}
