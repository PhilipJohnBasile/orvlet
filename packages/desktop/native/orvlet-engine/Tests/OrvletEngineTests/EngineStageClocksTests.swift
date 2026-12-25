// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import Foundation
import XCTest
@testable import OrvletEngine

/// Separated benchmark stage clocks (specs/orvlet-engine-runtime-parity.md, "Benchmark stages";
/// ledger row 1541): every stage is read at its own boundaries, end-to-end time to first text is
/// never labeled pure prefill, and zero, invalid, small-output and unobserved clocks stay visible.
final class EngineStageClocksTests: XCTestCase {
  private func marks(started: ContinuousClock.Instant, prepared: ContinuousClock.Instant? = nil,
    prefillDone: ContinuousClock.Instant? = nil, rawTokens: Int = 0, firstText: ContinuousClock.Instant? = nil,
    joined: ContinuousClock.Instant? = nil, finished: ContinuousClock.Instant? = nil) -> NativeStageClocks.Marks {
    var value = NativeStageClocks.Marks()
    value.requestStart = started
    value.prepared = prepared
    value.prefillDone = prefillDone
    if rawTokens > 0 {
      // Successive raw tokens: the first and last boundaries the decode stage reads.
      let base = prefillDone ?? prepared ?? started
      for offset in 0..<rawTokens {
        let instant = base.advanced(by: .milliseconds(Int64(offset + 1)))
        if value.rawFirstToken == nil { value.rawFirstToken = instant }
        value.lastRawToken = instant
        value.rawTokensObserved += 1
      }
    }
    value.firstText = firstText
    value.producerJoined = joined
    value.finished = finished
    return value
  }

  func testEveryStageIsReadAtItsOwnBoundariesAndTTFTIsLabeledEndToEnd() {
    let start = ContinuousClock.now
    let derived = LocalGenerationStageTimings.derive(marks(started: start,
      prepared: start.advanced(by: .milliseconds(5)),
      prefillDone: start.advanced(by: .milliseconds(25)),
      rawTokens: 4,
      firstText: start.advanced(by: .milliseconds(40)),
      joined: start.advanced(by: .milliseconds(60)),
      finished: start.advanced(by: .milliseconds(61))))
    XCTAssertEqual(derived.prepareMs, 5)
    XCTAssertEqual(derived.prefillMs, 20)
    // Four raw tokens land 1..4 ms after prompt processing ends: the first token's clock is 1 ms,
    // and the decode stage covers the three tokens after it (4 ms − 1 ms).
    XCTAssertEqual(derived.rawFirstTokenMs, 1)
    XCTAssertEqual(derived.decodeTokens, 3)
    XCTAssertEqual(derived.decodeMs, 3)
    // The producer join runs from the raw last token (start + 29) to the join (start + 60).
    XCTAssertEqual(derived.producerJoinMs, 31)
    XCTAssertEqual(derived.endToEndFirstTextMs, 40)
    XCTAssertEqual(derived.totalMs, 61)
    XCTAssertEqual(derived.rawTokensObserved, 4)
    XCTAssertTrue(derived.zeroClockStages.isEmpty)
    XCTAssertTrue(derived.invalidClockStages.isEmpty)
    XCTAssertTrue(derived.unobservedStages.isEmpty)
    // The end-to-end first text clock is its own number, never the prefill clock.
    XCTAssertNotEqual(derived.endToEndFirstTextMs, derived.prefillMs)
  }

  func testSmallOutputHonestyOneTokenHasNoDecodeInterval() {
    let start = ContinuousClock.now
    let derived = LocalGenerationStageTimings.derive(marks(started: start,
      prepared: start.advanced(by: .milliseconds(1)), prefillDone: start.advanced(by: .milliseconds(9)),
      rawTokens: 1, firstText: start.advanced(by: .milliseconds(11)),
      joined: start.advanced(by: .milliseconds(13)), finished: start.advanced(by: .milliseconds(13))))
    XCTAssertEqual(derived.rawTokensObserved, 1)
    XCTAssertEqual(derived.decodeTokens, 0)
    XCTAssertNil(derived.decodeMs)
    XCTAssertEqual(derived.unobservedStages["decode"], "one_raw_token_has_no_decode_interval")
  }

  func testZeroOutputHasNoDecodeAndNoRawFirstToken() {
    let start = ContinuousClock.now
    let derived = LocalGenerationStageTimings.derive(marks(started: start,
      prepared: start.advanced(by: .milliseconds(1)), prefillDone: start.advanced(by: .milliseconds(9)),
      rawTokens: 0, joined: start.advanced(by: .milliseconds(13)), finished: start.advanced(by: .milliseconds(13))))
    XCTAssertEqual(derived.rawTokensObserved, 0)
    XCTAssertEqual(derived.decodeTokens, 0)
    XCTAssertNil(derived.rawFirstTokenMs)
    XCTAssertNil(derived.decodeMs)
    XCTAssertEqual(derived.unobservedStages["decode"], "no_raw_token_was_produced")
    XCTAssertNotNil(derived.unobservedStages["rawFirstToken"])
  }

  func testExactlyZeroClocksKeepTheirZeroAndAreListed() {
    let instant = ContinuousClock.now
    var value = NativeStageClocks.Marks()
    value.requestStart = instant
    value.prepared = instant
    value.prefillDone = instant
    value.firstText = instant
    value.producerJoined = instant
    value.finished = instant
    let derived = LocalGenerationStageTimings.derive(value)
    XCTAssertEqual(derived.prepareMs, 0)
    XCTAssertEqual(derived.prefillMs, 0)
    XCTAssertEqual(derived.endToEndFirstTextMs, 0)
    XCTAssertEqual(derived.totalMs, 0)
    XCTAssertEqual(Set(derived.zeroClockStages), ["prepare", "prefill", "firstText", "total", "producerJoin"])
    XCTAssertTrue(derived.invalidClockStages.isEmpty)
  }

  func testImpossibleClocksAreReportedInvalidAndExcludedFromRates() {
    let start = ContinuousClock.now
    // prefillDone marked before prepared: the interval runs backwards and is invalid, never zeroed.
    var value = NativeStageClocks.Marks()
    value.requestStart = start
    value.prefillDone = start
    value.prepared = start.advanced(by: .milliseconds(7))
    let derived = LocalGenerationStageTimings.derive(value)
    XCTAssertNil(derived.prefillMs)
    XCTAssertEqual(derived.invalidClockStages, ["prefill"])
    XCTAssertNil(EngineBenchmark.rate(tokens: 100, milliseconds: derived.prefillMs))
    XCTAssertNil(EngineBenchmark.rate(tokens: 100, milliseconds: -1))
    XCTAssertNil(EngineBenchmark.rate(tokens: 100, milliseconds: 0))
    XCTAssertNil(EngineBenchmark.rate(tokens: 0, milliseconds: 5))
    XCTAssertEqual(EngineBenchmark.rate(tokens: 100, milliseconds: 50), 2_000)
  }

  func testRefusedStagesKeepTheirReasonsAndAreNeverInvented() {
    let stages = NativeStageClocks()
    stages.refuse("prefill", "the_one_at_a_time_gguf_bridge_reports_no_prompt_processing_start_boundary")
    stages.refuse("rawFirstToken", "the_one_at_a_time_gguf_bridge_reports_no_raw_token_boundary")
    stages.requestStarted()
    stages.finished()
    let derived = stages.derive()
    XCTAssertNil(derived.prefillMs)
    XCTAssertEqual(derived.unobservedStages["prefill"], "the_one_at_a_time_gguf_bridge_reports_no_prompt_processing_start_boundary")
    XCTAssertEqual(derived.unobservedStages["rawFirstToken"], "the_one_at_a_time_gguf_bridge_reports_no_raw_token_boundary")
    XCTAssertNotNil(derived.totalMs)
  }

  func testProducerFaultFlagIsRecordedOnceAndVisible() {
    let stages = NativeStageClocks()
    XCTAssertFalse(stages.producerFault)
    stages.faultProducer()
    stages.faultProducer()
    XCTAssertTrue(stages.producerFault)
  }

  func testPromptHashPinsTheWorkloadWithoutWritingTheText() {
    let messages = [LocalChatMessage(role: .user, content: "Benchmark wf1541 run 1.")]
    let first = EngineBenchmark.promptSHA256(messages)
    XCTAssertEqual(first, EngineBenchmark.promptSHA256([LocalChatMessage(role: .user, content: "Benchmark wf1541 run 1.")]))
    XCTAssertEqual(first.count, 64)
    XCTAssertNotEqual(first, EngineBenchmark.promptSHA256([LocalChatMessage(role: .user, content: "Benchmark wf1541 run 2.")]))
    // The rule joins role lines; a role change changes the hash even with identical content.
    XCTAssertNotEqual(first, EngineBenchmark.promptSHA256([LocalChatMessage(role: .assistant, content: "Benchmark wf1541 run 1.")]))
  }

  func testPairAndScenarioSettingsRefuseUnsoundCombinations() throws {
    var pairsFollowUp = EngineBenchmark.Settings()
    pairsFollowUp.pairs = true
    pairsFollowUp.followUp = true
    XCTAssertThrowsError(try pairsFollowUp.validated())
    var pairsChat = EngineBenchmark.Settings()
    pairsChat.pairs = true
    pairsChat.chatTurns = 3
    XCTAssertThrowsError(try pairsChat.validated())
    var scenario = EngineBenchmark.Settings()
    scenario.cancelAfterChunks = 0
    XCTAssertThrowsError(try scenario.validated())
    scenario.cancelAfterChunks = 2
    scenario.producerFaultAfterTokens = 4_097
    XCTAssertThrowsError(try scenario.validated())
    scenario.producerFaultAfterTokens = 3
    let accepted = try scenario.validated()
    XCTAssertEqual(accepted.cancelAfterChunks, 2)
    XCTAssertEqual(accepted.producerFaultAfterTokens, 3)
    var scenarioChat = accepted
    scenarioChat.chatTurns = 3
    XCTAssertThrowsError(try scenarioChat.validated())
    XCTAssertNoThrow(try EngineBenchmark.Settings().validated())
  }

  func testCancellationSampleIsCancelledOnlyWhenTheBenchmarkCancelled() {
    // The verifier's probe: --max-tokens 4 --cancel-after-chunks 4096. The request completes on
    // its own; the benchmark never calls cancel(), so the sample must not claim a cancellation.
    var completed = EngineBenchmark.ScenarioObservation(scenario: "cancellation", cancelAfterChunks: 4_096)
    completed.chunks = 4
    let unreached = EngineBenchmark.classifyScenario(completed)
    XCTAssertEqual(unreached.outcome, "completed_unexpectedly")
    XCTAssertTrue(unreached.note.contains("4 output chunks"))
    XCTAssertTrue(unreached.note.contains("cancel threshold (4096)"))
    XCTAssertTrue(unreached.note.contains("never cancelled"))
    XCTAssertFalse(unreached.note.contains("was cancelled"))

    var reached = EngineBenchmark.ScenarioObservation(scenario: "cancellation", cancelAfterChunks: 4)
    reached.chunks = 4
    reached.cancelRequested = true
    let cancelled = EngineBenchmark.classifyScenario(reached)
    XCTAssertEqual(cancelled.outcome, "cancelled")
    XCTAssertTrue(cancelled.note.contains("cancelled after 4 output chunks"))

    var failed = EngineBenchmark.ScenarioObservation(scenario: "cancellation", cancelAfterChunks: 4_096)
    failed.chunks = 2
    failed.streamError = "boom"
    let engineError = EngineBenchmark.classifyScenario(failed)
    XCTAssertEqual(engineError.outcome, "engine_error")
    XCTAssertTrue(engineError.note.contains("boom"))
    XCTAssertTrue(engineError.note.contains("without the benchmark cancelling it"))

    var notStarted = EngineBenchmark.ScenarioObservation(scenario: "cancellation", cancelAfterChunks: 4)
    notStarted.startError = "model missing"
    XCTAssertEqual(EngineBenchmark.classifyScenario(notStarted).outcome, "engine_error",
      "an error before the stream exists is not a cancellation sample either")
  }

  func testProducerErrorSampleRequiresTheInjectedFault() {
    var fired = EngineBenchmark.ScenarioObservation(scenario: "producer_error")
    fired.producerFault = true
    fired.streamError = "injected"
    XCTAssertEqual(EngineBenchmark.classifyScenario(fired).outcome, "producer_error")
    var completed = EngineBenchmark.ScenarioObservation(scenario: "producer_error")
    completed.chunks = 3
    let unfired = EngineBenchmark.classifyScenario(completed)
    XCTAssertEqual(unfired.outcome, "completed_unexpectedly")
    XCTAssertTrue(unfired.note.contains("did not fire"))
    var failed = EngineBenchmark.ScenarioObservation(scenario: "producer_error")
    failed.streamError = "oom"
    XCTAssertEqual(EngineBenchmark.classifyScenario(failed).outcome, "engine_error")
  }

  func testRunAndReceiptCarryStagesPoliciesAndScenariosAndRoundTrip() throws {
    var run = EngineBenchmark.Run(promptTokens: 100, cachedTokens: 20, outputTokens: 4,
      timeToFirstTokenMs: 30, promptTokensPerSecond: nil, generationTokensPerSecond: 20, durationMs: 90)
    run.stages = LocalGenerationStageTimings(prepareMs: 2, prefillMs: 8, rawFirstTokenMs: 1,
      decodeMs: 3, decodeTokens: 3, producerJoinMs: 1, endToEndFirstTextMs: 30, totalMs: 90,
      rawTokensObserved: 4, unobservedStages: ["producerJoin": "kept for shape"])
    run.cachePolicy = "reused_kv"
    run.residency = "resident"
    run.promptSHA256 = String(repeating: "a", count: 64)
    run.decodeTokensPerSecond = 1_000
    var scenario = EngineBenchmark.ScenarioRun(scenario: "producer_error", outcome: "producer_error",
      durationMs: 12)
    scenario.injectedFault = true
    scenario.rawTokensObserved = 3
    scenario.note = "injected"
    var receipt = EngineBenchmark.Receipt(version: "test", createdAt: "2026-10-11T00:00:00Z",
      machine: .init(chip: "Apple M5 Max", memoryBytes: 1, osVersion: "test"),
      model: .init(id: "orvlet/fixture", format: "mlx", weightsBytes: 1, contextTokens: 128, kvBits: 16,
        draftModel: nil, draftTokens: nil),
      settings: .init(promptTokens: 100, maxTokens: 4, runs: 1, temperature: 0, followUp: false),
      runs: [run], summary: .init(medianTimeToFirstTokenMs: 30, medianPromptTokensPerSecond: nil,
        medianGenerationTokensPerSecond: 20), draftAcceptance: nil)
    receipt.stageBoundaries = EngineBenchmark.stageBoundaries
    receipt.terminalBoundary = EngineBenchmark.terminalBoundary
    receipt.scenarioRuns = [scenario]
    receipt.pairCells = [.init(label: "cold_fresh_kv", runIndices: [0], note: "n")]
    let data = try EngineBenchmark.encoded(receipt)
    let decoded = try JSONDecoder().decode(EngineBenchmark.Receipt.self, from: data)
    XCTAssertEqual(decoded, receipt)
    let object = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
    let firstRun = try XCTUnwrap((object["runs"] as? [[String: Any]])?.first)
    XCTAssertNil(firstRun["promptTokensPerSecond"], "a run without a pure-prefill clock never invents a rate")
    XCTAssertEqual(firstRun["cachePolicy"] as? String, "reused_kv")
    XCTAssertEqual(firstRun["residency"] as? String, "resident")
    XCTAssertNotNil(object["stageBoundaries"])
    XCTAssertNotNil(object["terminalBoundary"])
    XCTAssertEqual((object["scenarioRuns"] as? [[String: Any]])?.first?["injectedFault"] as? Bool, true)
    XCTAssertTrue(EngineBenchmark.stageBoundaries["prefill"]!.contains("pure prompt processing"))
    XCTAssertTrue(EngineBenchmark.stageBoundaries["endToEndFirstText"]!.contains("end-to-end"))
    XCTAssertTrue(EngineBenchmark.terminalBoundary.contains("producer join"))
  }
}
