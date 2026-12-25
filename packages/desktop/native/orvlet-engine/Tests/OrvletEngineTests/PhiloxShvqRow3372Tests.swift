// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU Swift unit tests (zero Metal/GPU execution) for row 3372
// Philox4x32-10, its uniform stream, and SHVQ manifest admission,
// mirroring the shared TypeScript reference tests in
// `council-r3-seat2-wave-a3b.test.ts`.

import Foundation
import Testing
@testable import OrvletEngine

@Suite(.serialized)
struct PhiloxShvqRow3372Tests {

  @Test func philoxZeroAddressMatchesReferenceVector() throws {
    #expect(try philox3372(counter: [0, 0, 0, 0], key: [0, 0]) == [0x6627e8d5, 0xe169c58d, 0xbc57ac4c, 0x9b00dbd8])
    #expect(throws: CoreFailure.self) { _ = try philox3372(counter: [0, 0, 0], key: [0, 0]) }
    #expect(throws: CoreFailure.self) { _ = try philox3372(counter: [0, 0, 0, 0], key: [0]) }
  }

  @Test func randomStreamStaysInUnitIntervalAndAdvancesAcrossBlocks() throws {
    var rng = PhiloxRandomStream(seed: [17, 0])
    var seen = Set<Double>()
    for _ in 0..<16000 {
      let value = try rng.next()
      #expect(value >= 0 && value < 1)
      seen.insert(value)
    }
    #expect(seen.count > 15_000)
    // A fresh stream with the same seed reproduces the same first value.
    var replay = PhiloxRandomStream(seed: [17, 0])
    var fresh = PhiloxRandomStream(seed: [17, 0])
    let replayFirst = try replay.next()
    let freshFirst = try fresh.next()
    #expect(replayFirst == freshFirst)
  }

  @Test func shvqAdmissionAcceptsOnlyAdmittedFormats() throws {
    let manifest: [String: String] = [
      "experts": "SHVQ15_G64", "dense": "HQ4_G32",
      "attention": "HQ8_G32", "head": "HQ8_G32",
    ]
    #expect(try admitShvq3372(manifest: manifest).groupSize == 64)
    #expect(try admitShvq3372(manifest: manifest.merging(["experts": "SHVQ3_G64"]) { _, new in new }).trunkGroupSize == 32)
    #expect(throws: CoreFailure.self) {
      _ = try admitShvq3372(manifest: manifest.merging(["head": "HQ8_G64"]) { _, new in new })
    }
    #expect(throws: CoreFailure.self) {
      _ = try admitShvq3372(manifest: manifest.merging(["experts": "SHVQ15_G32"]) { _, new in new })
    }
    #expect(throws: CoreFailure.self) {
      _ = try admitShvq3372(manifest: ["experts": "SHVQ15_G64"])
    }
  }
}
