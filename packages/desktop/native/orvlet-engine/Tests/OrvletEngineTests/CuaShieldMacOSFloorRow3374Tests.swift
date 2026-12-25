// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU Swift unit tests (zero Metal/GPU execution) for the Computer Use
// takeover shield, CUA model precedence, grounding-profile cache and
// macOS deployment-floor auditor, mirroring
// `packages/shared/test/council-r2-seat2-wave-a2.test.ts`.

import Foundation
import Testing
@testable import OrvletEngine

@Suite(.serialized)
struct CuaShieldMacOSFloorRow3374Tests {
  private let target = WindowTarget3374(agent: "seat", windowId: "w1", settled: true,
                                        captureExcluded: true, frontmostFallback: false,
                                        confirmed: false, lockApp: true)
  private let input = Action3374(accessibility: true, keyboard: true, pointerHitsTarget: true,
                                 key: nil, modifiers: nil, menu: nil, needsApproval: false)
  private let manifest = FloorSource3374(
    path: "Package.swift", text: "let p = Package(platforms: [.iOS(.v16), .macOS(.v15)])")

  @Test func shieldWaitsForCaptureExclusionAndConfirmedFallback() throws {
    let ctl = try ComputerUseController3374(timeoutMs: 10)
    for patch in [
      WindowTarget3374(agent: "seat", windowId: "w1", settled: false, captureExcluded: true,
                       frontmostFallback: false, confirmed: false, lockApp: true),
      WindowTarget3374(agent: "seat", windowId: "w1", settled: true, captureExcluded: false,
                       frontmostFallback: false, confirmed: false, lockApp: true),
      WindowTarget3374(agent: "seat", windowId: "w1", settled: true, captureExcluded: true,
                       frontmostFallback: true, confirmed: false, lockApp: true),
      WindowTarget3374(agent: "seat", windowId: "", settled: true, captureExcluded: true,
                       frontmostFallback: false, confirmed: false, lockApp: true),
    ] {
      #expect(throws: (any Error).self) { _ = try ctl.start(patch, now: 0) }
      #expect(ctl.state.lease == nil)
    }
    let lease = try ctl.start(WindowTarget3374(agent: "seat", windowId: "w1", settled: true,
                                               captureExcluded: true, frontmostFallback: true,
                                               confirmed: true, lockApp: true), now: 0)
    #expect(lease.locked)
    #expect(throws: (any Error).self) { _ = try ctl.start(target, now: 1) }
    #expect(try planInputRung3374(InputCapability3374(accessibility: true, keyboard: true, pointerHitsTarget: true)) == .accessibility)
    #expect(try planInputRung3374(InputCapability3374(accessibility: false, keyboard: true, pointerHitsTarget: true)) == .keyboardShortcut)
    #expect(try planInputRung3374(InputCapability3374(accessibility: false, keyboard: false, pointerHitsTarget: true)) == .syntheticPointer)
    #expect(throws: (any Error).self) {
      _ = try planInputRung3374(InputCapability3374(accessibility: false, keyboard: false, pointerHitsTarget: false))
    }
  }

  @Test func globalEscClearsApprovalAndWorkingAndRejectsLateCallbacks() throws {
    for kind in ["approve", "working"] {
      let ctl = try ComputerUseController3374(timeoutMs: 10)
      let lease = try ctl.start(target, now: 0)
      let action = try ctl.prepare(lease, Action3374(accessibility: true, keyboard: true,
                                                     pointerHitsTarget: true, key: "Q",
                                                     modifiers: ["shift", "command"], menu: nil,
                                                     needsApproval: false), now: 1)
      #expect(throws: (any Error).self) { _ = try ctl.dispatch(lease, action, now: 1) }
      if kind == "working" {
        try ctl.approve(lease, action, now: 1)
        _ = try ctl.dispatch(lease, action, now: 2)
      }
      ctl.stop()
      ctl.stop()
      let replacement = try ctl.start(WindowTarget3374(agent: "seat", windowId: "w1", settled: true,
                                                       captureExcluded: true, frontmostFallback: false,
                                                       confirmed: false, lockApp: false), now: 3)
      ctl.targetLost(lease)
      #expect(ctl.state.lease === replacement)
      #expect(ctl.state.action == nil)
      #expect(throws: (any Error).self) { try ctl.approve(lease, action, now: 4) }
      #expect(throws: (any Error).self) { try ctl.verified(lease, action, true, now: 4) }
      ctl.targetLost(replacement)
      #expect(ctl.state.lease == nil)
    }
  }

  @Test func perActionConfirmationWatchdogAndVerifiedCompletion() throws {
    let ctl = try ComputerUseController3374(timeoutMs: 10)
    let lease = try ctl.start(target, now: 0)
    let changes: [Action3374] = [
      Action3374(accessibility: true, keyboard: true, pointerHitsTarget: true, key: "Return",
                 modifiers: ["cmd"], menu: nil, needsApproval: false),
      Action3374(accessibility: true, keyboard: true, pointerHitsTarget: true, key: "Delete",
                 modifiers: ["command", "shift"], menu: nil, needsApproval: false),
      Action3374(accessibility: true, keyboard: true, pointerHitsTarget: true, key: "Esc",
                 modifiers: ["option", "cmd"], menu: nil, needsApproval: false),
      Action3374(accessibility: true, keyboard: true, pointerHitsTarget: true, key: "⌘⇧Q",
                 modifiers: nil, menu: nil, needsApproval: false),
      Action3374(accessibility: true, keyboard: true, pointerHitsTarget: true, key: "opt+meta+esc",
                 modifiers: nil, menu: nil, needsApproval: false),
      Action3374(accessibility: true, keyboard: true, pointerHitsTarget: true, key: nil,
                 modifiers: nil, menu: "Force Quit Finder", needsApproval: false),
      Action3374(accessibility: true, keyboard: true, pointerHitsTarget: true, key: nil,
                 modifiers: nil, menu: "Restart…", needsApproval: false),
    ]
    for change in changes {
      let a = try ctl.prepare(lease, change, now: 1)
      #expect(a.approvalRequired)
      #expect(throws: (any Error).self) { try ctl.approve(lease, PreparedAction3374(rung: .accessibility, windowId: "w1", approvalRequired: true, input: change), now: 1) }
      try ctl.approve(lease, a, now: 1)
      _ = try ctl.dispatch(lease, a, now: 1)
      #expect(throws: (any Error).self) { _ = try ctl.prepare(lease, input, now: 1) }
      try ctl.verified(lease, a, true, now: 1)
    }
    try ctl.heartbeat(lease, now: 8)
    #expect(ctl.watchdog(17) == false)
    let action = try ctl.prepare(lease, input, now: 17)
    _ = try ctl.dispatch(lease, action, now: 17)
    #expect(throws: (any Error).self) { try ctl.verified(lease, action, true, now: 18) }
    #expect(ctl.state.lease == nil)
    let next = try ctl.start(target, now: 20)
    let a = try ctl.prepare(next, input, now: 20)
    _ = try ctl.dispatch(next, a, now: 20)
    try ctl.verified(next, a, false, now: 21)
    #expect(ctl.state.lease == nil)
  }

  @Test func cuaModelPrecedenceFailsClosed() throws {
    let available: Set<String> = ["agent", "global", "chat"]
    #expect(try selectComputerUseModel3374(agent: "agent", global: "global", chat: "chat", available: available) == "agent")
    #expect(try selectComputerUseModel3374(agent: nil, global: "global", chat: "chat", available: available) == "global")
    #expect(try selectComputerUseModel3374(agent: nil, global: nil, chat: "chat", available: available) == "chat")
    #expect(throws: (any Error).self) {
      _ = try selectComputerUseModel3374(agent: "missing", global: "global", chat: "chat", available: available)
    }
  }

  @Test func availabilityScopesElseBranchesGuardAndStringLiterals() throws {
    let lines = ["/* nested /* mark */ ModernAPI */", "let s = #\"ModernAPI {\"#", "ModernAPI()",
                 "if #available(macOS 27.0, *) { if ready { ModernAPI() } } else { ModernAPI() }",
                 "@available(macOS 27, *) func newOnly() { ModernAPI() }", "func run() {",
                 " guard #available(macOS 27, *) else { ModernAPI(); return }", " ModernAPI()", "}", "ModernAPI()",
                 "if #available(macOS 26, *) { ModernAPI() }"]
    let files = [FloorSource3374(path: "B.swift", text: lines.joined(separator: "\n")),
                 FloorSource3374(path: "A.swift", text: "ModernAPI()")]
    let report = try auditMacOSFloor3374(manifest, files, ["ModernAPI"])
    let reversed = try auditMacOSFloor3374(manifest, Array(files.reversed()), ["ModernAPI"])
    #expect(report == reversed)
    #expect(report.floor == "15")
    #expect(report.review.isEmpty)
    #expect(report.unguarded.map { [$0.path, String($0.line)] } == [
      ["A.swift", "1"], ["B.swift", "3"], ["B.swift", "4"], ["B.swift", "7"], ["B.swift", "10"], ["B.swift", "11"],
    ])
    #expect(report.targets.map(\.status) == ["blocked", "blocked", "clear-for-scanned-inputs"])
  }

  @Test func unknownManifestExpressionsAndUnclosedInterpolationRequireReview() throws {
    for text in ["// platforms: [.macOS(.v15)]", "let p = Package(platforms: configured)",
                 "Other(platforms: [.macOS(.v15)]); Package()", "let p = Package(platforms: [.macOS(minimum)])",
                 "let p = Package(platforms: [.macOS(v15)])"] {
      let report = try auditMacOSFloor3374(FloorSource3374(path: manifest.path, text: text), [])
      #expect(report.targets[0].status == "review")
    }
    let report = try auditMacOSFloor3374(manifest, [FloorSource3374(path: "A.swift", text: "print(\"\\(format(\"ok\")")])
    #expect(report.review.first?.line == 1)
    #expect(report.targets[0].status == "review")
    let quoted = try auditMacOSFloor3374(
      FloorSource3374(path: "Package.swift", text: "Package(platforms: [.macOS(\"26.1\")])"), [])
    #expect(quoted.targets[1].belowFloor == true)
  }

  @Test func displayedPlatformClauseComesFromParsedManifest() throws {
    let text = "// Old deployment: .macOS(\"27.0\")\n" + manifest.text
    let report = try auditMacOSFloor3374(FloorSource3374(path: manifest.path, text: text), [])
    #expect(report.floor == "15")
    #expect(report.floorClause == ".macOS(.v15)")
  }

  @Test func literalTextHiddenWhileInterpolationIsAuditedAtExactLine() throws {
    let lines = [
      "// ModernAPI() \"quoted comment\"",
      "let text = \"\"\"",
      "Literal ModernAPI { }",
      "\"\"\"",
      "let pattern = #/ModernAPI [{} \"]/#",
      ##"let rawText = #"\(ModernAPI()) \#(format("ModernAPI"))"#"##,
      #"let nested = "\(format("ModernAPI") + "\(current.variant.displayName)")""#,
      "let multiline = #\"\"\"",
      ##"stage \#(render("##,
      "  ModernAPI()",
      "))",
      "\"\"\"#",
      "ModernAPI()",
    ]
    let report = try auditMacOSFloor3374(manifest,
                                         [FloorSource3374(path: "A.swift", text: lines.joined(separator: "\n"))],
                                         ["ModernAPI", "variant.displayName"])
    #expect(report.review.isEmpty)
    #expect(report.unguarded.map { "\($0.line):\($0.symbol)" } == ["7:variant.displayName", "10:ModernAPI", "13:ModernAPI"])
  }

  @Test func macOS26CatalogUsesTokenScopesForInterpolation() throws {
    let text = [
      #"if #available(macOS 26, *) { print("\(SpeechAnalyzer())") } else { print("\(SpeechAnalyzer())") }"#,
      #"func ready() { guard #available(macOS 26, *) else { return }; print("\(SpeechAnalyzer())") }"#,
      #"let literal = "SpeechAnalyzer()""#,
    ].joined(separator: "\n")
    let report = try auditMacOSFloor3374(manifest, [FloorSource3374(path: "A.swift", text: text)],
                                         ["SpeechAnalyzer"], 26)
    #expect(report.review.isEmpty)
    #expect(report.unguarded.map(\.line) == [1])
    #expect(report.guarded.map(\.line) == [1, 2])
    #expect(report.targets.map(\.status) == ["blocked", "clear-for-scanned-inputs", "clear-for-scanned-inputs"])
  }

  @Test func crossFileDeclarationsAndConditionalCompilationPreserveFloor() throws {
    let sources = [
      FloorSource3374(path: "Type.swift", text: "@available(macOS 27, *) public struct NewType {}"),
      FloorSource3374(path: "Use.swift", text: [
        "func run() {", "#if FEATURE", "guard #available(macOS 27, *) else { return }",
        "NewType()", "#else", "NewType()", "#endif", "NewType()", "}",
      ].joined(separator: "\n")),
    ]
    let audit = try auditMacOSFloor3374(manifest, sources)
    #expect(audit.unguarded.map { [$0.path, String($0.line), $0.symbol] } == [
      ["Use.swift", "6", "NewType"], ["Use.swift", "8", "NewType"],
    ])
  }

  @Test func canImportGuardsOnlyMatchingImportAndAvailableGuardsHeaders() throws {
    let guardedSource = [
      "#if canImport(FoundationModels)",
      "import FoundationModels",
      "@available(macOS 27.0, *)",
      "public struct Adapter: LanguageModelExecutor {",
      "  public func respond(to req: LanguageModelExecutorGenerationRequest) {}",
      "}",
      "#endif",
    ].joined(separator: "\n")
    let report26 = try auditMacOSFloor3374(manifest, [FloorSource3374(path: "A.swift", text: guardedSource)],
                                           ["FoundationModels", "LanguageModelSession"], 26)
    let report27 = try auditMacOSFloor3374(manifest, [FloorSource3374(path: "A.swift", text: guardedSource)],
                                           ["LanguageModelExecutor", "LanguageModelExecutorGenerationRequest"], 27)
    #expect(report26.unguarded.isEmpty)
    #expect(report26.guarded.map { "\($0.line):\($0.symbol)" } == ["2:FoundationModels"])
    #expect(report27.unguarded.isEmpty)
    #expect(report27.guarded.map { "\($0.line):\($0.symbol)" } == ["4:LanguageModelExecutor", "5:LanguageModelExecutorGenerationRequest"])

    let leakySource = [
      "#if canImport(FoundationModels)",
      "import FoundationModels",
      "let session = LanguageModelSession()",
      "#else",
      "import FoundationModels",
      "#endif",
    ].joined(separator: "\n")
    let leaky = try auditMacOSFloor3374(manifest, [FloorSource3374(path: "B.swift", text: leakySource)],
                                        ["FoundationModels", "LanguageModelSession"], 26)
    #expect(leaky.unguarded.map { "\($0.line):\($0.symbol)" } == ["3:LanguageModelSession", "5:FoundationModels"])
  }

  @Test func syntheticMacOS27Excludes15And26() throws {
    let synthetic27 = try auditMacOSFloor3374(
      FloorSource3374(path: "Package.swift", text: "let package = Package(platforms: [.macOS(\"27.0\")])"), [])
    #expect(synthetic27.floor == "27.0")
    #expect(synthetic27.targets.map { "\($0.target):\($0.status)" } == [
      "15:blocked", "26:blocked", "27:clear-for-scanned-inputs",
    ])
  }

  @Test func groundingCacheHitsOnlyExactBundleAndVersionWithinTTL() throws {
    let cache = try BundleGroundingProfileCache3374(ttlMs: 1000)
    let profile = try cache.record(bundleId: "com.example.app", bundleVersion: "1.0",
                                   capability: InputCapability3374(accessibility: true, keyboard: false, pointerHitsTarget: false),
                                   now: 100)
    #expect(profile == BundleGroundingProfile3374(bundleId: "com.example.app", bundleVersion: "1.0",
                                                  rung: .accessibility, verifiedAt: 100))
    #expect(try cache.lookup(bundleId: "com.example.app", bundleVersion: "1.0", now: 1099) == profile)
    #expect(try cache.lookup(bundleId: "com.example.app", bundleVersion: "2.0", now: 1099) == nil)
    #expect(try cache.lookup(bundleId: "com.example.other", bundleVersion: "1.0", now: 1099) == nil)
    #expect(try cache.lookup(bundleId: "com.example.app", bundleVersion: "1.0", now: 1100) == nil)
    #expect(cache.size == 0)
  }

  @Test func groundingCacheRejectsUnverifiedBadTimestampsAndBadConfig() throws {
    let cache = try BundleGroundingProfileCache3374(ttlMs: 1000)
    #expect(throws: (any Error).self) {
      _ = try cache.record(bundleId: "com.example.app", bundleVersion: "1.0",
                           capability: InputCapability3374(accessibility: false, keyboard: false, pointerHitsTarget: false),
                           now: 10)
    }
    #expect(cache.size == 0)
    #expect(throws: (any Error).self) {
      _ = try cache.record(bundleId: "com.example.app", bundleVersion: "1.0",
                           capability: InputCapability3374(accessibility: true, keyboard: false, pointerHitsTarget: false),
                           now: 5)
    }
    #expect(throws: (any Error).self) {
      _ = try cache.record(bundleId: "", bundleVersion: "1.0",
                           capability: InputCapability3374(accessibility: true, keyboard: false, pointerHitsTarget: false),
                           now: 10)
    }
    #expect(throws: (any Error).self) {
      _ = try cache.record(bundleId: "com.example.app", bundleVersion: " ",
                           capability: InputCapability3374(accessibility: true, keyboard: false, pointerHitsTarget: false),
                           now: 10)
    }
    #expect(throws: (any Error).self) { _ = try BundleGroundingProfileCache3374(ttlMs: 0) }
    #expect(throws: (any Error).self) { _ = try BundleGroundingProfileCache3374(ttlMs: 1000, capacity: 0) }
  }

  @Test func groundingCacheEvictsOldestAndSupportsInvalidateAndClear() throws {
    let cache = try BundleGroundingProfileCache3374(ttlMs: 10000, capacity: 2)
    _ = try cache.record(bundleId: "a", bundleVersion: "1",
                         capability: InputCapability3374(accessibility: true, keyboard: false, pointerHitsTarget: false), now: 1)
    _ = try cache.record(bundleId: "b", bundleVersion: "1",
                         capability: InputCapability3374(accessibility: false, keyboard: true, pointerHitsTarget: false), now: 2)
    _ = try cache.record(bundleId: "c", bundleVersion: "1",
                         capability: InputCapability3374(accessibility: false, keyboard: false, pointerHitsTarget: true), now: 3)
    #expect(cache.size == 2)
    #expect(try cache.lookup(bundleId: "a", bundleVersion: "1", now: 4) == nil)
    #expect(try cache.lookup(bundleId: "b", bundleVersion: "1", now: 4)?.rung == .keyboardShortcut)
    #expect(try cache.lookup(bundleId: "c", bundleVersion: "1", now: 4)?.rung == .syntheticPointer)
    try cache.invalidate("b")
    #expect(try cache.lookup(bundleId: "b", bundleVersion: "1", now: 5) == nil)
    #expect(try cache.lookup(bundleId: "c", bundleVersion: "1", now: 5)?.rung == .syntheticPointer)
    cache.clear()
    #expect(cache.size == 0)
    #expect(try cache.lookup(bundleId: "c", bundleVersion: "1", now: 6) == nil)
  }
}
