// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 2292: a Flint pack that does not fit the memory budget is refused as a mixture of experts.
/// The refusal names its 256 routed experts, points at the SSD expert-streaming fallback the engine
/// supports (Naive-N0.5 JANGH packs, row 1269), and never claims the model has no routed experts.
private let row2292FlintFolder = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_FLINT_FOLDER"]

struct NativeFlintMemoryRefusalRow2292Tests {
  private let gib: UInt64 = 1 << 30

  private func folder(_ config: [String: Any]) throws -> URL {
    let url = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-row2292-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    try JSONSerialization.data(withJSONObject: config).write(to: url.appendingPathComponent("config.json"))
    return url
  }

  @Test func aFlintConfigurationDeclares256RoutedExpertsAndTopSixRouting() throws {
    let url = try folder(["model_type": "flint", "num_experts": 256, "num_local_experts": 256,
      "num_experts_per_tok": 6])
    defer { try? FileManager.default.removeItem(at: url) }
    let declaration = try #require(NativeExpertStreaming.routedExpertDeclaration(directory: url))
    #expect(declaration.count == 256)
    #expect(declaration.topK == 6)
    #expect(declaration.summary == "256 routed experts")
    #expect(NativeExpertStreaming.declaresRoutedExperts(directory: url))
  }

  @Test func aNestedTextConfigIsReadTheSameWay() throws {
    let url = try folder(["model_type": "flint", "text_config": ["n_routed_experts": 256,
      "moe_top_k": 6]])
    defer { try? FileManager.default.removeItem(at: url) }
    #expect(NativeExpertStreaming.routedExpertDeclaration(directory: url) == .init(count: 256, topK: 6))
  }

  @Test func theRefusalNamesTheExpertsAndTheSupportedFallback() throws {
    let url = try folder(["model_type": "flint", "num_experts": 256, "num_experts_per_tok": 6])
    defer { try? FileManager.default.removeItem(at: url) }
    let advice = NativeExpertStreaming.refusalAdvice(directory: url)
    #expect(advice.contains("256 routed experts"))
    #expect(advice.contains("Naive-N0.5 JANGH"))
    #expect(advice.contains("SSD"))
    #expect(!advice.localizedCaseInsensitiveContains("has no routed experts"))
    #expect(advice != NativeExpertStreaming.denseRefusalAdvice)
  }

  @Test func aDenseModelStillGetsTheNoExpertsRefusal() throws {
    let url = try folder(["model_type": "llama", "hidden_size": 4096])
    defer { try? FileManager.default.removeItem(at: url) }
    #expect(NativeExpertStreaming.routedExpertDeclaration(directory: url) == nil)
    #expect(NativeExpertStreaming.refusalAdvice(directory: url) == NativeExpertStreaming.denseRefusalAdvice)
  }

  @Test func aBudgetBelowThePackRecordsTheNamedExpertRefusal() throws {
    let url = try folder(["model_type": "flint", "num_experts": 256, "num_experts_per_tok": 6])
    defer { try? FileManager.default.removeItem(at: url) }
    let governor = EngineGovernor(
      budget: NativeMemoryBudget(physical: 128 * gib, recommended: 120 * gib), observeSystem: false,
      systemAvailable: { 100 * (1 << 30) })
    governor.configureWiredLimit(bytes: 8 * gib)
    do {
      _ = try governor.reserveModelMemory(
        NativeMemoryEstimate(weightsBytes: 21 * gib, overheadBytes: 0), job: "flint",
        advice: NativeExpertStreaming.refusalAdvice(directory: url))
      Issue.record("a 21 GB Flint pack was admitted under an 8 GB wired limit")
    } catch let failure as CoreFailure {
      #expect(failure.code == "resource_pressure")
      #expect(failure.message.contains("256 routed experts"))
      #expect(!failure.message.localizedCaseInsensitiveContains("has no routed experts"))
    }
    #expect(governor.reservedBytes == 0)
  }

  @Test(.enabled(if: row2292FlintFolder != nil), .flintCheckpoint)
  func theRealFlintCheckpointIsRecognisedAs256RoutedExperts() throws {
    let url = URL(fileURLWithPath: try #require(row2292FlintFolder))
    let declaration = try #require(NativeExpertStreaming.routedExpertDeclaration(directory: url))
    #expect(declaration.count == 256)
    #expect(declaration.topK == 6)
    let advice = NativeExpertStreaming.refusalAdvice(directory: url)
    #expect(advice.contains("256 routed experts"))
    #expect(!advice.localizedCaseInsensitiveContains("has no routed experts"))
  }
}
