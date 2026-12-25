// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU Swift port of row 3391 (serving profiles and the dual-slot
// decode scheduler) in
// `packages/shared/src/wave-a3/serving-profiles-and-dual-slot.ts`.
// No networking or I/O.

import Foundation

private func fail3391(_ message: String) -> CoreFailure {
  CoreFailure(code: "invalid_serving_profile", message: message)
}

func isCount3391(_ value: Int, _ minimum: Int = 0) -> Bool { value >= minimum }

let servingKernels3391: [String] = [
  "exact", "speculative", "quantized", "fused", "approximate", "nax-tf32", "qmv-wide", "fused-masked-verify",
]

struct ServingProfile3391: Equatable, Sendable {
  let profile: String
  let kernels: [String]
  let provenance: String
}

func servingProfile3391(profile: String = "strict", allowNondeterminism: Bool? = nil,
                        kernels: [String]? = nil) throws -> ServingProfile3391 {
  let requested = kernels ?? ["exact"]
  guard profile == "strict" || profile == "fast" else { throw fail3391("Unknown serving profile") }
  if profile == "fast" && allowNondeterminism != true {
    throw fail3391("Fast serving requires explicit nondeterminism consent")
  }
  guard !requested.isEmpty, requested.allSatisfy({ servingKernels3391.contains($0) }) else {
    throw fail3391("Invalid serving kernel list")
  }
  if profile == "strict" && requested.contains(where: { $0 != "exact" }) {
    throw fail3391("Strict serving requires exact kernels")
  }
  return .init(profile: profile,
               kernels: servingKernels3391.filter { requested.contains($0) },
               provenance: profile == "strict" ? "strict-bit-exact-policy" : "fast-nondeterministic-opt-in")
}

struct SlotBudget3391: Equatable, Sendable {
  let weightsBytes: Int
  let kvBytes: Int
  let wiredLimitBytes: Int
}

struct DualSlotPlan3391: Equatable, Sendable {
  let primaryBytes: Int
  let fimBytes: Int
  let totalBytes: Int
  let limitBytes: Int
  let prefillChunk: Int
  let pinned: String
}

private func slotBytes3391(_ budget: SlotBudget3391) throws -> Int {
  let bytes = budget.weightsBytes + budget.kvBytes
  guard isCount3391(budget.weightsBytes, 1), isCount3391(budget.kvBytes),
        isCount3391(budget.wiredLimitBytes), isCount3391(bytes), bytes <= budget.wiredLimitBytes else {
    throw fail3391("Slot exceeds its wired limit or has invalid accounting")
  }
  return bytes
}

func planDualSlot3391(primary: SlotBudget3391, fimSidecar: SlotBudget3391, unifiedBytes: Int,
                      osReserveBytes: Int, recommendedWorkingSetBytes: Int, metalBytes: Int,
                      prefillChunk: Int) throws -> DualSlotPlan3391 {
  guard [unifiedBytes, osReserveBytes, recommendedWorkingSetBytes, metalBytes].allSatisfy({ isCount3391($0) }),
        isCount3391(prefillChunk, 1), prefillChunk <= 512 else {
    throw fail3391("Invalid dual-slot budget or cooperative prefill chunk")
  }
  let primaryBytes = try slotBytes3391(primary)
  let fimBytes = try slotBytes3391(fimSidecar)
  let totalBytes = primaryBytes + fimBytes + metalBytes
  let limitBytes = min(unifiedBytes - osReserveBytes, Int(recommendedWorkingSetBytes) * 4 / 5)
  guard isCount3391(totalBytes), totalBytes <= limitBytes else {
    throw fail3391("Combined slots exceed available wired headroom")
  }
  return .init(primaryBytes: primaryBytes, fimBytes: fimBytes, totalBytes: totalBytes,
               limitBytes: limitBytes, prefillChunk: prefillChunk, pinned: "fimSidecar")
}

final class DecodeLease3391: Equatable, Sendable {
  let slot: String
  init(slot: String) { self.slot = slot }
  static func == (lhs: DecodeLease3391, rhs: DecodeLease3391) -> Bool { lhs === rhs }
}

final class DualSlotScheduler3391 {
  let budget: DualSlotPlan3391
  private var running: DecodeLease3391?
  private var pending: [DecodeLease3391] = []
  private var primaryResident = true

  init(primary: SlotBudget3391, fimSidecar: SlotBudget3391, unifiedBytes: Int, osReserveBytes: Int,
       recommendedWorkingSetBytes: Int, metalBytes: Int, prefillChunk: Int) throws {
    budget = try planDualSlot3391(primary: primary, fimSidecar: fimSidecar, unifiedBytes: unifiedBytes,
                                  osReserveBytes: osReserveBytes, recommendedWorkingSetBytes: recommendedWorkingSetBytes,
                                  metalBytes: metalBytes, prefillChunk: prefillChunk)
  }

  func enqueue(slot: String) throws -> DecodeLease3391 {
    guard slot == "fimSidecar" || (slot == "primary" && primaryResident) else {
      throw fail3391("Decode slot is unavailable")
    }
    let lease = DecodeLease3391(slot: slot)
    pending.append(lease)
    return lease
  }

  func dispatch() -> DecodeLease3391? {
    if running != nil { return nil }
    let interactive = pending.firstIndex(where: { $0.slot == "fimSidecar" }) ?? -1
    let index = max(0, interactive)
    guard index < pending.count else { return nil }
    running = pending.remove(at: index)
    return running
  }

  func cooperativeBoundary(lease: DecodeLease3391) throws -> Bool {
    try assertCurrent3391(lease)
    guard lease.slot == "primary", pending.contains(where: { $0.slot == "fimSidecar" }) else { return false }
    running = nil
    pending.insert(DecodeLease3391(slot: lease.slot), at: 0)
    return true
  }

  func complete(lease: DecodeLease3391) throws {
    try assertCurrent3391(lease)
    running = nil
  }

  func evict(slot: String) throws {
    if slot == "fimSidecar" { throw fail3391("The FIM sidecar is pinned") }
    guard slot == "primary" else { throw fail3391("Unknown decode slot") }
    guard running?.slot != slot, !pending.contains(where: { $0.slot == slot }) else {
      throw fail3391("The primary slot has outstanding work")
    }
    primaryResident = false
  }

  private func assertCurrent3391(_ lease: DecodeLease3391) throws {
    guard let running, running === lease else { throw fail3391("Stale decode lease") }
  }
}
