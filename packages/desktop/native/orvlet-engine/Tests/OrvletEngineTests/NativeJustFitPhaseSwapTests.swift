// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// AX-8: JustFit (specs/justfit-phaseswap-kvexec.md) — PhaseSwap vision-tower release/reload
// hysteresis and bounded-workspace KVExec planning under 24/36/64 GiB ceilings.

import Foundation
import Testing
@testable import OrvletEngine

@Suite struct NativeJustFitPhaseSwapTests {
  let gib: UInt64 = 1 << 30

  func governor(physical: UInt64, system: UInt64? = nil) -> EngineGovernor {
    EngineGovernor(
      budget: NativeMemoryBudget(physical: physical, recommended: 0), observeSystem: false,
      systemAvailable: { system })
  }

  @Test func visionTowerIsReleasedForDecodeAndReloadedOnDemand() throws {
    let governor = governor(physical: 32 * gib)
    let controller = NativeJustFitPhaseSwapController(visionTowerBytes: 4 * gib, governor: governor)

    try controller.beginVisionPrefill(hasImages: true)
    #expect(controller.phase == .visionPrefill)
    #expect(controller.visionTowerResidentBytes == 4 * gib)

    try controller.completeVisionProjection()
    #expect(controller.phase == .textPrefill)
    #expect(controller.visionTowerResidentBytes == 0)

    try controller.beginTextDecode()
    #expect(controller.phase == .textDecode)
    #expect(controller.visionTowerResidentBytes == 0, "the vision tower stays released through decode")

    controller.endTurn()
    #expect(controller.phase == .idle)
    #expect(controller.visionTowerResidentBytes == 0)

    // A later turn with new images reloads the tower; without images it stays released.
    try controller.beginVisionPrefill(hasImages: true)
    #expect(controller.visionTowerResidentBytes == 4 * gib)
    #expect(controller.telemetry.visionReleases == 1)
    try controller.completeVisionProjection()
    controller.endTurn()
    try controller.beginVisionPrefill(hasImages: false)
    #expect(controller.visionTowerResidentBytes == 0)
  }

  @Test func phasesOutOfOrderFailClosed() throws {
    let governor = governor(physical: 32 * gib)
    let controller = NativeJustFitPhaseSwapController(visionTowerBytes: 4 * gib, governor: governor)
    #expect(throws: NativeJustFitPhaseSwapController.PhaseSwapError.self) {
      try controller.completeVisionProjection()
    }
    #expect(throws: NativeJustFitPhaseSwapController.PhaseSwapError.self) {
      try controller.beginTextDecode()
    }
  }

  @Test func aRefusedVisionReservationIsReportedNotSwallowed() throws {
    // 16 GiB physical leaves 12 GiB usable. The model lease leaves only 2 GiB for vision.
    let governor = governor(physical: 16 * gib)
    let model = try governor.reserveModelMemory(.init(weightsBytes: 10 * gib), job: "model")
    let controller = NativeJustFitPhaseSwapController(visionTowerBytes: 4 * gib, governor: governor)
    withExtendedLifetime(model) {
      #expect(governor.memoryStatus()?.availableBytes == 2 * gib)
      #expect(throws: NativeJustFitPhaseSwapController.PhaseSwapError.self) {
        try controller.beginVisionPrefill(hasImages: true)
      }
      #expect(controller.phase == .idle)
      #expect(controller.visionTowerResidentBytes == 0)
    }
  }

  @Test func kvExecCeilingIsBoundedByReservationsAndSystem() throws {
    let first = governor(physical: 32 * gib)
    #expect(first.kvExecWorkspaceCeiling(requested: 10 * gib) == 10 * gib)
    let full = try first.reserveModelMemory(.init(weightsBytes: 28 * gib), job: "model")
    withExtendedLifetime(full) {
      // 32 GiB physical -> 28 GiB usable budget; 28 GiB already reserved leaves 0 unreserved.
      #expect(first.kvExecWorkspaceCeiling(requested: 10 * gib) == 0)
    }

    // System reclaimable memory also bounds the workspace, even with budget to spare.
    let open = governor(physical: 32 * gib, system: 5 * gib)
    #expect(open.kvExecWorkspaceCeiling(requested: 10 * gib) == 5 * gib)
  }
}

@Suite struct NativeJustFitKVExecPlannerTests {
  let gib: UInt64 = 1 << 30
  let kib: UInt64 = 1 << 10

  @Test func workspaceStaysWithinTheCeilingForLongContexts() throws {
    // 24 GiB ceiling, 8 GiB resident, 128K context of 32 KiB/token KV plus 8 KiB/token scratch.
    let plan = try NativeJustFitKVExecPlanner.plan(
      ceilingBytes: 24 * gib, residentBytes: 8 * gib, kvBytesPerToken: 32 * kib,
      scratchBytesPerToken: 8 * kib, maxContextTokens: 131_072)
    #expect(plan.contextKVBytes == 4 * gib)
    #expect(plan.contextKVBytes <= plan.availableBytes)
    #expect(plan.workspaceBytes <= plan.availableBytes)
    #expect(plan.chunkTokens > 0)
    #expect(plan.workspaceBytes == UInt64(plan.chunkTokens) * (32 * kib + 8 * kib))
  }

  @Test func chunkedWorkspaceIsBoundedByTheChunkCapAcrossCeilings() throws {
    // The chunk cap bounds the workspace, so a 64 GiB ceiling never implies a larger scratch peak.
    for ceiling in [24 * gib, 36 * gib, 64 * gib] {
      let plan = try NativeJustFitKVExecPlanner.plan(
        ceilingBytes: ceiling, residentBytes: 8 * gib, kvBytesPerToken: 32 * kib,
        scratchBytesPerToken: 8 * kib, maxContextTokens: 262_144, maxChunkTokens: 8_192)
      #expect(plan.chunkTokens == 8_192)
      #expect(plan.workspaceBytes == 8_192 * (32 * kib + 8 * kib))
      #expect(plan.workspaceBytes <= plan.availableBytes)
      #expect(plan.contextKVBytes == 8 * gib)
    }
  }

  @Test func contextLargerThanTheCeilingFailsClosed() {
    let ceiling = 24 * gib
    let resident = 20 * gib
    let margin = UInt64(Double(ceiling) * 0.05)
    let available = ceiling - resident - margin
    #expect(
      throws: NativeJustFitKVExecPlanner.PlannerError.contextExceedsCeiling(
        needed: 8 * gib, available: available)
    ) {
      try NativeJustFitKVExecPlanner.plan(
        ceilingBytes: ceiling, residentBytes: resident, kvBytesPerToken: 32 * kib,
        scratchBytesPerToken: 8 * kib, maxContextTokens: 262_144)
    }
  }

  @Test func ceilingBelowResidentFailsClosed() {
    #expect(
      throws: NativeJustFitKVExecPlanner.PlannerError.ceilingBelowResident(
        ceiling: 24 * gib, resident: 30 * gib)
    ) {
      try NativeJustFitKVExecPlanner.plan(
        ceilingBytes: 24 * gib, residentBytes: 30 * gib, kvBytesPerToken: 1, scratchBytesPerToken: 1,
        maxContextTokens: 1)
    }
  }
}
