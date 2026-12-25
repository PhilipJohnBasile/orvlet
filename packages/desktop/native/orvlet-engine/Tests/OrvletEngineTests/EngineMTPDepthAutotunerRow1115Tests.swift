// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

struct EngineMTPDepthAutotunerRow1115Tests {
  @Test func candidatesAlwaysIncludePlainAndOnlyIncludeSupportedDepths() throws {
    #expect(try EngineMTPDepthAutotuner.candidates(supportedDepths: [1]) == [nil, 1])
    #expect(try EngineMTPDepthAutotuner.candidates(supportedDepths: [3, 1]) == [nil, 1, 3])
  }

  @Test func candidateDiscoveryRejectsEmptyInvalidAndRepeatedCapabilities() {
    #expect(throws: CoreFailure.self) { try EngineMTPDepthAutotuner.candidates(supportedDepths: []) }
    #expect(throws: CoreFailure.self) { try EngineMTPDepthAutotuner.candidates(supportedDepths: [0]) }
    #expect(throws: CoreFailure.self) { try EngineMTPDepthAutotuner.candidates(supportedDepths: [1, 1]) }
    #expect(throws: CoreFailure.self) { try EngineMTPDepthAutotuner.candidates(supportedDepths: [4]) }
  }

  @Test func settingsAndSamplesAreBounded() throws {
    #expect(throws: CoreFailure.self) { try EngineMTPDepthAutotuner.Settings(runs: 1).validated() }
    #expect(throws: CoreFailure.self) { try EngineMTPDepthAutotuner.Settings(promptTokens: 31).validated() }
    #expect(throws: CoreFailure.self) { try EngineMTPDepthAutotuner.Settings(maxTokens: 8).validated() }
    #expect(throws: CoreFailure.self) {
      try EngineMTPDepthAutotuner.Sample(outputTokens: 1, generationTokensPerSecond: 0, durationMs: 0).validated()
    }
  }

  @Test func runAggregatesPerCandidateAndSelectsTheMedianFastestDepth() async throws {
    let calls = CallCapture()
    let machine = EngineMTPDepthAutotuner.Receipt.Machine(chip: "fixture", memoryBytes: 1, osVersion: "fixture")
    let receipt = try await EngineMTPDepthAutotuner.run(model: "local-target", supportedDepths: [1, 2],
      machine: machine, version: "test", measure: { depth, trial, _ in
        await calls.append(depth, trial)
        let rate = depth == 2 ? [11.0, 18.0, 13.0][trial] : (depth == 1 ? 12.0 : 10.0)
        return EngineMTPDepthAutotuner.Sample(outputTokens: 64, generationTokensPerSecond: rate, durationMs: 100)
      })

    #expect(receipt.model == "local-target")
    #expect(receipt.candidates.map(\.depth) == [nil, 1, 2])
    #expect(receipt.candidates.map(\.samples.count) == [3, 3, 3])
    #expect(receipt.candidates.map(\.medianGenerationTokensPerSecond) == [10, 12, 13])
    #expect(receipt.bestDepth == 2)
    #expect(await calls.values == ["plain:0", "1:0", "2:0", "1:1", "2:1", "plain:1", "2:2", "plain:2", "1:2"])
  }

  @Test func exactThroughputTiesPreferPlainThenShallowerDepth() async throws {
    let machine = EngineMTPDepthAutotuner.Receipt.Machine(chip: "fixture", memoryBytes: 1, osVersion: "fixture")
    let receipt = try await EngineMTPDepthAutotuner.run(model: "local-target", supportedDepths: [3, 1, 2],
      machine: machine, version: "test", measure: { _, _, _ in
        EngineMTPDepthAutotuner.Sample(outputTokens: 64, generationTokensPerSecond: 10, durationMs: 100)
      })
    #expect(receipt.bestDepth == nil)
  }

  @Test func measurementFailureAbortsInsteadOfReturningAnIncompleteWinner() async throws {
    let machine = EngineMTPDepthAutotuner.Receipt.Machine(chip: "fixture", memoryBytes: 1, osVersion: "fixture")
    await #expect(throws: CoreFailure.self) {
      try await EngineMTPDepthAutotuner.run(model: "local-target", supportedDepths: [1],
        machine: machine, version: "test", measure: { _, _, _ in
          throw CoreFailure(code: "provider_failure", message: "fixture failure")
        })
    }
  }
  @Test func feedbackUsesActualSupportedDepthsAndRejectsStaleOrInvalidCounts() {
    let feedback = NativeMTPDepthFeedback(depth: 1, supportedDepths: [1, 3])
    feedback.record(depth: 1, proposed: 8, accepted: 7)
    #expect(feedback.depth == 3)
    feedback.record(depth: 1, proposed: 8, accepted: 0)
    feedback.record(depth: 3, proposed: 8, accepted: 9)
    #expect(feedback.depth == 3)
    feedback.record(depth: 3, proposed: 8, accepted: 0)
    #expect(feedback.depth == 1)
    let restricted = NativeMTPDepthFeedback(depth: 1, supportedDepths: [1])
    restricted.record(depth: 1, proposed: 100, accepted: 100)
    #expect(restricted.depth == 1)
  }

  @Test func baselineDepthAndWinnerEncodeAsExplicitNull() async throws {
    let receipt = try await EngineMTPDepthAutotuner.run(model: "fixture", supportedDepths: [1],
      machine: .init(chip: "fixture", memoryBytes: 1, osVersion: "fixture"), version: "test") { _, _, _ in
      .init(outputTokens: 64, generationTokensPerSecond: 10, durationMs: 100)
    }
    let json = try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(receipt)) as? [String: Any])
    #expect(json["bestDepth"] is NSNull)
    let candidates = try #require(json["candidates"] as? [[String: Any]])
    #expect(candidates.first?["depth"] is NSNull)
  }

  @Test func queuedSweepCancellationKeepsTheExistingHostGateOwner() async throws {
    let host = EngineModelHost(governor: EngineGovernor(), options: EngineOptions())
    try await host.beginImageTurn()
    let id = UUID()
    let task = Task { try await host.tuneMTPDepth(id: id, model: "fixture", settings: .init()) }
    for _ in 0..<100 {
      if await host.queuedTurnWaitersForTesting() > 0 { break }
      await Task.yield()
    }
    #expect(await host.queuedTurnWaitersForTesting() == 1)
    #expect(await host.cancelMTPDepth(id: UUID()) == false)
    #expect(await host.cancelMTPDepth(id: id))
    await #expect(throws: CancellationError.self) { try await task.value }
    #expect(await host.queuedTurnWaitersForTesting() == 0)
    #expect(await host.gateBusy)
    await host.endImageTurn(counted: false)
    #expect(await host.gateBusy == false)
    #expect(await host.cancelMTPDepth(id: id) == false)
  }

  private static func conditions(thermal: UInt32 = 0, duty: Double = 1, lowPower: Bool = false,
    source: String = "ac", mode: String = "performance") -> EngineMTPDepthAutotuner.Conditions {
    .init(powerMode: mode, dutyCycle: duty, thermalState: thermal, lowPowerMode: lowPower, powerSource: source)
  }

  private static func sweep(_ readings: [EngineMTPDepthAutotuner.Conditions]) async throws -> EngineMTPDepthAutotuner.Receipt {
    let queue = ReadingQueue(readings)
    return try await EngineMTPDepthAutotuner.run(model: "local-target", supportedDepths: [1, 2],
      machine: .init(chip: "fixture", memoryBytes: 1, osVersion: "fixture"), version: "test",
      observe: { queue.next() }) { depth, _, _ in
        .init(outputTokens: 64, generationTokensPerSecond: depth == 2 ? 20 : 10, durationMs: 100)
      }
  }

  @Test func everySampleRecordsConditionsAndStableConditionsKeepTheRecommendation() async throws {
    let receipt = try await Self.sweep(Array(repeating: Self.conditions(thermal: 1), count: 18))
    #expect(receipt.candidates.allSatisfy { $0.samples.allSatisfy { $0.conditions?.start.thermalState == 1 } })
    let summary = try #require(receipt.conditions)
    #expect(summary.worstThermalState == 1 && summary.minimumDutyCycle == 1)
    #expect(summary.powerSources == ["ac"] && summary.powerModes == ["performance"])
    #expect(summary.recommendationWithheld.isEmpty, "fair thermal state under load does not withhold")
    #expect(receipt.bestDepth == 2)
    #expect(receipt.trialOrder == [[0, 1, 2], [1, 2, 0], [2, 0, 1]])
    let json = String(decoding: try JSONEncoder().encode(receipt), as: UTF8.self)
    #expect(json.contains("\"recommendationWithheld\":[]") && json.contains("\"trialOrder\""))
  }

  @Test func thermalPressureThrottlingAndPowerChangesWithholdTheRecommendation() async throws {
    var readings = Array(repeating: Self.conditions(), count: 18)
    readings[7] = Self.conditions(thermal: 2)
    #expect(try await Self.sweep(readings).conditions?.recommendationWithheld == ["thermal-serious"])
    readings[7] = Self.conditions(thermal: 3)
    #expect(try await Self.sweep(readings).conditions?.recommendationWithheld == ["thermal-critical"])
    readings[7] = Self.conditions(duty: 0.75, lowPower: true, mode: "balanced")
    #expect(try await Self.sweep(readings).conditions?.recommendationWithheld == ["power-changed", "throttled"])
    readings[7] = Self.conditions(source: "battery")
    let battery = try await Self.sweep(readings)
    #expect(battery.conditions?.recommendationWithheld == ["power-changed"])
    #expect(battery.conditions?.powerSources == ["ac", "battery"])
    #expect(battery.bestDepth == 2, "measurements and the fastest correct depth stay visible")
  }

  @Test func theRealObserverReadsThisMacsPublicConditions() {
    let reading = EngineMTPDepthAutotuner.Conditions.current()
    #expect(["performance", "balanced", "quiet"].contains(reading.powerMode))
    #expect(reading.dutyCycle > 0 && reading.dutyCycle <= 1)
    #expect(reading.thermalState <= 3)
    #expect(["ac", "battery", "unknown"].contains(reading.powerSource))
  }
}

private final class ReadingQueue: @unchecked Sendable {
  private let lock = NSLock()
  private var readings: [EngineMTPDepthAutotuner.Conditions]
  init(_ readings: [EngineMTPDepthAutotuner.Conditions]) { self.readings = readings }
  func next() -> EngineMTPDepthAutotuner.Conditions { lock.withLock { readings.removeFirst() } }
}

private actor CallCapture {
  private(set) var values: [String] = []
  func append(_ depth: Int?, _ trial: Int) { values.append("\(depth.map { String($0) } ?? "plain"):\(trial)") }
}
