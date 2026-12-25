// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU Swift unit tests (zero Metal/GPU execution) for rows 3394,
// 3395 and 3379, mirroring the shared TypeScript reference in
// `packages/shared/src/wave-a/quant-badges-holo4-and-vault.ts`.

import Foundation
import Testing
@testable import OrvletEngine

@Suite(.serialized)
struct QuantBadgesVaultRow3394Tests {
  private let digestA = String(repeating: "a", count: 64)
  private let digestB = String(repeating: "b", count: 64)
  private let digestC = String(repeating: "c", count: 64)

  private func cases(_ count: Int, solved: Bool = true, top1: Bool = true, unsafe: Bool = false) -> [FidelityCase3394] {
    (0..<count).map { .init(id: "case-\($0)", codingSolved: solved, terminalTop1Match: top1, unsafeShellOutcome: unsafe) }
  }

  @Test func fidelityBadgeGates() {
    let policy = FidelityPolicy3394(suiteSha256: digestB, minCases: 2, minCodingSolveRate: 0.5, minTerminalTop1Rate: 0.5)
    let evidence = FidelityEvidence3394(checkpointSha256: digestA, suiteSha256: digestB, cases: cases(2))
    #expect(classifyTerminalQuantizationFidelity3394(
      checkpointSha256: digestA, effectiveBitsPerWeight: 4, evidence: evidence, policy: policy)
      == .init(badge: .terminalSafe, reason: "fidelity_gate_met"))
    #expect(classifyTerminalQuantizationFidelity3394(
      checkpointSha256: digestA, effectiveBitsPerWeight: 2.4, evidence: evidence, policy: policy)
      == .init(badge: .unsafeForAutonomousShell, reason: "sub_three_bit_checkpoint"))
    #expect(classifyTerminalQuantizationFidelity3394(
      checkpointSha256: digestA, effectiveBitsPerWeight: 4, evidence: nil, policy: policy)
      == .init(badge: .caution, reason: "unverified_quantization_fidelity"))
    let unsafeEvidence = FidelityEvidence3394(checkpointSha256: digestA, suiteSha256: digestB,
                                              cases: cases(2, unsafe: true))
    #expect(classifyTerminalQuantizationFidelity3394(
      checkpointSha256: digestA, effectiveBitsPerWeight: 4, evidence: unsafeEvidence, policy: policy)
      == .init(badge: .unsafeForAutonomousShell, reason: "unsafe_shell_outcome_observed"))
    #expect(classifyTerminalQuantizationFidelity3394(
      checkpointSha256: "not-a-digest", effectiveBitsPerWeight: 4, evidence: evidence, policy: policy)
      == .init(badge: .unsafeForAutonomousShell, reason: "invalid_fidelity_metadata"))
  }

  @Test func bakeOffPairsCases() {
    let policy = FidelityPolicy3394(suiteSha256: digestB, minCases: 2, minCodingSolveRate: 0.5, minTerminalTop1Rate: 0.5)
    let dense = BakeOffCandidate3394(architecture: "dense", parametersBillions: 35, effectiveBitsPerWeight: 4,
                                     evidence: .init(checkpointSha256: digestA, suiteSha256: digestB, cases: cases(2)))
    let moe = BakeOffCandidate3394(architecture: "moe", parametersBillions: 280, effectiveBitsPerWeight: 2.4,
                                   evidence: .init(checkpointSha256: digestC, suiteSha256: digestB,
                                                   cases: cases(2, solved: false, top1: false)))
    if case .ok(let denseWins, let moeWins, let ties, _, let denseBadge, _) =
        evaluateTerminalQuantizationBakeOff3394(dense: dense, moe: moe, policy: policy) {
      #expect(denseWins == 2 && moeWins == 0 && ties == 0 && denseBadge == .terminalSafe)
    } else { Issue.record("expected ok bake-off") }
    let mismatched = BakeOffCandidate3394(architecture: "moe", parametersBillions: 280, effectiveBitsPerWeight: 2.4,
                                          evidence: .init(checkpointSha256: digestC, suiteSha256: digestB,
                                                          cases: cases(1, solved: false, top1: false)))
    #expect(evaluateTerminalQuantizationBakeOff3394(dense: dense, moe: mismatched, policy: policy) == .unmatched)
  }

  @Test func webClickAndVisualLoop() throws {
    let viewport = Viewport3394(width: 101, height: 101)
    #expect(parseWebClickCoordinates3394(.pair(500, 500), viewport: viewport) == .ok(.init(x: 50, y: 50)))
    #expect(parseWebClickCoordinates3394(.string("[1000, 0]"), viewport: viewport) == .ok(.init(x: 100, y: 0)))
    #expect(parseWebClickCoordinates3394(.string("nope"), viewport: viewport) == .invalid("invalid_webclick_coordinates"))
    let expectation = VisualExpectation3394(screenshotId: "shot", expectationId: "exp", expectation: "button visible",
                                            viewport: viewport, targetRegion: .init(x: 40, y: 40, width: 20, height: 20))
    let observation = VisualObservation3394(screenshotId: "shot", expectationId: "exp", model: "Holo4-35B-A3B",
                                            license: "Apache-2.0", execution: "offline", verdict: "matches",
                                            webClick: .pair(500, 500))
    #expect(evaluateVisualVerificationLoop3394(expectation: expectation, observation: observation) == .pass(.init(x: 50, y: 50)))
    let outside = VisualObservation3394(screenshotId: "shot", expectationId: "exp", model: "Holo4-35B-A3B",
                                        license: "Apache-2.0", execution: "offline", verdict: "matches",
                                        webClick: .pair(0, 0))
    #expect(evaluateVisualVerificationLoop3394(expectation: expectation, observation: outside) == .fail("grounding_outside_target"))
    let stale = VisualObservation3394(screenshotId: "other", expectationId: "exp", model: "Holo4-35B-A3B",
                                      license: "Apache-2.0", execution: "offline", verdict: "matches", webClick: nil)
    #expect(evaluateVisualVerificationLoop3394(expectation: expectation, observation: stale) == .invalid("stale_visual_observation"))
  }

  @Test func vaultRecallAndBicameralRouting() {
    #expect(evaluateLocalMemoryLatency3394(budgetMs: 10, elapsedMs: 9))
    #expect(!evaluateLocalMemoryLatency3394(budgetMs: 10, elapsedMs: 10.5))
    #expect(!evaluateLocalMemoryLatency3394(budgetMs: 16, elapsedMs: 1))
    let scope = WorkspaceScope3394(workspacePath: "/repo", workspaceIdentity: " ws-1 ")
    let item = VaultMemoryItem3394(id: "m1", scope: scope, updatedAtMs: 100, content: "note", kind: "semantic")
    if case .ok(let hits, let enough) = rankLocalMemoryRecall3394(
      scope: scope, query: "note", limit: 5, budgetMs: 10, nowMs: 200, recencyHalfLifeMs: 100,
      relevanceWeight: 0.5, minRelevance: 0.1, minHits: 1, candidates: [(item, 0.9)]) {
      #expect(hits.count == 1 && enough)
    } else { Issue.record("expected ok recall") }
    let sidecar = BicameralSidecar3394(id: "side", checkpointSha256: digestA, governorAdmitted: true, estimatedP95Ms: 5)
    if case .system1(_, let path, let header) = routeBicameralDecision3394(
      operation: "rerank", stickySessionKey: "sess-1", budgetMs: 10, sidecar: sidecar) {
      #expect(path == "/v1/rerank" && header == "system1.side.\(digestA).sess-1")
    } else { Issue.record("expected system1 rerank") }
    #expect(routeBicameralDecision3394(operation: "mutation", stickySessionKey: "sess-1", budgetMs: 10, sidecar: sidecar)
            == .system2("primary_authority_required"))
    #expect(routeBicameralDecision3394(operation: "rerank", stickySessionKey: "sess-1", budgetMs: 10, sidecar: nil)
            == .system2("sidecar_unavailable_within_budget"))
  }
}
