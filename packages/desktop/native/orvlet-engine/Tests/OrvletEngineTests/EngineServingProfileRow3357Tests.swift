// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Testing
@testable import OrvletEngine

/// Row 3357: `--profile exact|fast` parsing, fail-closed spellings and the kernels each profile reports.
@Suite struct EngineServingProfileRow3357Tests {
  @Test func absentFlagIsExact() throws {
    #expect(try EngineServingProfile.parse(arguments: []) == .exact)
    #expect(try EngineServingProfile.parse(arguments: ["bench", "--json"]) == .exact)
  }

  @Test func bothSpellingsParse() throws {
    #expect(try EngineServingProfile.parse(arguments: ["--profile", "fast"]) == .fast)
    #expect(try EngineServingProfile.parse(arguments: ["--profile=fast"]) == .fast)
    #expect(try EngineServingProfile.parse(arguments: ["--profile", "exact", "--profile=exact"]) == .exact)
  }

  @Test func unknownMissingOrConflictingValuesFailClosed() {
    #expect(throws: CoreFailure.self) { try EngineServingProfile.parse(arguments: ["--profile", "Fast"]) }
    #expect(throws: CoreFailure.self) { try EngineServingProfile.parse(arguments: ["--profile"]) }
    #expect(throws: CoreFailure.self) { try EngineServingProfile.parse(arguments: ["--profile", "--json"]) }
    #expect(throws: CoreFailure.self) { try EngineServingProfile.parse(arguments: ["--profile", "fast", "--profile=exact"]) }
  }

  @Test func subcommandsNeverSeeTheProfileFlag() {
    #expect(EngineServingProfile.removingFlag(from: ["orvlet-engine", "bench", "--profile", "fast", "--json"])
      == ["orvlet-engine", "bench", "--json"])
    #expect(EngineServingProfile.removingFlag(from: ["orvlet-engine", "--profile=exact"]) == ["orvlet-engine"])
    #expect(EngineServingProfile.removingFlag(from: ["orvlet-engine", "--profile"]) == ["orvlet-engine"])
  }

  @Test func onlyWiredKernelsAreReported() {
    #expect(EngineServingProfile.exact.enabledKernels.isEmpty)
    #expect(EngineServingProfile.exact.metadata.bitExactParity)
    #expect(EngineServingProfile.fast.enabledKernels == ["nax-tf32"])
    #expect(!EngineServingProfile.fast.metadata.bitExactParity)
  }

  @Test func requestsCannotSwitchTheLoadedProfile() throws {
    #expect(try EngineServingProfile.resolve(requested: nil, loaded: .fast) == .fast)
    #expect(try EngineServingProfile.resolve(requested: "fast", loaded: .fast) == .fast)
    #expect(throws: CoreFailure.self) { try EngineServingProfile.resolve(requested: "exact", loaded: .fast) }
    #expect(EngineServingProfile.fast.loadProblem(batchInvariant: true) != nil)
    #expect(EngineServingProfile.exact.loadProblem(batchInvariant: true) == nil)
  }
}
