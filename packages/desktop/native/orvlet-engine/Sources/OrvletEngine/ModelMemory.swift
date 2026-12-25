// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Philip John Basile. Licensed under the Apache License, Version 2.0.

import Foundation
import MLX
import Metal

extension NativeMemoryBudget {
  static func current() -> Self {
    Self(
      physical: ProcessInfo.processInfo.physicalMemory,
      recommended: MTLCreateSystemDefaultDevice()?.recommendedMaxWorkingSetSize ?? 0)
  }
}

/// All MLX model and active-work tickets use one group and the shared manager.
/// The engine governor (EngineGovernor.swift) remains the admission authority.
struct NativeMLXWiredPolicy: WiredMemoryPolicy, Sendable {
  let governor: EngineGovernor
  private var ceiling: Int { Int(clamping: governor.wiredBudgetBytes) }
  var id: AnyHashable { "org.orvlet.engine.native-mlx" }
  func limit(baseline: Int, activeSizes: [Int]) -> Int {
    // A cap decrease gates new tickets but cannot lower the limit beneath tickets already active.
    activeSizes.reduce(0) { partial, value in
      let result = partial.addingReportingOverflow(value)
      return result.overflow ? Int.max : result.partialValue
    }
  }
  func canAdmit(baseline: Int, activeSizes: [Int], newSize: Int) -> Bool {
    guard newSize >= 0 && newSize <= ceiling else { return false }
    var total = newSize
    for size in activeSizes {
      let next = total.addingReportingOverflow(size)
      guard !next.overflow && next.partialValue <= ceiling else { return false }
      total = next.partialValue
    }
    return true
  }
}

/// Whether a loaded MLX model's weights stay in MLX's wired residency set while it is resident
/// (specs/naive-n05-flash-architecture.md, "Resident weights"). MLX wires mapped weight buffers
/// only up to its wired limit; a `.reservation` ticket raises that limit only during turns, so
/// macOS may evict mapped weights between turns and decode speed then follows page-cache luck.
/// A fully admitted pack holds an `.active` ticket instead, keeping the limit at the model's size
/// until unload. Streaming loads, oversize requests and anything beyond the governor's wired
/// budget or Metal's recommended working set keep the reservation-only behavior.
enum NativeResidentWiring {
  static func ticketKind(
    streaming: Bool, residentBytes: UInt64, wiredBudgetBytes: UInt64, recommendedWorkingSetBytes: UInt64
  ) -> WiredMemoryTicketKind {
    guard !streaming, residentBytes > 0, recommendedWorkingSetBytes > 0,
      residentBytes <= min(wiredBudgetBytes, recommendedWorkingSetBytes)
    else { return .reservation }
    return .active
  }
}
