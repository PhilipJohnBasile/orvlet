// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU unit tests for EngineStepScheduler, EngineGPUStepArbiter, and wired EngineFIMSidecarResidency
// on EngineModelHost (0% GPU execution).

import Foundation
import Testing
@testable import OrvletEngine

@Suite(.serialized)
struct EngineStepSchedulerTests {
  private let gib: UInt64 = 1 << 30

  @Test func distinctModelLanesHoldActiveTurnsConcurrentlyWhileControlLaneRemainsExclusive() async throws {
    let governor = EngineGovernor(
      budget: NativeMemoryBudget(physical: 128 * gib, recommended: 96 * gib),
      observeSystem: false,
      systemAvailable: { 64 * self.gib }
    )
    let host = EngineModelHost(governor: governor, options: EngineOptions())

    // Primary reasoner takes lane A; pinned FIM sidecar takes lane B concurrently without blocking.
    try await host.acquire(shared: false, lane: "qwen4-35b-a3b")
    try await host.acquire(shared: false, lane: "wisp-2.1-1.5b-pro")
    #expect(await host.gateBusy)

    // A control-lane load/unload waits until BOTH model lanes drain.
    let controlEntered = LockedBox(false)
    let controlTask = Task {
      try await host.acquire(shared: false, lane: EngineStepScheduler.controlLaneID)
      controlEntered.value = true
      await host.release(shared: false, lane: EngineStepScheduler.controlLaneID)
    }
    try await Task.sleep(for: .milliseconds(25))
    #expect(!controlEntered.value)

    await host.release(shared: false, lane: "wisp-2.1-1.5b-pro")
    try await Task.sleep(for: .milliseconds(20))
    #expect(!controlEntered.value, "control lane must wait until all active model lanes finish")

    await host.release(shared: false, lane: "qwen4-35b-a3b")
    try await controlTask.value
    #expect(controlEntered.value)
    #expect(await !host.gateBusy)
  }

  @Test func stepArbiterInterleavesFIMChunkBetweenReasonerDecodeSteps() async throws {
    let arbiter = EngineGPUStepArbiter()
    // Reasoner holds step 1; while it runs, both another reasoner decode step (background) and
    // an interactive FIM chunk queue up. Interactive FIM chunk must be admitted next.
    try await arbiter.acquireStep(lane: "reasoner", kind: .decode, priority: .interactive)

    let recordedOrder = LockedBox<[String]>([])
    let bgDecode = Task {
      try await arbiter.withStep(lane: "reasoner-bg", kind: .decode, priority: .background) {
        recordedOrder.value = recordedOrder.value + ["bg-decode"]
      }
    }
    let fimChunk = Task {
      try await arbiter.withStep(lane: "fim-sidecar", kind: .fimChunk, priority: .interactive) {
        recordedOrder.value = recordedOrder.value + ["fim-chunk"]
      }
    }
    try await Task.sleep(for: .milliseconds(25))
    #expect(await arbiter.pendingCount == 2)

    await arbiter.releaseStep()
    try await fimChunk.value
    try await bgDecode.value

    #expect(recordedOrder.value == ["fim-chunk", "bg-decode"])
    let steps = await arbiter.executedSteps
    #expect(steps.map(\.kind) == [.decode, .fimChunk, .decode])
  }

  @Test func modelHostWiresFIMSidecarAdmissionAndPressureEviction() async throws {
    let governor = EngineGovernor(
      budget: NativeMemoryBudget(physical: 128 * gib, recommended: 96 * gib),
      observeSystem: false,
      systemAvailable: { 80 * self.gib }
    )
    let host = EngineModelHost(governor: governor, options: EngineOptions())

    let decision = try await host.admitFIMSidecar(
      .init(agentWeightsBytes: 22 * gib, agentKVBytes: 4 * gib, sidecarBytes: 2 * gib, metalOverheadBytes: 1 * gib)
    )
    #expect(decision.admitted)
    #expect(decision.mode == .coResident)
    #expect(governor.reservedBytes == 2 * gib)

    // Memory pressure warning evicts the FIM sidecar automatically via leading releaser.
    governor.record(NativeSystemConditions(memoryPressure: 1, thermalState: 0, lowPowerMode: false))
    #expect(governor.reservedBytes == 0)
    #expect(await host.fimSidecarDecision?.mode == .evicted)

    // On a 16 GB Mac, single-slot disclosure is returned honestly without reserving a sidecar.
    let smallGov = EngineGovernor(
      budget: NativeMemoryBudget(physical: 16 * gib, recommended: 12 * gib),
      observeSystem: false,
      systemAvailable: { 10 * self.gib }
    )
    let smallHost = EngineModelHost(governor: smallGov, options: EngineOptions())
    let smallDecision = try await smallHost.admitFIMSidecar(
      .init(agentWeightsBytes: 8 * gib, agentKVBytes: 1 * gib, sidecarBytes: 2 * gib)
    )
    #expect(!smallDecision.admitted)
    #expect(smallDecision.mode == .singleSlot)
    #expect(smallDecision.disclosure?.contains("16 GB Mac") == true)
  }
}
