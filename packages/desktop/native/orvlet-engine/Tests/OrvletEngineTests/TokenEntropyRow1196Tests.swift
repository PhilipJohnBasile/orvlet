// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

@Suite struct TokenEntropyRow1196Tests {
  @Test func normalizedEntropyUsesTheFullFiniteDistribution() {
    let uniform = TokenLogprobMath.evaluate([0, 0, 0, 0], chosen: 0, top: 0)
    #expect(abs((uniform.entropy ?? -1) - 1) < 1e-12)

    let deterministic = TokenLogprobMath.evaluate([0, -.infinity, -.infinity, -.infinity], chosen: 0, top: 0)
    #expect(deterministic.entropy == 0)

    let concentrated = TokenLogprobMath.evaluate([0, -1000, -.infinity, -.infinity], chosen: 0, top: 0)
    #expect(abs(concentrated.entropy ?? -1) < 1e-12)
  }

  @Test func entropyIsAbsentForAnInvalidRowAndOptionalOnTheWire() throws {
    let invalid = TokenLogprobMath.evaluate([-.infinity, .nan], chosen: 0, top: 0)
    #expect(invalid.entropy == nil)

    let measured = LocalTokenLogprob(bytes: [97], logprob: -0.25, top: [], entropy: 0.4)
    let measuredWire = LocalTokenLogprob.wire([measured])
    let measuredData = try JSONSerialization.data(withJSONObject: measuredWire, options: [.sortedKeys])
    #expect(String(decoding: measuredData, as: UTF8.self).contains(#""entropy":0.4"#))

    let legacy = LocalTokenLogprob(bytes: [98], logprob: -0.5, top: [])
    let legacyWire = LocalTokenLogprob.wire([legacy])
    let legacyData = try JSONSerialization.data(withJSONObject: legacyWire, options: [.sortedKeys])
    #expect(!String(decoding: legacyData, as: UTF8.self).contains("entropy"))
  }
}
