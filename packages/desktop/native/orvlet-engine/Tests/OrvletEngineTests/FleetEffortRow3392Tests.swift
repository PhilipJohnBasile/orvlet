// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU Swift unit tests (zero Metal/GPU execution) for rows 3392
// (effort routing, solved-task efficiency) and 3391 (SSD wear),
// mirroring the shared TypeScript reference in
// `packages/shared/src/wave-a/fleet-capacity-and-effort-router.ts`.

import Foundation
import Testing
@testable import OrvletEngine

@Suite(.serialized)
struct FleetEffortRow3392Tests {

  private let allEfforts: [EffortEstimate3392] = [
    .init(effort: .none, estimatedMs: 10),
    .init(effort: .low, estimatedMs: 50),
    .init(effort: .medium, estimatedMs: 200),
    .init(effort: .high, estimatedMs: 800),
    .init(effort: .max, estimatedMs: 3000),
  ]

  @Test func routerPicksHighestPreferredEffortWithinBudget() throws {
    let route = try routeTaskReasoningEffort3392(
      task: .complexReasoning, latencyBudgetMs: 1000,
      supportedEfforts: allEfforts, supportsLoopCD: true, span: .finalAnswer)
    #expect(route.effort == .high)
    #expect(route.loopCD && route.excludeThinkingBlocks)
    let thinking = try routeTaskReasoningEffort3392(
      task: .complexReasoning, latencyBudgetMs: 1000,
      supportedEfforts: allEfforts, supportsLoopCD: true, span: .thinking)
    #expect(!thinking.loopCD && !thinking.excludeThinkingBlocks)
  }

  @Test func routerRejectsOverridesAndExhaustedBudgets() throws {
    #expect(throws: CoreFailure.self) {
      _ = try routeTaskReasoningEffort3392(
        task: .fileRewrite, latencyBudgetMs: 1000,
        supportedEfforts: allEfforts, effortOverride: .low, supportsLoopCD: false, span: .other)
    }
    #expect(throws: CoreFailure.self) {
      _ = try routeTaskReasoningEffort3392(
        task: .routine, latencyBudgetMs: 5,
        supportedEfforts: allEfforts, supportsLoopCD: false, span: .other)
    }
    #expect(throws: CoreFailure.self) {
      _ = try routeTaskReasoningEffort3392(
        task: .routine, latencyBudgetMs: 1000,
        supportedEfforts: [.init(effort: .low, estimatedMs: 10), .init(effort: .low, estimatedMs: 20)],
        supportsLoopCD: false, span: .other)
    }
  }

  @Test func efficiencyAggregatesAndHandlesUnsolved() throws {
    let result = try evaluateSolvedTaskEfficiency3392(attempts: [
      .init(id: "a", solved: true, outputTokens: 100, wallMs: 1000, costUsd: 0.5),
      .init(id: "b", solved: false, outputTokens: 50, wallMs: 500, costUsd: 0.25),
    ])
    #expect(result.attempted == 2 && result.solved == 1)
    #expect(result.outputTokens == 150 && result.seconds == 1.5)
    #expect(result.outputTokensPerSecond == 100)
    #expect(result.tokensPerSolvedTask == 150)
    #expect(result.costPerSolvedTaskUsd == 0.75)
    let unsolved = try evaluateSolvedTaskEfficiency3392(attempts: [
      .init(id: "a", solved: false, outputTokens: 10, wallMs: 0, costUsd: 0),
    ])
    #expect(unsolved.outputTokensPerSecond == nil && unsolved.tokensPerSolvedTask == nil)
    #expect(throws: CoreFailure.self) {
      _ = try evaluateSolvedTaskEfficiency3392(attempts: [
        .init(id: "a", solved: true, outputTokens: 1, wallMs: 1, costUsd: 0),
        .init(id: "a", solved: true, outputTokens: 1, wallMs: 1, costUsd: 0),
      ])
    }
  }

  @Test func wearAssessmentGradesWindowsAndBudgets() {
    let before = SsdSample3391(atMs: 0, logicalCacheBytes: 0, physicalSsdBytes: 0)
    let after = SsdSample3391(atMs: 3_600_000, logicalCacheBytes: 1_073_741_824, physicalSsdBytes: 1_073_741_824)
    let green = assessSsdWear3391(before: before, after: after, nowMs: 3_600_000,
                                  maxSampleAgeMs: 7_200_000, maxWriteGiBPerHour: 10, maxWriteAmplification: 10)
    #expect(green.verdict == .green && green.writeGiBPerHour == 1 && green.amplification == 1)
    let stale = assessSsdWear3391(before: before, after: after, nowMs: 3_600_000 + 7_200_001,
                                  maxSampleAgeMs: 7_200_000, maxWriteGiBPerHour: 10, maxWriteAmplification: 10)
    #expect(stale.verdict == .red && stale.reason == "stale_ssd_counter_window")
    let unattributed = assessSsdWear3391(
      before: before,
      after: SsdSample3391(atMs: 3_600_000, logicalCacheBytes: 0, physicalSsdBytes: 1_073_741_824),
      nowMs: 3_600_000, maxSampleAgeMs: 7_200_000, maxWriteGiBPerHour: 10, maxWriteAmplification: 10)
    #expect(unattributed.verdict == .red && unattributed.reason == "unattributed_ssd_writes")
    let invalid = assessSsdWear3391(before: after, after: before, nowMs: 3_600_000,
                                    maxSampleAgeMs: 7_200_000, maxWriteGiBPerHour: 10, maxWriteAmplification: 10)
    #expect(invalid.verdict == .red && invalid.reason == "invalid_ssd_counter_window")
  }
}
