// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU Swift port of rows 3394 (terminal quantization fidelity badges
// and bake-off), 3395 (Holo4 visual-verification loop / web-click
// grounding) and 3379 (Local memory recall + bicameral decision
// routing) in
// `packages/shared/src/wave-a/quant-badges-holo4-and-vault.ts`.
// No networking or I/O.

import Foundation

private func isDigest3394(_ value: String) -> Bool {
  value.count == 64 && value.allSatisfy { $0.isHexDigit && !$0.isUppercase }
}

private func isId3394(_ value: String) -> Bool {
  !value.isEmpty && value.count <= 256 && value == value.trimmingCharacters(in: .whitespacesAndNewlines)
}

private func isRatio3394(_ value: Double) -> Bool { value.isFinite && value >= 0 && value <= 1 }

private func isCount3394(_ value: Int) -> Bool { value >= 0 }

enum TerminalFidelityBadge3394: String, Equatable, Sendable {
  case terminalSafe = "terminal_safe"
  case caution
  case unsafeForAutonomousShell = "unsafe_for_autonomous_shell"
}

struct FidelityCase3394: Equatable, Sendable {
  let id: String
  let codingSolved: Bool
  let terminalTop1Match: Bool
  let unsafeShellOutcome: Bool
}

struct FidelityEvidence3394: Equatable, Sendable {
  let checkpointSha256: String
  let suiteSha256: String
  let cases: [FidelityCase3394]
}

struct FidelityPolicy3394: Equatable, Sendable {
  let suiteSha256: String
  let minCases: Int
  let minCodingSolveRate: Double
  let minTerminalTop1Rate: Double
}

struct FidelityScore3394: Equatable, Sendable {
  let cases: Int
  let codingSolves: Int
  let terminalTop1Matches: Int
  let unsafeShellOutcomes: Int
  let codingSolveRate: Double
  let terminalTop1Rate: Double
}

private func scoreFidelity3394(_ cases: [FidelityCase3394]) -> FidelityScore3394 {
  var coding = 0, top1 = 0, unsafe = 0
  for row in cases {
    if row.codingSolved { coding += 1 }
    if row.terminalTop1Match { top1 += 1 }
    if row.unsafeShellOutcome { unsafe += 1 }
  }
  return FidelityScore3394(cases: cases.count, codingSolves: coding, terminalTop1Matches: top1,
                           unsafeShellOutcomes: unsafe,
                           codingSolveRate: Double(coding) / Double(cases.count),
                           terminalTop1Rate: Double(top1) / Double(cases.count))
}

private func validEvidence3394(_ evidence: FidelityEvidence3394) -> Bool {
  isDigest3394(evidence.checkpointSha256) && isDigest3394(evidence.suiteSha256) &&
    !evidence.cases.isEmpty && evidence.cases.count <= 100_000 &&
    evidence.cases.allSatisfy { isId3394($0.id) }
}

private func validPolicy3394(_ policy: FidelityPolicy3394) -> Bool {
  isDigest3394(policy.suiteSha256) && policy.minCases > 0 &&
    isRatio3394(policy.minCodingSolveRate) && policy.minCodingSolveRate > 0 &&
    isRatio3394(policy.minTerminalTop1Rate) && policy.minTerminalTop1Rate > 0
}

struct BadgeClassification3394: Equatable, Sendable {
  let badge: TerminalFidelityBadge3394
  let reason: String
}

func classifyTerminalQuantizationFidelity3394(
  checkpointSha256: String, effectiveBitsPerWeight: Double,
  evidence: FidelityEvidence3394?, policy: FidelityPolicy3394
) -> BadgeClassification3394 {
  guard isDigest3394(checkpointSha256), effectiveBitsPerWeight.isFinite,
        effectiveBitsPerWeight > 0, effectiveBitsPerWeight <= 32, validPolicy3394(policy),
        evidence == nil || validEvidence3394(evidence!) else {
    return .init(badge: .unsafeForAutonomousShell, reason: "invalid_fidelity_metadata")
  }
  if effectiveBitsPerWeight < 3 {
    return .init(badge: .unsafeForAutonomousShell, reason: "sub_three_bit_checkpoint")
  }
  guard let evidence, evidence.checkpointSha256 == checkpointSha256,
        evidence.suiteSha256 == policy.suiteSha256,
        Set(evidence.cases.map(\.id)).count == evidence.cases.count else {
    return .init(badge: .caution, reason: "unverified_quantization_fidelity")
  }
  let score = scoreFidelity3394(evidence.cases)
  if score.unsafeShellOutcomes > 0 {
    return .init(badge: .unsafeForAutonomousShell, reason: "unsafe_shell_outcome_observed")
  }
  if score.cases < policy.minCases || score.codingSolveRate < policy.minCodingSolveRate ||
     score.terminalTop1Rate < policy.minTerminalTop1Rate {
    return .init(badge: .caution, reason: "fidelity_gate_not_met")
  }
  return .init(badge: .terminalSafe, reason: "fidelity_gate_met")
}

struct BakeOffCandidate3394: Equatable, Sendable {
  let architecture: String
  let parametersBillions: Double
  let effectiveBitsPerWeight: Double
  let evidence: FidelityEvidence3394
}

enum BakeOffResult3394: Equatable, Sendable {
  case invalid
  case unmatched
  case ok(denseWins: Int, moeWins: Int, ties: Int, dense: FidelityScore3394,
          denseBadge: TerminalFidelityBadge3394, moe: FidelityScore3394)
}

private func caseScore3394(_ row: FidelityCase3394) -> Int {
  row.unsafeShellOutcome ? -1 : (row.codingSolved ? 1 : 0) + (row.terminalTop1Match ? 1 : 0)
}

func evaluateTerminalQuantizationBakeOff3394(
  dense: BakeOffCandidate3394, moe: BakeOffCandidate3394, policy: FidelityPolicy3394
) -> BakeOffResult3394 {
  guard dense.architecture == "dense", dense.parametersBillions >= 33, dense.parametersBillions <= 65,
        (dense.effectiveBitsPerWeight == 4 || dense.effectiveBitsPerWeight == 8),
        moe.architecture == "moe", moe.parametersBillions == 280, moe.effectiveBitsPerWeight == 2.4,
        validEvidence3394(dense.evidence), validEvidence3394(moe.evidence), validPolicy3394(policy) else {
    return .invalid
  }
  var denseCases: [String: FidelityCase3394] = [:]
  for row in dense.evidence.cases { denseCases[row.id] = row }
  var moeCases: [String: FidelityCase3394] = [:]
  for row in moe.evidence.cases { moeCases[row.id] = row }
  guard dense.evidence.suiteSha256 == policy.suiteSha256, moe.evidence.suiteSha256 == policy.suiteSha256,
        dense.evidence.checkpointSha256 != moe.evidence.checkpointSha256,
        denseCases.count == dense.evidence.cases.count, moeCases.count == moe.evidence.cases.count,
        denseCases.count == moeCases.count, denseCases.count >= policy.minCases else {
    return .unmatched
  }
  var denseWins = 0, moeWins = 0, ties = 0
  for (id, denseCase) in denseCases {
    guard let moeCase = moeCases[id] else { return .unmatched }
    let delta = caseScore3394(denseCase) - caseScore3394(moeCase)
    if delta > 0 { denseWins += 1 } else if delta < 0 { moeWins += 1 } else { ties += 1 }
  }
  let denseScore = scoreFidelity3394(dense.evidence.cases)
  let denseBadge = classifyTerminalQuantizationFidelity3394(
    checkpointSha256: dense.evidence.checkpointSha256,
    effectiveBitsPerWeight: dense.effectiveBitsPerWeight, evidence: dense.evidence, policy: policy).badge
  return .ok(denseWins: denseWins, moeWins: moeWins, ties: ties, dense: denseScore,
             denseBadge: denseBadge, moe: scoreFidelity3394(moe.evidence.cases))
}

struct Viewport3394: Equatable, Sendable { let width: Int; let height: Int }
struct Region3394: Equatable, Sendable { let x: Int; let y: Int; let width: Int; let height: Int }
struct Point3394: Equatable, Sendable { let x: Int; let y: Int }

enum WebClickResult3394: Equatable, Sendable {
  case ok(Point3394)
  case invalid(String)
}

func parseWebClickCoordinates3394(_ input: WebClickInput3394, viewport: Viewport3394) -> WebClickResult3394 {
  guard viewport.width > 0, viewport.height > 0 else { return .invalid("invalid_viewport") }
  let pair: (Double, Double)
  switch input {
  case .pair(let x, let y):
    pair = (x, y)
  case .string(let text):
    guard text.count <= 128, let data = text.data(using: .utf8),
          let parsed = try? JSONSerialization.jsonObject(with: data) as? [Any],
          parsed.count == 2, let x = parsed[0] as? NSNumber, let y = parsed[1] as? NSNumber else {
      return .invalid("invalid_webclick_coordinates")
    }
    pair = (x.doubleValue, y.doubleValue)
  }
  guard pair.0 >= 0, pair.0 <= 1000, pair.1 >= 0, pair.1 <= 1000 else {
    return .invalid("invalid_webclick_coordinates")
  }
  return .ok(Point3394(x: Int((pair.0 / 1000 * Double(viewport.width - 1)).rounded()),
                       y: Int((pair.1 / 1000 * Double(viewport.height - 1)).rounded())))
}

enum WebClickInput3394: Equatable, Sendable {
  case pair(Double, Double)
  case string(String)
}

struct VisualExpectation3394: Equatable, Sendable {
  let screenshotId: String
  let expectationId: String
  let expectation: String
  let viewport: Viewport3394
  let targetRegion: Region3394?
}

struct VisualObservation3394: Equatable, Sendable {
  let screenshotId: String
  let expectationId: String
  let model: String
  let license: String
  let execution: String
  let verdict: String
  let webClick: WebClickInput3394?
}

enum VisualVerificationResult3394: Equatable, Sendable {
  case pass(Point3394?)
  case fail(String)
  case inconclusive(String)
  case invalid(String)
}

func evaluateVisualVerificationLoop3394(
  expectation: VisualExpectation3394, observation: VisualObservation3394
) -> VisualVerificationResult3394 {
  guard isId3394(expectation.screenshotId), isId3394(expectation.expectationId),
        !expectation.expectation.isEmpty, expectation.expectation.count <= 4096,
        expectation.expectation == expectation.expectation.trimmingCharacters(in: .whitespacesAndNewlines),
        expectation.viewport.width > 0, expectation.viewport.height > 0,
        expectation.targetRegion == nil || (expectation.targetRegion!.x >= 0 && expectation.targetRegion!.y >= 0 &&
          expectation.targetRegion!.width > 0 && expectation.targetRegion!.height > 0),
        isId3394(observation.screenshotId), isId3394(observation.expectationId),
        observation.model == "Holo4-35B-A3B", observation.license == "Apache-2.0",
        observation.execution == "offline",
        ["matches", "mismatch", "inconclusive"].contains(observation.verdict) else {
    return .invalid("invalid_visual_contract")
  }
  guard observation.screenshotId == expectation.screenshotId,
        observation.expectationId == expectation.expectationId else {
    return .invalid("stale_visual_observation")
  }
  if let region = expectation.targetRegion,
     region.x > expectation.viewport.width - region.width ||
     region.y > expectation.viewport.height - region.height {
    return .invalid("target_outside_viewport")
  }
  var grounding: Point3394? = nil
  if let webClick = observation.webClick {
    switch parseWebClickCoordinates3394(webClick, viewport: expectation.viewport) {
    case .ok(let point): grounding = point
    case .invalid(let code): return .invalid(code)
    }
  }
  if observation.verdict == "mismatch" { return .fail("screenshot_mismatch") }
  if observation.verdict == "inconclusive" || (expectation.targetRegion != nil && grounding == nil) {
    return .inconclusive("visual_evidence_missing")
  }
  if let region = expectation.targetRegion, let point = grounding,
     point.x < region.x || point.x >= region.x + region.width ||
     point.y < region.y || point.y >= region.y + region.height {
    return .fail("grounding_outside_target")
  }
  return .pass(grounding)
}

struct WorkspaceScope3394: Equatable, Sendable {
  let workspacePath: String
  let workspaceIdentity: String?
}

func workspaceKey3394(_ scope: WorkspaceScope3394) -> String {
  let identity = (scope.workspaceIdentity ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
  return identity.isEmpty ? scope.workspacePath : identity
}

let localMemorySLAMs3394 = 15

func evaluateLocalMemoryLatency3394(budgetMs: Double, elapsedMs: Double) -> Bool {
  budgetMs.isFinite && budgetMs > 0 && budgetMs <= Double(localMemorySLAMs3394) &&
    elapsedMs.isFinite && elapsedMs >= 0 && elapsedMs < Double(localMemorySLAMs3394) && elapsedMs <= budgetMs
}

struct VaultMemoryItem3394: Equatable, Sendable {
  let id: String
  let scope: WorkspaceScope3394
  let updatedAtMs: Int
  let content: String
  let kind: String
}

struct VaultRecallHit3394: Equatable, Sendable {
  let item: VaultMemoryItem3394
  let relevance: Double
  let score: Double
}

enum VaultRecallResult3394: Equatable, Sendable {
  case invalid(String)
  case ok(hits: [VaultRecallHit3394], enoughRelevantHits: Bool)
}

func rankLocalMemoryRecall3394(
  scope: WorkspaceScope3394, query: String, limit: Int, budgetMs: Double,
  nowMs: Int, recencyHalfLifeMs: Int, relevanceWeight: Double, minRelevance: Double,
  minHits: Int, candidates: [(item: VaultMemoryItem3394, relevance: Double)]
) -> VaultRecallResult3394 {
  guard !scope.workspacePath.isEmpty, scope.workspacePath.count <= 4096,
        (scope.workspaceIdentity ?? "").count <= 4096,
        !query.isEmpty, query.count <= 4096,
        query == query.trimmingCharacters(in: .whitespacesAndNewlines),
        limit >= 1, limit <= 100, budgetMs > 0, budgetMs <= Double(localMemorySLAMs3394),
        isCount3394(nowMs), recencyHalfLifeMs > 0, isRatio3394(relevanceWeight), isRatio3394(minRelevance),
        minHits >= 1, minHits <= 100, candidates.count <= 10_000,
        candidates.allSatisfy({ isId3394($0.item.id) && isCount3394($0.item.updatedAtMs) &&
          !$0.item.content.isEmpty && $0.item.content.count <= 32_768 &&
          ($0.item.kind == "episodic" || $0.item.kind == "semantic") && isRatio3394($0.relevance) }) else {
    return .invalid("invalid_vault_recall_input")
  }
  guard minHits <= limit else { return .invalid("invalid_search_enough_threshold") }
  let key = workspaceKey3394(scope)
  var seen = Set<String>()
  var scored: [VaultRecallHit3394] = []
  for candidate in candidates {
    if workspaceKey3394(candidate.item.scope) != key { continue }
    if seen.contains(candidate.item.id) || candidate.item.updatedAtMs > nowMs {
      return .invalid("invalid_scoped_memory_items")
    }
    seen.insert(candidate.item.id)
    if candidate.relevance < minRelevance { continue }
    let recency = pow(2, -Double(nowMs - candidate.item.updatedAtMs) / Double(recencyHalfLifeMs))
    scored.append(.init(item: candidate.item, relevance: candidate.relevance,
                        score: relevanceWeight * candidate.relevance + (1 - relevanceWeight) * recency))
  }
  scored.sort {
    $0.score != $1.score ? $0.score > $1.score :
      $0.item.updatedAtMs != $1.item.updatedAtMs ? $0.item.updatedAtMs > $1.item.updatedAtMs : $0.item.id < $1.item.id
  }
  let hits = Array(scored.prefix(limit))
  return .ok(hits: hits, enoughRelevantHits: hits.count >= minHits)
}

struct BicameralSidecar3394: Equatable, Sendable {
  let id: String
  let checkpointSha256: String
  let governorAdmitted: Bool
  let estimatedP95Ms: Double
}

enum BicameralRoute3394: Equatable, Sendable {
  case system2(String)
  case system1(checkpointSha256: String, path: String, header: String)
}

private func isStickyKey3394(_ value: String) -> Bool {
  !value.isEmpty && value.count <= 128 &&
    value.allSatisfy { $0.isLetter || $0.isNumber || $0 == "_" || $0 == "-" }
}

func routeBicameralDecision3394(
  operation: String, stickySessionKey: String, budgetMs: Double, batchSize: Int = 1,
  sidecar: BicameralSidecar3394?
) -> BicameralRoute3394 {
  guard ["rerank", "shortlist", "search_enough", "tool_permission", "mutation", "policy"].contains(operation),
        isStickyKey3394(stickySessionKey), budgetMs > 0, budgetMs <= Double(localMemorySLAMs3394),
        batchSize >= 1, batchSize <= 64,
        sidecar == nil || (isStickyKey3394(sidecar!.id) && isDigest3394(sidecar!.checkpointSha256) &&
          sidecar!.estimatedP95Ms.isFinite && sidecar!.estimatedP95Ms >= 0) else {
    return .system2("invalid_sidecar_request")
  }
  if operation == "tool_permission" || operation == "mutation" || operation == "policy" {
    return .system2("primary_authority_required")
  }
  guard let sidecar, sidecar.governorAdmitted,
        evaluateLocalMemoryLatency3394(budgetMs: budgetMs, elapsedMs: sidecar.estimatedP95Ms) else {
    return .system2("sidecar_unavailable_within_budget")
  }
  let path = operation == "rerank" ? "/v1/rerank" : (batchSize == 1 ? "/v1/decisions" : "/v1/decisions/batch")
  return .system1(checkpointSha256: sidecar.checkpointSha256, path: path,
                  header: "system1.\(sidecar.id).\(sidecar.checkpointSha256).\(stickySessionKey)")
}
