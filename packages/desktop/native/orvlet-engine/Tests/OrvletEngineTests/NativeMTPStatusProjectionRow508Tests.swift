// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLXLMCommon
import Testing
@testable import OrvletEngine

@Suite(.serialized) struct NativeMTPStatusProjectionRow508Tests {
  private func verification() -> NativeSpeculativeVerification {
    NativeSpeculativeVerification(SpeculativeDecodingTelemetry(
      roundCount: 2, draftTokenCount: 5, acceptedDraftTokenCount: 3,
      targetModelCallCount: 2, draftModelCallCount: 2,
      targetVerifiedTokenCount: 7, emittedTokenCount: 6))
  }

  @Test func latestMTPVerificationProjectsOnlyIntoItsResidentModelGeneration() {
    let latest = verification()
    #expect(EngineModelStatusProjection.speculativeVerification(
      engineModelIdentity: "target-generation-a", residentModelIdentity: "target-generation-a", summary: latest) == latest)
    #expect(EngineModelStatusProjection.speculativeVerification(
      engineModelIdentity: "target-generation-a", residentModelIdentity: "target-generation-b", summary: latest) == nil)
    #expect(EngineModelStatusProjection.speculativeVerification(
      engineModelIdentity: nil, residentModelIdentity: "target-generation-a", summary: latest) == nil)
  }

  @Test func loadedModelSnapshotEncodesFixedCountOnlySummaryAndRemainsBackwardCompatible() throws {
    let latest = verification()
    let model = EngineStatus.LoadedModel(
      id: "mlx/qwen35", name: "Qwen 3.5", format: "mlx", contextTokens: 4096,
      trainedContextTokens: 4096, weightsBytes: 1024, loadedAt: 1, loadSeconds: 0.5,
      supportsTools: true, mtpDepth: 1, mtpAcceptance: 0.6, speculativeVerification: latest)
    let encoded = try JSONEncoder().encode(model)
    let object = try #require(JSONSerialization.jsonObject(with: encoded) as? [String: Any])
    let summary = try #require(object["speculativeVerification"] as? [String: Any])

    #expect(Set(summary.keys) == Set([
      "roundCount", "draftTokenCount", "acceptedDraftTokenCount", "rejectedDraftTokenCount",
      "targetModelCallCount", "draftModelCallCount", "targetVerifiedTokenCount", "emittedTokenCount",
    ]))
    #expect(summary["roundCount"] as? Int == 2)
    #expect(summary["draftTokenCount"] as? Int == 5)
    #expect(summary["acceptedDraftTokenCount"] as? Int == 3)
    #expect(summary["rejectedDraftTokenCount"] as? Int == 2)
    #expect(try JSONDecoder().decode(EngineStatus.LoadedModel.self, from: encoded).speculativeVerification == latest)

    var previousSnapshot = object
    previousSnapshot.removeValue(forKey: "speculativeVerification")
    let previousData = try JSONSerialization.data(withJSONObject: previousSnapshot)
    #expect(try JSONDecoder().decode(EngineStatus.LoadedModel.self, from: previousData).speculativeVerification == nil)
  }
}
