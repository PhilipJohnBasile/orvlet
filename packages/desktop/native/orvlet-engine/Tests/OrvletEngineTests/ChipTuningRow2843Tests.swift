// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Metal
import Testing

@testable import OrvletEngine

/// Row 2843: the per-chip tuning table and the engine paths that read it
/// (specs/orvlet-engine-chip-profile-row-2843.md).
@Suite struct ChipTuningRow2843Tests {
  /// Only the chip this table was measured on may claim `measured`; every other row is projected.
  @Test func onlyTheMeasuredChipClaimsMeasuredNumbers() {
    let measured = ChipTuning.table.filter { $0.source == .measured }
    #expect(measured.count == 1)
    #expect(measured.first?.id == "m5.max")
    #expect(measured.first?.sample != nil)
    for row in ChipTuning.table where row.source == .projected {
      #expect(row.sample == nil, "\(row.id) is projected but carries a sample")
    }
  }

  @Test func everyFamilyAndTierResolvesToATableRow() {
    for family in ["M1", "M2", "M3", "M4", "M5"] {
      for tier in ["", " Pro", " Max", " Ultra"] {
        let profile = ChipProfile.make(brand: "Apple \(family)\(tier)", gpuCores: 40, performanceCores: 6, osMajor: 26)
        let row = ChipTuning.resolve(profile)
        #expect(row.id.hasPrefix(family.lowercased()), "\(family)\(tier) resolved to \(row.id)")
        #expect(ChipTuning.defaultCPUThreads(profile) == 6)
      }
    }
  }

  @Test func olderChipsTakeTheConservativeFallbacks() {
    let m1 = ChipProfile.make(brand: "Apple M1", gpuCores: 8, performanceCores: 4, osMajor: 15)
    let row = ChipTuning.resolve(m1)
    #expect(row.prefillChunk == 1024)
    #expect(row.janghPrefill == .tile64F32)
    #expect(!row.matrixUnitPrefill)
    let unknown = ChipTuning.resolve(ChipProfile.make(brand: "Intel", osMajor: 15))
    #expect(unknown.prefillChunk == 1024 && unknown.cpuThreads == .libraryDefault)
    #expect(ChipTuning.defaultCPUThreads(ChipProfile.make(brand: "Intel", osMajor: 15)) == nil)
  }

  /// The JANGH prefill tile is the chip's table entry, and a capability the entry does not claim is
  /// still refused: an M1 row never takes a neural-accelerator tile even when the probe says NAX.
  @Test func janghPrefillTileComesFromTheChipRow() {
    let device = MTLCreateSystemDefaultDevice()
    let m5 = ChipTuning.table.first { $0.id == "m5.max" }!
    let m1 = ChipTuning.table.first { $0.id == "m1.max" }!
    if device != nil {
      #expect(NativeJANGHPrefillKernels.hardwareVariant(device: device, neuralAccelerators: false, tuning: m5) != .nax128SplitX)
      #expect(NativeJANGHPrefillKernels.hardwareVariant(device: device, neuralAccelerators: true, tuning: m1) != .nax128SplitX)
    }
    #expect(NativeJANGHPrefillKernels.hardwareVariant(device: nil, neuralAccelerators: true, tuning: m5) == .tile32F32)
  }

  /// The decode tile and the prefill chunk are read through the table, so a chip row alone changes them.
  @Test func decodeTileAndPrefillChunkUseThisChipsRow() {
    let row = ChipTuning.current
    #expect(row.prefillChunk == NativeMLXEngine.defaultTextPrefillChunk)
    #expect((row.decodeTileRows, row.decodeTileSimdgroups) == MLXRowExactQuantizedMatvec.tile)
  }

  @Test func reportCarriesTheProfileItsRowAndTheWholeTable() throws {
    let profile = ChipProfile.make(brand: "Apple M5 Max", gpuCores: 40, memoryBytes: 128 << 30, performanceCores: 6,
      efficiencyCores: 12, osMajor: 26)
    let report = ChipTuning.report(profile)
    #expect(report["family"] as? String == "m5" && report["tier"] as? String == "max")
    #expect((report["row"] as? [String: Any])?["id"] as? String == "m5.max")
    #expect((report["table"] as? [[String: Any]])?.count == ChipTuning.table.count)
    let data = try JSONSerialization.data(withJSONObject: report, options: [.sortedKeys])
    let decoded = try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any])
    #expect(decoded["object"] as? String == "orvlet.chip-profile")
  }
}
