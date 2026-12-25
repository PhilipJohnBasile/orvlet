// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU Swift port of the row 3392 effort router, row 3391 SSD wear
// assessment, and solved-task efficiency accounting in
// `packages/shared/src/wave-a/fleet-capacity-and-effort-router.ts`.
// No networking or I/O.

import Foundation

enum ReasoningEffort3392: String, CaseIterable, Equatable, Sendable {
  case none, low, medium, high, max
}

enum TaskClass3392: String, Equatable, Sendable {
  case fileRewrite = "file_rewrite"
  case clickGrounding = "click_grounding"
  case quickLintFix = "quick_lint_fix"
  case routine
  case planning
  case rootCauseDebugging = "root_cause_debugging"
  case complexReasoning = "complex_reasoning"
}

enum Span3392: String, Equatable, Sendable {
  case thinking, finalAnswer = "final_answer", toolCall = "tool_call", other
}

struct EffortEstimate3392: Equatable, Sendable {
  let effort: ReasoningEffort3392
  let estimatedMs: Double
}

struct EffortRoute3392: Equatable, Sendable {
  let effort: ReasoningEffort3392
  let estimatedMs: Double
  let loopCD: Bool
  let excludeThinkingBlocks: Bool
}

private func fail3392(_ code: String, _ message: String) -> CoreFailure {
  CoreFailure(code: code, message: message)
}

private let preferredEffort3392: [TaskClass3392: ReasoningEffort3392] = [
  .fileRewrite: .none, .clickGrounding: .none, .quickLintFix: .none,
  .routine: .medium, .planning: .high, .rootCauseDebugging: .high,
  .complexReasoning: .max,
]

func routeTaskReasoningEffort3392(
  task: TaskClass3392,
  latencyBudgetMs: Double,
  supportedEfforts: [EffortEstimate3392],
  effortOverride: ReasoningEffort3392? = nil,
  supportsLoopCD: Bool,
  loopCDOverride: Bool? = nil,
  span: Span3392
) throws -> EffortRoute3392 {
  guard latencyBudgetMs.isFinite, latencyBudgetMs > 0,
        !supportedEfforts.isEmpty, supportedEfforts.count <= 5,
        supportedEfforts.allSatisfy({ $0.estimatedMs.isFinite && $0.estimatedMs > 0 }) else {
    throw fail3392("invalid_effort_route", "Invalid reasoning-effort route input")
  }
  var estimate: [ReasoningEffort3392: Double] = [:]
  for entry in supportedEfforts {
    guard estimate[entry.effort] == nil else {
      throw fail3392("duplicate_effort_estimate", "Duplicate effort estimate")
    }
    estimate[entry.effort] = entry.estimatedMs
  }
  let preferred = preferredEffort3392[task]!
  if preferred == .none, let override = effortOverride, override != .none {
    throw fail3392("mechanical_task_requires_none", "Mechanical tasks require effort none")
  }
  let maxTier = ReasoningEffort3392.allCases.firstIndex(of: preferred)!
  let candidates: [ReasoningEffort3392]
  if let override = effortOverride {
    candidates = [override]
  } else {
    candidates = Array(ReasoningEffort3392.allCases.prefix(maxTier + 1).reversed())
  }
  for effort in candidates {
    guard let estimatedMs = estimate[effort], estimatedMs <= latencyBudgetMs else { continue }
    let validSpan = span == .finalAnswer || span == .toolCall
    let enabled = supportsLoopCD && validSpan && loopCDOverride != false
    return EffortRoute3392(effort: effort, estimatedMs: estimatedMs, loopCD: enabled, excludeThinkingBlocks: enabled)
  }
  throw fail3392("no_supported_effort_within_budget", "No supported effort within latency budget")
}

struct TaskAttempt3392: Equatable, Sendable {
  let id: String
  let solved: Bool
  let outputTokens: Int
  let wallMs: Double
  let costUsd: Double
}

struct SolvedTaskEfficiency3392: Equatable, Sendable {
  let attempted: Int
  let solved: Int
  let outputTokens: Int
  let seconds: Double
  let costUsd: Double
  let outputTokensPerSecond: Double?
  let tokensPerSolvedTask: Double?
  let secondsPerSolvedTask: Double?
  let costPerSolvedTaskUsd: Double?
}

func evaluateSolvedTaskEfficiency3392(attempts: [TaskAttempt3392]) throws -> SolvedTaskEfficiency3392 {
  guard !attempts.isEmpty, attempts.count <= 100_000,
        attempts.allSatisfy({ !$0.id.isEmpty && $0.outputTokens >= 0 && $0.wallMs.isFinite && $0.wallMs >= 0 && $0.costUsd.isFinite && $0.costUsd >= 0 }) else {
    throw fail3392("invalid_task_attempts", "Invalid task attempts")
  }
  var seen = Set<String>()
  var solved = 0
  var outputTokens = 0
  var wallMs = 0.0
  var costUsd = 0.0
  for attempt in attempts {
    guard seen.insert(attempt.id).inserted else {
      throw fail3392("duplicate_task_attempt", "Duplicate task attempt")
    }
    solved += attempt.solved ? 1 : 0
    outputTokens += attempt.outputTokens
    wallMs += attempt.wallMs
    costUsd += attempt.costUsd
  }
  let seconds = wallMs / 1_000
  let outputTokensPerSecond: Double? = seconds == 0 ? nil : Double(outputTokens) / seconds
  guard outputTokensPerSecond == nil || outputTokensPerSecond!.isFinite else {
    throw fail3392("invalid_efficiency_totals", "Invalid efficiency totals")
  }
  return SolvedTaskEfficiency3392(
    attempted: attempts.count, solved: solved, outputTokens: outputTokens,
    seconds: seconds, costUsd: costUsd, outputTokensPerSecond: outputTokensPerSecond,
    tokensPerSolvedTask: solved == 0 ? nil : Double(outputTokens) / Double(solved),
    secondsPerSolvedTask: solved == 0 ? nil : seconds / Double(solved),
    costPerSolvedTaskUsd: solved == 0 ? nil : costUsd / Double(solved))
}

enum WearVerdict3391: String, Equatable, Sendable {
  case green, amber, red
}

struct SsdSample3391: Equatable, Sendable {
  let atMs: Int
  let logicalCacheBytes: Int
  let physicalSsdBytes: Int
}

struct WearAssessment3391: Equatable, Sendable {
  let verdict: WearVerdict3391
  let reason: String?
  let writeGiBPerHour: Double?
  let amplification: Double?
}

func assessSsdWear3391(
  before: SsdSample3391,
  after: SsdSample3391,
  nowMs: Int,
  maxSampleAgeMs: Int,
  maxWriteGiBPerHour: Double,
  maxWriteAmplification: Double
) -> WearAssessment3391 {
  let elapsedMs = after.atMs - before.atMs
  let physical = after.physicalSsdBytes - before.physicalSsdBytes
  let logical = after.logicalCacheBytes - before.logicalCacheBytes
  if elapsedMs <= 0 || physical < 0 || logical < 0 || after.atMs > nowMs {
    return WearAssessment3391(verdict: .red, reason: "invalid_ssd_counter_window", writeGiBPerHour: nil, amplification: nil)
  }
  if nowMs - after.atMs > maxSampleAgeMs || elapsedMs > maxSampleAgeMs {
    return WearAssessment3391(verdict: .red, reason: "stale_ssd_counter_window", writeGiBPerHour: nil, amplification: nil)
  }
  let writeGiBPerHour = (Double(physical) / Double(1 << 30)) * (3_600_000 / Double(elapsedMs))
  let amplification: Double? = logical == 0 ? nil : Double(physical) / Double(logical)
  let utilization = max(writeGiBPerHour / maxWriteGiBPerHour, (amplification ?? 0) / maxWriteAmplification)
  let unattributedWrites = logical == 0 && physical > 0
  let verdict: WearVerdict3391 = unattributedWrites || utilization > 1 ? .red : utilization >= 0.8 ? .amber : .green
  return WearAssessment3391(
    verdict: verdict,
    reason: unattributedWrites ? "unattributed_ssd_writes" : utilization > 1 ? "ssd_wear_budget_exceeded" : nil,
    writeGiBPerHour: writeGiBPerHour,
    amplification: amplification)
}
