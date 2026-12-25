// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CLabGGUF
import Foundation
import Testing
@testable import OrvletEngine

@Suite struct EngineGovernorTests {
  let gib: UInt64 = 1 << 30

  func governor(physical: UInt64, system: UInt64? = nil) -> EngineGovernor {
    EngineGovernor(
      budget: NativeMemoryBudget(physical: physical, recommended: 0), observeSystem: false,
      systemAvailable: { system })
  }

  @Test func budgetKeepsHeadroomForMacOS() {
    let budget = NativeMemoryBudget(physical: 16 << 30, recommended: 0)
    #expect(budget.headroomBytes == 4 << 30)
    #expect(budget.usableBytes == 12 << 30)
    let large = NativeMemoryBudget(physical: 128 << 30, recommended: 112 << 30)
    #expect(large.headroomBytes == 16 << 30)
    #expect(large.usableBytes == 112 << 30)
  }

  @Test func reservationsAreAdmittedUntilTheBudgetIsSpent() throws {
    let governor = governor(physical: 16 << 30)
    let first = try governor.reserveModelMemory(.init(weightsBytes: 8 * gib), job: "a")
    #expect(governor.reservedBytes == 8 * gib)
    #expect(throws: CoreFailure.self) { try governor.reserveModelMemory(.init(weightsBytes: 5 * gib), job: "b") }
    let second = try governor.reserveModelMemory(.init(weightsBytes: 4 * gib), job: "c")
    #expect(governor.memoryStatus()?.availableBytes == 0)
    withExtendedLifetime((first, second)) {}
  }

  @Test func releasingALeaseReturnsItsMemory() throws {
    let governor = governor(physical: 16 << 30)
    do {
      let lease = try governor.reserveModelMemory(.init(weightsBytes: 10 * gib), job: "a")
      withExtendedLifetime(lease) {}
    }
    #expect(governor.reservedBytes == 0)
    _ = try governor.reserveModelMemory(.init(weightsBytes: 10 * gib), job: "b")
  }

  @Test func whatMacOSCanHandOutBoundsAdmission() {
    // Another instance or app holds most of the memory: the budget alone would admit this.
    let governor = governor(physical: 128 << 30, system: 6 * gib)
    #expect(governor.memoryStatus()?.availableBytes == 6 * gib)
    do {
      _ = try governor.reserveModelMemory(.init(weightsBytes: 8 * gib), job: "a")
      Issue.record("expected a refusal")
    } catch let failure as CoreFailure {
      #expect(failure.code == "resource_pressure")
      #expect(failure.message.contains("8.0 GB"))
    } catch { Issue.record("unexpected \(error)") }
  }

  @Test func criticalPressureAdmitsNothing() {
    let governor = governor(physical: 128 << 30)
    var conditions = NativeSystemConditions(thermalState: 0, lowPowerMode: false)
    conditions.memoryPressure = 2
    governor.record(conditions)
    #expect(throws: CoreFailure.self) { try governor.reserveModelMemory(.init(weightsBytes: 1), job: "a") }
    conditions.memoryPressure = 0
    governor.record(conditions)
    #expect(throws: Never.self) { _ = try governor.reserveModelMemory(.init(weightsBytes: 1), job: "b") }
  }

  @Test func systemReclaimableBytesIsReadable() {
    let bytes = EngineGovernor.systemReclaimableBytes()
    #expect(bytes != nil)
    #expect((bytes ?? 0) <= ProcessInfo.processInfo.physicalMemory)
  }

  /// Right after another engine exits, its mapped model stays as active file-backed page
  /// cache. That memory is reclaimable; anonymous memory beyond the inactive queue is not.
  @Test func reclaimableCountsActiveFilePagesButNotAnonymous() {
    let page: UInt64 = 16384, gib: UInt64 = 1 << 30
    func pages(_ bytes: UInt64) -> UInt64 { bytes / page }
    // Measured shape: free 12.4 GB, inactive 61.8 GB, ~48 GB active, mostly the old model.
    let before = UnifiedMemoryPages.reclaimableBytes(
      free: pages(12 * gib), inactive: pages(58 * gib), purgeable: 0, speculative: 0, pageSize: page)
    let after = UnifiedMemoryPages.reclaimableBytes(
      free: pages(12 * gib), inactive: pages(58 * gib), purgeable: 0, speculative: 0,
      fileBacked: pages(100 * gib), pageSize: page)
    #expect(before == 70 * gib)
    // 100 GiB file-backed - 58 GiB inactive = 42 GiB active file pages, less the 2 GiB margin.
    #expect(after == 70 * gib + 40 * gib)
    // Mostly anonymous memory (apps, compressor sources): nothing is added.
    let anonymous = UnifiedMemoryPages.reclaimableBytes(
      free: pages(4 * gib), inactive: pages(30 * gib), purgeable: pages(1 * gib), speculative: pages(1 * gib),
      fileBacked: pages(20 * gib), pageSize: page)
    #expect(anonymous == 36 * gib)
    // Active file pages within the margin add nothing.
    let small = UnifiedMemoryPages.reclaimableBytes(
      free: pages(4 * gib), inactive: pages(10 * gib), purgeable: 0, speculative: 0,
      fileBacked: pages(11 * gib), pageSize: page)
    #expect(small == 14 * gib)
    // Overflow saturates.
    #expect(UnifiedMemoryPages.reclaimableBytes(
      free: .max, inactive: 1, purgeable: 0, speculative: 0, fileBacked: .max, pageSize: page) == .max)
  }
}


/// Row 1217: battery discharge and thermal pressure limit batched decode slots
/// (specs/orvlet-engine-power-and-diagnostics.md, "Decode slot limit"). Conditions are injected; no
/// real unplug or thermal load is needed.
@Suite struct EngineGovernorPowerSlotTests {
  private func conditions(thermal: UInt32 = 0, lowPower: Bool = false, source: EnginePowerSource = .ac,
    drain: Int? = nil) -> EnginePowerConditions {
    EnginePowerConditions(thermalState: thermal, lowPowerMode: lowPower, powerSource: source, batteryDischargeWatts: drain)
  }

  @Test func dischargeRateAndThermalPressureSetTheDecodeSlotLimit() {
    let resolve = EnginePowerPolicy.resolve
    #expect(resolve(.balanced, conditions()).decodeSlotLimit == nil)
    #expect(resolve(.balanced, conditions(source: .battery, drain: 10)).decodeSlotLimit == nil)
    let drain = resolve(.balanced, conditions(source: .battery, drain: 25))
    #expect(drain.decodeSlotLimit == 2 && drain.reasons == ["battery", "battery-drain"] && drain.backgroundPaused)
    #expect(drain.dutyCycle == 1)
    #expect(resolve(.balanced, conditions(source: .battery, drain: 45)).decodeSlotLimit == 1)
    // Drain on AC (the load exceeds the adapter) counts too.
    #expect(resolve(.balanced, conditions(source: .ac, drain: 30)).reasons == ["battery-drain"])
    #expect(resolve(.balanced, conditions(thermal: 2)).decodeSlotLimit == 2)
    #expect(resolve(.balanced, conditions(thermal: 3)).decodeSlotLimit == 1)
    #expect(resolve(.balanced, conditions(lowPower: true)).decodeSlotLimit == 1)
    #expect(resolve(.balanced, conditions(thermal: 2, drain: 50)).decodeSlotLimit == 1)
    #expect(resolve(.quiet, conditions()).decodeSlotLimit == 1)
    #expect(resolve(.performance, conditions(thermal: 3, lowPower: true, source: .battery, drain: 80)).decodeSlotLimit == nil)
  }

  @Test func admittedSlotsNeverDropBelowOneOrExceedTheLoadedSlots() {
    let limited = EnginePowerPolicy.resolve(mode: .balanced, conditions: conditions(source: .battery, drain: 30))
    #expect(limited.admittedDecodeSlots(configured: 8) == 2)
    #expect(limited.admittedDecodeSlots(configured: 1) == 1)
    let open = EnginePowerPolicy.resolve(mode: .balanced, conditions: conditions())
    #expect(open.admittedDecodeSlots(configured: 4) == 4)
    #expect(open.admittedDecodeSlots(configured: 0) == 1)
    // The MLX batch driver's admission: running requests are kept, new ones wait for a free slot.
    #expect(MLXDecodeBatchDriver.admissible(slots: 4, limit: nil, active: 1, pending: 5) == 3)
    #expect(MLXDecodeBatchDriver.admissible(slots: 4, limit: 2, active: 1, pending: 5) == 1)
    #expect(MLXDecodeBatchDriver.admissible(slots: 4, limit: 2, active: 3, pending: 5) == 0)
    #expect(MLXDecodeBatchDriver.admissible(slots: 4, limit: 1, active: 0, pending: 2) == 1)
    #expect(MLXDecodeBatchDriver.admissible(slots: 4, limit: 0, active: 0, pending: 2) == 1)
  }

  @Test func injectedConditionsChangeTheLiveLimitAndItsReport() throws {
    let power = EnginePower()
    power.setMode("balanced")
    power.record(conditions(source: .battery, drain: 50))
    #expect(power.decodeSlotLimit == 1)
    power.record(conditions(source: .battery, drain: 25))
    #expect(power.decodeSlotLimit == 2)
    power.record(conditions(source: .ac))
    #expect(power.decodeSlotLimit == nil)
    // The reported policy carries the limit and the discharge rate; nil fields are omitted.
    power.record(conditions(source: .battery, drain: 30))
    let json = try #require(try JSONSerialization.jsonObject(with: JSONEncoder().encode(power.status)) as? [String: Any])
    #expect(json["decodeSlotLimit"] as? Int == 2)
    #expect((json["conditions"] as? [String: Any])?["batteryDischargeWatts"] as? Int == 30)
    power.record(conditions())
    let open = try #require(try JSONSerialization.jsonObject(with: JSONEncoder().encode(power.status)) as? [String: Any])
    #expect(open["decodeSlotLimit"] == nil && (open["conditions"] as? [String: Any])?["batteryDischargeWatts"] == nil)
  }

  @Test func theDischargeReaderIsInjectableAndParsesIOKitValues() {
    #expect(EnginePowerConditions.read(discharge: { 35 }).batteryDischargeWatts == 35)
    #expect(EnginePowerConditions.read(discharge: { nil }).batteryDischargeWatts == nil)
    // -1609 mA at 12.8 V is 20.6 W, reported as 20; charging or idle is nil.
    #expect(EnginePowerConditions.dischargeWatts(amperageBits: UInt64(bitPattern: -1609), millivolts: 12_800) == 20)
    #expect(EnginePowerConditions.dischargeWatts(amperageBits: UInt64(bitPattern: -4000), millivolts: 12_600) == 50)
    #expect(EnginePowerConditions.dischargeWatts(amperageBits: 1200, millivolts: 12_800) == nil)
    #expect(EnginePowerConditions.dischargeWatts(amperageBits: 0, millivolts: 12_800) == nil)
    #expect(EnginePowerConditions.dischargeWatts(amperageBits: UInt64(bitPattern: -1000), millivolts: 0) == nil)
    // The real reader returns a plausible value or nil (a desktop Mac, or not discharging).
    if let watts = EnginePowerConditions.readBatteryDischargeWatts() { #expect((0...500).contains(watts)) }
  }

  @Test func theGGUFLoopReadsTheSameLimit() {
    _ = EnginePower.shared
    let expected = EnginePower.shared.decodeSlotLimit ?? 0
    #expect(lab_gguf_slot_limit() == Int32(expected))
  }

}
