// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Testing

@testable import OrvletEngine

@Suite struct ChipProfileRow2843Tests {
  @Test func parsesEveryFamilyAndTier() {
    let cases: [(String, ChipProfile.Family, ChipProfile.Tier)] = [
      ("Apple M1", .m1, .base), ("Apple M1 Pro", .m1, .pro), ("Apple M1 Ultra", .m1, .ultra), ("Apple M2 Max", .m2, .max),
      ("Apple M3 Pro", .m3, .pro), ("Apple M4", .m4, .base), ("Apple M4 Max", .m4, .max), ("Apple M5 Max", .m5, .max),
      ("Apple M5 Ultra", .m5, .ultra), ("Apple M5", .m5, .base),
      ("Apple M6", .m6, .base), ("Apple M6 Pro", .m6, .pro), ("Apple M6 Max", .m6, .max), ("Apple M6 Ultra", .m6, .ultra),
    ]
    for (brand, family, tier) in cases {
      let parsed = ChipProfile.parse(brand: brand)
      #expect(parsed.family == family && parsed.tier == tier, "\(brand)")
    }
  }

  @Test func unknownNamesAreNeverGuessed() {
    for brand in ["", "Intel(R) Core(TM) i9", "Apple M9 Max", "Apple M7 Max", "Apple A18", "Apple M5 Turbo"] {
      let parsed = ChipProfile.parse(brand: brand)
      #expect(parsed.family == .unknown || (brand == "Apple M5 Turbo" && parsed.tier == .unknown), "\(brand)")
    }
  }

  @Test func capabilitiesFollowFamilyAndOS() {
    func profile(_ brand: String, os: Int) -> ChipProfile { ChipProfile.make(brand: brand, osMajor: os) }
    #expect(profile("Apple M5 Max", os: 26).hasGPUTensorOps)
    #expect(!profile("Apple M5 Max", os: 15).hasGPUTensorOps)
    #expect(!profile("Apple M4 Max", os: 27).hasGPUTensorOps)
    #expect(profile("Apple M1", os: 15).hasAMX && !profile("Apple M1", os: 15).hasSME)
    #expect(profile("Apple M3 Pro", os: 15).hasAMX)
    #expect(profile("Apple M4", os: 15).hasSME && !profile("Apple M4", os: 15).hasAMX)
    #expect(profile("Apple M5 Max", os: 26).hasSME)
    #expect(!profile("Intel", os: 15).hasNeuralEngine)
    #expect(profile("Apple M2", os: 15).hasNeuralEngine)
  }

  @Test func policyFallsBackToTheSharedPathUnlessTensorOpsAreVerified() {
    let m5 = ChipProfile.make(brand: "Apple M5 Max", osMajor: 26)
    #expect(ChipPolicy.for(m5).densePrefill == .shared)
    #expect(ChipPolicy.for(m5, tensorOpsVerified: true).densePrefill == .tensorOps)
    let m1 = ChipProfile.make(brand: "Apple M1", osMajor: 26)
    #expect(ChipPolicy.for(m1, tensorOpsVerified: true).densePrefill == .shared)
    #expect(ChipPolicy.for(m1).matrixUnit == .amx)
    #expect(ChipPolicy.for(m5).matrixUnit == .sme)
    #expect(ChipPolicy.for(ChipProfile.make(brand: "", osMajor: 26)).matrixUnit == .none)
  }

  @Test func thisMacIsDetected() {
    let current = ChipProfile.current
    #expect(current.family != .unknown, "\(current.name)")
    #expect((current.performanceCores ?? 0) > 0)
  }
}
