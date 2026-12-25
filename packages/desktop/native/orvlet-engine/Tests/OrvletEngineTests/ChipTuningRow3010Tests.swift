// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing

@testable import OrvletEngine

/// Row 3010: the MacBook Neo (Apple A18 Pro) profile and its tuned defaults
/// (specs/orvlet-engine-chip-profile-macbook-neo-row-3010.md).
@Suite struct ChipTuningRow3010Tests {
  private func neoProfile() -> ChipProfile {
    ChipProfile.make(brand: "Apple A18 Pro", gpuCores: 5, memoryBytes: 8 * 1_073_741_824,
      performanceCores: 2, efficiencyCores: 4, osMajor: 27)
  }

  @Test func parsesTheMacBookNeoChipAndOnlyThatAChip() {
    let parsed = ChipProfile.parse(brand: "Apple A18 Pro")
    #expect(parsed.family == .a18Pro && parsed.tier == .pro)
    #expect(ChipProfile.parse(brand: "Apple A18").family == .unknown, "a bare A18 is not a Mac")
    #expect(ChipProfile.parse(brand: "Apple A19 Pro").family == .unknown, "a newer A-chip is never guessed")
    let neo = neoProfile()
    #expect(neo.isMacBookNeo && !neo.hasGPUTensorOps && !neo.hasAMX && !neo.hasSME && neo.hasNeuralEngine)
  }

  @Test func theNeoGetsEveryTunedDefault() {
    let tuning = ChipTuning.for(neoProfile())
    #expect(tuning.weightBits == 4, "4-bit quant choice for a full-precision checkpoint")
    #expect(tuning.kvBits == 16 && tuning.kvGroupSize == nil, "full-precision KV under an 8K ceiling")
    #expect(tuning.contextTokens == 8192, "8K cache ceiling")
    #expect(tuning.parallel == 1 && tuning.prefillChunk == 256, "single request, small prefill chunks")
    #expect(tuning.thermal.startsAtState == 1, "a fanless Mac yields at fair thermal state")
    #expect(tuning.thermal.fairDutyCycle == 0.85 && tuning.thermal.seriousDutyCycle == 0.6)
    #expect(tuning.reasons.contains { $0.contains("MacBook Neo") })

    var profile = NativeLoadProfile()
    tuning.apply(to: &profile, model: "orvlet/microsoft--Phi-4-mini-instruct")
    #expect(profile.kvPrecision == .float16 && profile.kvGroupSize == nil)
    #expect(profile.context == .tokens(8192))
    #expect(profile.parallel == 1 && profile.prefillChunk == 256)
    #expect(profile.chipTuning?.weightBits == 4)
  }

  @Test func theNeoTuningIsGatedByTheMeasuredModelWin() {
    let tuning = ChipTuning.for(neoProfile())
    var win = NativeLoadProfile()
    tuning.apply(to: &win, model: "orvlet/microsoft--Phi-4-mini-instruct")
    #expect(win.prefillChunk == 256 && win.context == .tokens(8_192) && win.parallel == 1)
    #expect(win.chipTuning?.weightBits == 4)
    var loss = NativeLoadProfile()
    tuning.apply(to: &loss, model: "orvlet/Qwen--Qwen3.5-0.8B")
    #expect(loss == NativeLoadProfile(), "a model whose measured run lost keeps the generic profile")
    var unknown = NativeLoadProfile()
    tuning.apply(to: &unknown, model: nil)
    #expect(unknown == NativeLoadProfile(), "no measured win means no tuned defaults")
    #expect(!ChipTuning.measuredWin(for: "orvlet/Qwen--Qwen3.5-0.8B"))
  }

  @Test func everyMSeriesKeepsItsOwnDefaultsAndPolicy() {
    let cases: [(String, ChipProfile.Family, Int)] = [
      ("Apple M1", .m1, 1024), ("Apple M2 Pro", .m2, 1024), ("Apple M3 Max", .m3, 2048),
      ("Apple M4", .m4, 2048), ("Apple M5 Max", .m5, 2048),
    ]
    for (brand, family, tableChunk) in cases {
      let profile = ChipProfile.make(brand: brand, gpuCores: 40, memoryBytes: 128 * 1_073_741_824, osMajor: 26)
      #expect(profile.family == family)
      let tuning = ChipTuning.for(profile)
      #expect(tuning.weightBits == nil && tuning.kvBits == nil && tuning.contextTokens == nil)
      // The optional reporting accessors stay nil (no override); the stored row keeps its table chunk.
      #expect(tuning.parallel == nil && tuning.prefillChunk == tableChunk)
      #expect(tuning.thermal == .standard)
      var base = NativeLoadProfile()
      tuning.apply(to: &base)
      #expect(base.prefillChunk == tableChunk, "\(brand) gets its table prefill chunk")
      #expect(base.parallel == nil && base.context == .automatic && base.kvPrecision == .float16,
        "\(brand) keeps the engine's other load defaults")
      let policy = ChipPolicy.for(profile)
      #expect(policy.matrixUnit == (family <= .m3 ? .amx : .sme))
    }
    #expect(ChipPolicy.for(ChipProfile.make(brand: "Apple M5 Max", osMajor: 26), tensorOpsVerified: true).densePrefill == .tensorOps)
    #expect(ChipPolicy.for(neoProfile(), tensorOpsVerified: true).densePrefill == .shared)
  }

  @Test func aSimulatedProfileComesOnlyFromTheEnvironment() {
    let simulated = ChipProfile.simulated(from: [
      "ORVLET_SIMULATED_CHIP": "Apple A18 Pro", "ORVLET_SIMULATED_MEMORY_BYTES": "8589934592",
      "ORVLET_SIMULATED_GPU_CORES": "5", "ORVLET_SIMULATED_OS_MAJOR": "27",
    ])
    #expect(simulated?.simulated == true && simulated?.isMacBookNeo == true)
    #expect(simulated?.memoryBytes == 8 * 1_073_741_824 && simulated?.gpuCores == 5)
    #expect(ChipProfile.simulated(from: [:]) == nil)
    #expect(ChipProfile.simulated(from: ["ORVLET_SIMULATED_CHIP": " "]) == nil)
    // A typo stays unknown, so it cannot select the Neo defaults by accident.
    let typo = ChipProfile.simulated(from: ["ORVLET_SIMULATED_CHIP": "Apple A18 Pro Max"])
    #expect(typo?.family == .unknown && ChipTuning.for(typo!).weightBits == nil)
  }

  @Test func encodedTuningCarriesTheStatusWireFields() throws {
    // The host's status schema requires the thermal table and reasons; they are computed, so
    // synthesized encoding used to drop them and every status with a chip failed to parse.
    for tuning in [ChipTuning.for(neoProfile()), ChipTuning.for(ChipProfile.make(brand: "Apple M5 Max", osMajor: 26))] {
      let data = try JSONEncoder().encode(tuning)
      let object = try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any])
      #expect(object["thermalStartsAtState"] as? Int == tuning.thermal.startsAtState)
      #expect(object["fairDutyCycle"] as? Double == tuning.thermal.fairDutyCycle)
      #expect(object["seriousDutyCycle"] as? Double == tuning.thermal.seriousDutyCycle)
      #expect(object["criticalDutyCycle"] as? Double == tuning.thermal.criticalDutyCycle)
      #expect(object["reasons"] as? [String] == tuning.reasons)
      #expect(object["prefillChunk"] as? Int == tuning.prefillChunk)
      #expect(try JSONDecoder().decode(ChipTuning.self, from: data) == tuning, "the wire round-trips")
    }
  }

  @Test func reportForTheNeoNamesItsFamilyInsteadOfTrapping() {
    let report = ChipTuning.report(neoProfile())
    #expect(report["family"] as? String == "a18pro")
    #expect((report["row"] as? [String: Any])?["id"] as? String == "a18pro.neo")
  }

  @Test func quietDutyNeverRisesWithHeatOnTheNeo() {
    let neo = ChipTuning.for(neoProfile())
    let duties = (UInt32(0)...3).map { state in
      EnginePowerPolicy.resolveTuned(
        mode: .quiet, conditions: EnginePowerConditions(thermalState: state, lowPowerMode: false, powerSource: .ac),
        tuning: neo).dutyCycle
    }
    #expect(duties.allSatisfy { $0 <= 0.5 }, "Quiet keeps its ceiling: \(duties)")
    #expect(zip(duties, duties.dropFirst()).allSatisfy { $0 >= $1 }, "duty is non-increasing with heat: \(duties)")
  }

  @Test func chipQuantizationAppliesOnlyWhereLoadTimeQuantizationIsQualified() {
    let neo = ChipTuning.for(neoProfile())
    func bits(loader: NativeModelLoader = .language, quantized: Bool = false, adapter: Bool = false,
      draft: Bool = false, mtp: Bool = false, paged: Bool = false) -> Int? {
      ChipTuning.tunedQuantizationBits(tuning: neo, loader: loader, isQuantized: quantized,
        hasAdapter: adapter, hasDraft: draft, hasMTP: mtp, paged: paged)
    }
    #expect(bits() == 4, "a plain full-precision MLX text checkpoint takes the tuned quant choice")
    #expect(bits(loader: .vision) == nil, "vision loads keep their own precision")
    #expect(bits(loader: .gguf) == nil, "GGUF keeps its stored formats")
    #expect(bits(quantized: true) == nil, "an already-quantized checkpoint keeps its precision")
    #expect(bits(adapter: true) == nil)
    #expect(bits(draft: true) == nil)
    #expect(bits(mtp: true) == nil)
    #expect(bits(paged: true) == nil)
    let m5 = ChipTuning.for(ChipProfile.make(brand: "Apple M5 Max", osMajor: 26))
    #expect(ChipTuning.tunedQuantizationBits(tuning: m5, loader: .language, isQuantized: false,
      hasAdapter: false, hasDraft: false, hasMTP: false, paged: false) == nil)
    #expect(ChipTuning.tunedQuantizationBits(tuning: nil, loader: .language, isQuantized: false,
      hasAdapter: false, hasDraft: false, hasMTP: false, paged: false) == nil)
  }

  @Test func chipProfileCommandEvaluatesANamedBrand() {
    var written = ""
    let code = EngineChipProfileCommand.run(["--brand", "Apple A18 Pro", "--memory-bytes", "8589934592"]) { written = $0 }
    #expect(code == 0)
    #expect(written.contains("\"isMacBookNeo\" : true"), "\(written.prefix(300))")
    #expect(written.contains("powerBalanced"))
    #expect(EngineChipProfileCommand.run(["--nope"]) { written = $0 } == 1)
  }

  @Test func thermalPolicyIsTunedForAFanlessMacOnly() {
    let neo = ChipTuning.for(neoProfile())
    let fair = EnginePowerPolicy.resolveTuned(
      mode: .balanced, conditions: EnginePowerConditions(thermalState: 1, lowPowerMode: false, powerSource: .ac), tuning: neo)
    #expect(fair.dutyCycle == 0.85 && fair.backgroundPaused && fair.reasons.contains("thermal-fair"))
    let serious = EnginePowerPolicy.resolveTuned(
      mode: .balanced, conditions: EnginePowerConditions(thermalState: 2, lowPowerMode: false, powerSource: .ac), tuning: neo)
    #expect(serious.dutyCycle == 0.6 && serious.decodeSlotLimit == 1 && serious.reasons.contains("thermal-serious"))
    let critical = EnginePowerPolicy.resolveTuned(
      mode: .balanced, conditions: EnginePowerConditions(thermalState: 3, lowPowerMode: false, powerSource: .ac), tuning: neo)
    #expect(critical.dutyCycle == 0.35 && critical.decodeSlotLimit == 1)

    // An M-series profile keeps the existing table exactly: nothing at fair, 0.75 at serious.
    let standard = ChipTuning.for(ChipProfile.make(brand: "Apple M5 Max", osMajor: 26))
    let mFair = EnginePowerPolicy.resolveTuned(
      mode: .balanced, conditions: EnginePowerConditions(thermalState: 1, lowPowerMode: false, powerSource: .ac), tuning: standard)
    #expect(mFair.dutyCycle == 1 && mFair.reasons.isEmpty)
    let mSerious = EnginePowerPolicy.resolveTuned(
      mode: .balanced, conditions: EnginePowerConditions(thermalState: 2, lowPowerMode: false, powerSource: .ac), tuning: standard)
    #expect(mSerious.dutyCycle == 0.75 && mSerious.decodeSlotLimit == 2)
    // Performance never throttles on either chip.
    #expect(EnginePowerPolicy.resolveTuned(
      mode: .performance, conditions: EnginePowerConditions(thermalState: 3, lowPowerMode: false, powerSource: .ac), tuning: neo).dutyCycle == 1)
  }
}
