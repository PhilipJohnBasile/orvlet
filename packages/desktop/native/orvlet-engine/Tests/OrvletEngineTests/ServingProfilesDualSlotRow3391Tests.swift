// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU Swift unit tests (zero Metal/GPU execution) for row 3391,
// mirroring the shared TypeScript reference in
// `packages/shared/src/wave-a3/serving-profiles-and-dual-slot.ts`.

import Foundation
import Testing
@testable import OrvletEngine

@Suite(.serialized)
struct ServingProfilesDualSlotRow3391Tests {
  private func plan() throws -> DualSlotPlan3391 {
    try planDualSlot3391(
      primary: .init(weightsBytes: 100, kvBytes: 50, wiredLimitBytes: 200),
      fimSidecar: .init(weightsBytes: 40, kvBytes: 10, wiredLimitBytes: 100),
      unifiedBytes: 1000, osReserveBytes: 100, recommendedWorkingSetBytes: 1000,
      metalBytes: 50, prefillChunk: 16)
  }

  @Test func servingProfileGates() throws {
    #expect(try servingProfile3391() == .init(profile: "strict", kernels: ["exact"],
                                              provenance: "strict-bit-exact-policy"))
    #expect(try servingProfile3391(profile: "fast", allowNondeterminism: true, kernels: ["fused", "exact"])
            == .init(profile: "fast", kernels: ["exact", "fused"], provenance: "fast-nondeterministic-opt-in"))
    #expect(throws: CoreFailure.self) { _ = try servingProfile3391(profile: "fast") }
    #expect(throws: CoreFailure.self) { _ = try servingProfile3391(profile: "strict", kernels: ["fused"]) }
    #expect(throws: CoreFailure.self) { _ = try servingProfile3391(profile: "bogus") }
  }

  @Test func dualSlotBudget() throws {
    let plan = try plan()
    #expect(plan.primaryBytes == 150 && plan.fimBytes == 50 && plan.totalBytes == 250)
    #expect(plan.limitBytes == 800 && plan.pinned == "fimSidecar")
    #expect(throws: CoreFailure.self) {
      _ = try planDualSlot3391(
        primary: .init(weightsBytes: 100, kvBytes: 50, wiredLimitBytes: 200),
        fimSidecar: .init(weightsBytes: 40, kvBytes: 10, wiredLimitBytes: 100),
        unifiedBytes: 1000, osReserveBytes: 100, recommendedWorkingSetBytes: 1000,
        metalBytes: 50, prefillChunk: 513)
    }
    #expect(throws: CoreFailure.self) {
      _ = try planDualSlot3391(
        primary: .init(weightsBytes: 100, kvBytes: 150, wiredLimitBytes: 200),
        fimSidecar: .init(weightsBytes: 40, kvBytes: 10, wiredLimitBytes: 100),
        unifiedBytes: 1000, osReserveBytes: 100, recommendedWorkingSetBytes: 1000,
        metalBytes: 50, prefillChunk: 16)
    }
  }

  @Test func schedulerPrioritizesSidecarAndCooperates() throws {
    let scheduler = try DualSlotScheduler3391(
      primary: .init(weightsBytes: 100, kvBytes: 50, wiredLimitBytes: 200),
      fimSidecar: .init(weightsBytes: 40, kvBytes: 10, wiredLimitBytes: 100),
      unifiedBytes: 1000, osReserveBytes: 100, recommendedWorkingSetBytes: 1000,
      metalBytes: 50, prefillChunk: 16)
    let primaryLease = try scheduler.enqueue(slot: "primary")
    let sidecarLease = try scheduler.enqueue(slot: "fimSidecar")
    #expect(scheduler.dispatch() === sidecarLease)
    #expect(scheduler.dispatch() == nil)
    try scheduler.complete(lease: sidecarLease)
    #expect(scheduler.dispatch() === primaryLease)
    #expect(try scheduler.cooperativeBoundary(lease: primaryLease) == false)
    try scheduler.complete(lease: primaryLease)
    #expect(throws: CoreFailure.self) { try scheduler.evict(slot: "fimSidecar") }
    try scheduler.evict(slot: "primary")
    #expect(throws: CoreFailure.self) { _ = try scheduler.enqueue(slot: "primary") }
  }

  @Test func cooperativeBoundaryYieldsToSidecar() throws {
    let scheduler = try DualSlotScheduler3391(
      primary: .init(weightsBytes: 100, kvBytes: 50, wiredLimitBytes: 200),
      fimSidecar: .init(weightsBytes: 40, kvBytes: 10, wiredLimitBytes: 100),
      unifiedBytes: 1000, osReserveBytes: 100, recommendedWorkingSetBytes: 1000,
      metalBytes: 50, prefillChunk: 16)
    let primaryLease = try scheduler.enqueue(slot: "primary")
    #expect(scheduler.dispatch() === primaryLease)
    _ = try scheduler.enqueue(slot: "fimSidecar")
    #expect(try scheduler.cooperativeBoundary(lease: primaryLease))
    #expect(scheduler.dispatch()?.slot == "fimSidecar")
  }
}
