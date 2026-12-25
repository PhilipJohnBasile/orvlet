// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import MLX
import Testing
@testable import OrvletEngine

/// Resident-weight wiring policy (specs/naive-n05-flash-architecture.md, "Resident weights").
struct MLXEngineResidentWiringTests {
  private let gib: UInt64 = 1 << 30

  @Test func fullyAdmittedPackIsWired() {
    #expect(NativeResidentWiring.ticketKind(
      streaming: false, residentBytes: 20 * gib, wiredBudgetBytes: 40 * gib,
      recommendedWorkingSetBytes: 48 * gib) == .active)
    #expect(NativeResidentWiring.ticketKind(
      streaming: false, residentBytes: 40 * gib, wiredBudgetBytes: 40 * gib,
      recommendedWorkingSetBytes: 48 * gib) == .active)
  }

  @Test func streamingPackIsNeverWired() {
    #expect(NativeResidentWiring.ticketKind(
      streaming: true, residentBytes: 4 * gib, wiredBudgetBytes: 40 * gib,
      recommendedWorkingSetBytes: 48 * gib) == .reservation)
  }

  @Test func neverExceedsGovernorBudgetOrMetalWorkingSet() {
    #expect(NativeResidentWiring.ticketKind(
      streaming: false, residentBytes: 41 * gib, wiredBudgetBytes: 40 * gib,
      recommendedWorkingSetBytes: 48 * gib) == .reservation)
    #expect(NativeResidentWiring.ticketKind(
      streaming: false, residentBytes: 41 * gib, wiredBudgetBytes: 64 * gib,
      recommendedWorkingSetBytes: 40 * gib) == .reservation)
    #expect(NativeResidentWiring.ticketKind(
      streaming: false, residentBytes: 1 * gib, wiredBudgetBytes: 40 * gib,
      recommendedWorkingSetBytes: 0) == .reservation)
    #expect(NativeResidentWiring.ticketKind(
      streaming: false, residentBytes: 0, wiredBudgetBytes: 40 * gib,
      recommendedWorkingSetBytes: 48 * gib) == .reservation)
  }
}
