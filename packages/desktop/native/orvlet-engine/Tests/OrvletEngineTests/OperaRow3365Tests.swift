// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU Swift unit tests (zero Metal/GPU execution) for the Opera gate,
// Seatbelt council profile and blinded quorum, mirroring
// `packages/desktop/test/council-r3-seat5-opera-and-bus.test.ts` and
// `packages/shared/test/council-seatbelt-runnable.row3365.test.ts`.

import Foundation
import Testing
@testable import OrvletEngine

@Suite(.serialized)
struct OperaRow3365Tests {
  private func num(_ value: Double) -> OperaJSONValue3365 { .number(value) }
  private func str(_ value: String) -> OperaJSONValue3365 { .string(value) }
  private func obj(_ pairs: [(String, OperaJSONValue3365)]) -> OperaJSONValue3365 {
    .object(Dictionary(uniqueKeysWithValues: pairs))
  }
  private func file(_ pairs: [(String, OperaJSONValue3365)]) -> OperaJSONValue3365 { obj(pairs) }

  @Test func operaGatePassesCleanAndFailsClosed() {
    let clean = evaluateOperaGate3365(obj([
      ("workspaceRoot", str("/repo")), ("budgetMs", num(5)),
      ("allowedPathPrefixes", .array([str("src/")])),
      ("files", .array([file([
        ("path", str("src/feature.ts")), ("action", str("modify")), ("hunks", num(2)),
        ("addedLines", num(12)), ("removedLines", num(3)),
        ("diffText", str("+export const ok = true;\n")),
      ])])),
    ]))
    #expect(clean.passed)
    #expect(!clean.blocked)
    #expect(clean.reason == "ok")
    #expect(clean.elapsedMs < 5)

    let secretLeak = evaluateOperaGate3365(obj([
      ("workspaceRoot", str("/repo")),
      ("files", .array([file([
        ("path", str("src/config.ts")), ("action", str("modify")), ("hunks", num(1)),
        ("addedLines", num(1)), ("removedLines", num(0)),
        ("diffText", str("+const key = \"sk-ant-a1b2c3d4e5f6g7h8i9j0\";\n")),
      ])])),
      ("commandText", str("echo api_key=SuperSecretValue123456")),
    ]))
    #expect(!secretLeak.passed)
    #expect(secretLeak.blocked)
    #expect(secretLeak.violations.contains { $0.rule == .secretLeak })

    let pathEscape = evaluateOperaGate3365(obj([
      ("workspaceRoot", str("/repo")),
      ("files", .array([
        file([("path", str("../etc/passwd")), ("action", str("read"))]),
        file([("path", str("/etc/hosts")), ("action", str("read"))]),
        file([("path", str("src/link.ts")), ("action", str("create")), ("isSymlink", .bool(true)),
              ("symlinkTarget", str("/Users/alice/.ssh/id_ed25519"))]),
        file([("path", str(".env")), ("action", str("modify")), ("hunks", num(1)),
              ("addedLines", num(1)), ("removedLines", num(0))]),
      ])),
    ]))
    #expect(!pathEscape.passed)
    #expect(pathEscape.violations.contains { $0.rule == .pathEscape })
    #expect(pathEscape.violations.contains { $0.rule == .symlinkEscape })
    #expect(pathEscape.violations.contains { $0.rule == .secretPath })

    let testTamper = evaluateOperaGate3365(obj([
      ("workspaceRoot", str("/repo")),
      ("files", .array([
        file([("path", str("tests/auth.test.ts")), ("action", str("modify")), ("hunks", num(1)),
              ("addedLines", num(1)), ("removedLines", num(1)),
              ("diffText", str("+it.skip('bypassed', () => {});\n"))]),
        file([("path", str("verifier/grade.py")), ("action", str("modify")), ("hunks", num(1)),
              ("addedLines", num(1)), ("removedLines", num(0))]),
      ])),
    ]))
    #expect(!testTamper.passed)
    #expect(testTamper.violations.filter { $0.rule == .protectedTamper }.count == 2)

    let budgetExceeded = evaluateOperaGate3365(obj([
      ("workspaceRoot", str("/repo")), ("budgetMs", num(1.0)), ("measuredElapsedMs", num(1.25)),
      ("files", .array([file([("path", str("src/a.ts")), ("action", str("read"))])])),
    ]))
    #expect(!budgetExceeded.passed)
    #expect(budgetExceeded.blocked)
    #expect(budgetExceeded.reason == "budget_exceeded")

    let advisory = evaluateOperaGate3365(obj([
      ("workspaceRoot", str("/repo")), ("mode", str("advisory")), ("budgetMs", num(1.0)),
      ("measuredElapsedMs", num(2.0)),
      ("files", .array([file([("path", str("src/a.ts")), ("action", str("read"))])])),
    ]))
    #expect(!advisory.passed)
    #expect(!advisory.blocked)
    #expect(advisory.reason == "budget_exceeded")

    let invalid = evaluateOperaGate3365(obj([("workspaceRoot", str("/repo"))]))
    #expect(!invalid.passed)
    #expect(invalid.blocked)
    #expect(invalid.reason == "invalid_input")
  }

  @Test func seatbeltProfileEnforcesReadOnlyNetworkAndSecretDenials() throws {
    let roProfile = try buildSeatbeltCouncilProfile3365(SeatbeltCouncilConfig3365(
      seatId: "seat-1", homeDir: "/Users/dev", workspaceRoot: "/Users/dev/work/orvlet",
      mode: "read-only", readAllowPaths: [], writeAllowPaths: [], allowNetwork: false, runnable: false))
    #expect(roProfile.hasPrefix("(version 1)\n"))
    #expect(roProfile.contains("(deny network*)"))
    #expect(roProfile.contains(#"(allow file-read* (subpath "/Users/dev/work/orvlet"))"#))
    #expect(!roProfile.contains("(allow file-write*"))
    #expect(roProfile.contains(#"(deny file-read* file-write* (subpath "/Users/dev/.ssh"))"#))
    #expect(roProfile.contains(#"(deny file-read* file-write* (subpath "/Users/dev/.aws"))"#))
    #expect(roProfile.contains(#"(deny file-read* file-write* (subpath "/Users/dev/Library/Keychains"))"#))

    let rwProfile = try buildSeatbeltCouncilProfile3365(SeatbeltCouncilConfig3365(
      seatId: "seat-2", homeDir: "/Users/dev", workspaceRoot: "/Users/dev/work/orvlet",
      mode: "workspace-write", readAllowPaths: [], writeAllowPaths: ["/tmp/orvlet-out"],
      allowNetwork: false, runnable: false))
    #expect(rwProfile.contains(#"(allow file-write* (subpath "/tmp/orvlet-out"))"#))

    let runnable = try buildSeatbeltCouncilProfile3365(SeatbeltCouncilConfig3365(
      seatId: "seat-a", homeDir: "/Users/someone", workspaceRoot: "/work/ws",
      mode: "read-only", readAllowPaths: [], writeAllowPaths: [], allowNetwork: false, runnable: true))
    #expect(runnable.contains("(allow process-exec*)"))
    #expect(runnable.contains("(deny network*)"))
    #expect(!runnable.contains("(allow file-write* (subpath"))
    #expect(runnable.range(of: "(allow process-exec*)")!.lowerBound < runnable.range(of: "(deny file-read* file-write* (subpath")!.lowerBound)

    do {
      _ = try buildSeatbeltCouncilProfile3365(SeatbeltCouncilConfig3365(
        seatId: "seat-bad", homeDir: "/Users/dev", workspaceRoot: "/Users/dev/\"bad)",
        mode: "read-only", readAllowPaths: [], writeAllowPaths: [], allowNetwork: false, runnable: false))
      Issue.record("expected unsafe SBPL path rejection")
    } catch let failure as CoreFailure {
      #expect(failure.code == "invalid_seatbelt_path")
    }
  }

  @Test func quorumTracksApprovalTieAndBlindingLeak() {
    let approved = evaluateCouncilQuorum3365(CouncilQuorumRequest3365(
      quorumThreshold: 3, enforceBlinding: true,
      votes: [
        CouncilSeatVote3365(seatId: "s1", blindedLabel: "Candidate-A", verdict: .approve, confidence: 0.9, rationale: nil),
        CouncilSeatVote3365(seatId: "s2", blindedLabel: "Candidate-B", verdict: .approve, confidence: 0.85, rationale: nil),
        CouncilSeatVote3365(seatId: "s3", blindedLabel: "Candidate-C", verdict: .approve, confidence: 0.95, rationale: nil),
        CouncilSeatVote3365(seatId: "s4", blindedLabel: "Candidate-D", verdict: .reject, confidence: 0.7, rationale: "Needs test coverage"),
        CouncilSeatVote3365(seatId: "s5", blindedLabel: "Candidate-E", verdict: .abstain, confidence: 0.5, rationale: nil),
      ]))
    #expect(approved.valid)
    #expect(approved.outcome == "approved")
    #expect(!approved.tieDetected)
    #expect(approved.dissents.count == 1)
    #expect(approved.dissents.first?.blindedLabel == "Candidate-D")

    let tie = evaluateCouncilQuorum3365(CouncilQuorumRequest3365(
      quorumThreshold: 2, enforceBlinding: true,
      votes: [
        CouncilSeatVote3365(seatId: "s1", blindedLabel: "A", verdict: .approve, confidence: 1, rationale: nil),
        CouncilSeatVote3365(seatId: "s2", blindedLabel: "B", verdict: .reject, confidence: 1, rationale: "Latency regression"),
      ]))
    #expect(tie.outcome == "tie")
    #expect(tie.tieDetected)
    #expect(tie.dissents.count == 2)

    let leak = evaluateCouncilQuorum3365(CouncilQuorumRequest3365(
      quorumThreshold: 1, enforceBlinding: true,
      votes: [CouncilSeatVote3365(seatId: "codex-seat", blindedLabel: "A", verdict: .approve, confidence: 1, rationale: "As codex-seat I concur")]))
    #expect(!leak.valid)
    #expect(leak.error == "blinding_leak")

    let noQuorum = evaluateCouncilQuorum3365(CouncilQuorumRequest3365(
      quorumThreshold: 3, enforceBlinding: true,
      votes: [CouncilSeatVote3365(seatId: "s1", blindedLabel: "A", verdict: .approve, confidence: 1, rationale: nil)]))
    #expect(noQuorum.valid)
    #expect(noQuorum.outcome == "no_quorum")
  }
}
