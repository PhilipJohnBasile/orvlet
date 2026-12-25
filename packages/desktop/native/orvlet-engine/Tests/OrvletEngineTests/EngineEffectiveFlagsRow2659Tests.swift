// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

struct EngineEffectiveFlagsRow2659Tests {
  @Test func emptyEnvironmentIsNone() {
    let report = EngineEffectiveFlags.report(environment: ["PATH": "/usr/bin", "HOME": "/x"])
    #expect(report.line == "none")
    #expect(report.notices.isEmpty)
  }

  @Test func listsSettingsSortedAndNamesOnlyEngineOnes() {
    let report = EngineEffectiveFlags.report(environment: [
      "ORVLET_ENGINE_EXPERT_TOPP": "0.7", "ORVLET_ENGINE_BATCH_TRACE": "1", "OTHER": "x"])
    #expect(report.line == "ORVLET_ENGINE_BATCH_TRACE=1 ORVLET_ENGINE_EXPERT_TOPP=0.7")
    #expect(report.notices.isEmpty)
  }

  /// A setting whose switch is off is refused, not merely noticed: the engine does not start (row 2659).
  @Test func refusesASettingWhoseSwitchIsOff() {
    let report = EngineEffectiveFlags.report(environment: [
      "ORVLET_ENGINE_EXPERT_PREFETCH": "0", "ORVLET_ENGINE_EXPERT_PREFETCH_DEPTH": "3",
      "ORVLET_ENGINE_BATCH_ROW_KERNEL": "0", "ORVLET_ENGINE_BATCH_ROW_KERNEL_TILE": "2x2",
      "ORVLET_ENGINE_RESIDENCY_HEARTBEAT_SECONDS": "5"])
    #expect(report.notices.isEmpty)
    #expect(report.refusals.count == 3)
    #expect(report.refusals.contains { $0.contains("PREFETCH_DEPTH has no effect") })
    #expect(report.refusals.contains { $0.contains("ROW_KERNEL_TILE has no effect") })
    #expect(report.refusals.contains { $0.contains("HEARTBEAT_SECONDS only applies") })
  }

  /// The kernel and prefetch switches are on unless set to 0, and the heartbeat hello option counts as
  /// on: neither may produce a false refusal.
  @Test func absentSwitchOrHelloHeartbeatKeepsDependentInEffect() {
    let report = EngineEffectiveFlags.report(environment: [
      "ORVLET_ENGINE_EXPERT_PREFETCH_DEPTH": "3", "ORVLET_ENGINE_BATCH_ROW_KERNEL_TILE": "2x2"])
    #expect(report.refusals.isEmpty)
    #expect(report.notices.isEmpty)
    let heartbeat = EngineEffectiveFlags.report(
      environment: ["ORVLET_ENGINE_RESIDENCY_HEARTBEAT_SECONDS": "5"], residencyHeartbeatEnabled: true)
    #expect(heartbeat.refusals.isEmpty)
    #expect(heartbeat.notices.isEmpty)
  }

  @Test func flagsMisspelledAndUnparsableValues() {
    let report = EngineEffectiveFlags.report(environment: [
      "ORVLET_ENGINE_EXPERT_TOP_P": "0.7", "ORVLET_ENGINE_EXPERT_TOPP": "1.5",
      "ORVLET_ENGINE_EXPERT_TOPP_MIN": "3", "ORVLET_ENGINE_BATCH_ROW_KERNEL_TILE": "3x9"])
    #expect(report.notices.contains { $0.contains("EXPERT_TOP_P is not a setting") })
    #expect(report.notices.contains { $0.contains("must be a number greater than 0") })
    #expect(report.notices.contains { $0.contains("<rows>x<simdgroups>") })
    // TOPP_MIN is void because TOPP does not parse: another setting disables it, so it is a refusal.
    #expect(report.refusals.contains { $0.contains("TOPP_MIN has no effect") })
  }

  /// Every ORVLET_ENGINE_* name the sources read is in the known list, so the typo notice cannot misfire.
  @Test func knownListCoversTheSourcesThatReadEnvironment() throws {
    let directory = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
      .appendingPathComponent("Sources/OrvletEngine")
    var names = Set<String>()
    let pattern = try NSRegularExpression(pattern: "\"(ORVLET_ENGINE_[A-Z0-9_]+)\"")
    for file in try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil) where file.pathExtension == "swift" {
      let text = try String(contentsOf: file, encoding: .utf8)
      for match in pattern.matches(in: text, range: NSRange(text.startIndex..., in: text)) {
        names.insert((text as NSString).substring(with: match.range(at: 1)))
      }
    }
    let missing = names.subtracting(EngineEffectiveFlags.known).filter { !$0.hasSuffix("_") }
    #expect(missing.isEmpty, "add to EngineEffectiveFlags.known: \(missing.sorted())")
  }
}
