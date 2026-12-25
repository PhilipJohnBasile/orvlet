// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

@Suite struct EngineMLXMemoryControlsV153Row1186Tests {
  @Test func defaultsPreserveTheEngineCacheCapAndDeviceWiredBudget() throws {
    let settings = try EngineMLXMemoryControlsV153Row1186(
      memoryLimitBytes: nil, cacheLimitBytes: nil, wiredLimitBytes: nil)
    #expect(settings.effectiveCacheLimitBytes == 256 * 1024 * 1024)
    #expect(settings.effectiveWiredLimitBytes(deviceBudgetBytes: 8 * 1024 * 1024 * 1024) == 8 * 1024 * 1024 * 1024)
  }

  @Test func userLimitsAreClampedToTheDeviceBudget() throws {
    let settings = try EngineMLXMemoryControlsV153Row1186(
      memoryLimitBytes: 4 * 1024 * 1024 * 1024,
      cacheLimitBytes: 0,
      wiredLimitBytes: 12 * 1024 * 1024 * 1024)
    #expect(settings.effectiveCacheLimitBytes == 0)
    #expect(settings.effectiveWiredLimitBytes(deviceBudgetBytes: 8 * 1024 * 1024 * 1024) == 8 * 1024 * 1024 * 1024)
  }

  @Test func invalidLimitsAreRejectedBeforeApplyingAnyValue() {
    #expect(throws: CoreFailure.self) {
      try EngineMLXMemoryControlsV153Row1186(
        memoryLimitBytes: 1, cacheLimitBytes: 64 * 1024 * 1024, wiredLimitBytes: nil)
    }
    #expect(throws: CoreFailure.self) {
      try EngineMLXMemoryControlsV153Row1186(
        memoryLimitBytes: nil, cacheLimitBytes: -1, wiredLimitBytes: nil)
    }
    #expect(throws: CoreFailure.self) {
      try EngineMLXMemoryControlsV153Row1186(
        memoryLimitBytes: nil, cacheLimitBytes: nil, wiredLimitBytes: 2 * 1024 * 1024 * 1024 * 1024)
    }
  }

  @Test func reducingTheWiredCapKeepsResidentLeasesAndBlocksNewAdmissions() throws {
    let gib: UInt64 = 1 << 30
    let governor = EngineGovernor(
      budget: NativeMemoryBudget(physical: 16 * gib, recommended: 0), observeSystem: false,
      systemAvailable: { nil })
    let resident = try governor.reserveModelMemory(.init(weightsBytes: 8 * gib), job: "resident")

    governor.configureWiredLimit(bytes: 4 * gib)

    #expect(governor.reservedBytes == 8 * gib)
    #expect(governor.memoryStatus()?.budgetBytes == 4 * gib)
    #expect(governor.memoryStatus()?.availableBytes == 0)
    #expect(throws: CoreFailure.self) {
      try governor.reserveModelMemory(.init(weightsBytes: 1), job: "new-work")
    }
    withExtendedLifetime(resident) {}
  }

  @Test func ticketPolicyReadsTheCurrentGovernorCapWithoutRevokingActiveSizes() {
    let gib: UInt64 = 1 << 30
    let governor = EngineGovernor(
      budget: NativeMemoryBudget(physical: 16 * gib, recommended: 0), observeSystem: false,
      systemAvailable: { nil })
    let policy = NativeMLXWiredPolicy(governor: governor)
    governor.configureWiredLimit(bytes: 8 * gib)
    #expect(policy.canAdmit(baseline: 0, activeSizes: [6 * Int(gib)], newSize: Int(gib)))

    governor.configureWiredLimit(bytes: 4 * gib)

    #expect(policy.limit(baseline: 0, activeSizes: [6 * Int(gib)]) == 6 * Int(gib))
    #expect(!policy.canAdmit(baseline: 0, activeSizes: [6 * Int(gib)], newSize: Int(gib)))
  }
}
