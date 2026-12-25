// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Per-chip tuning table (specs/orvlet-engine-chip-profile-row-2843.md): the choices the engine makes from
/// `ChipProfile`, with a measured sample for the chip this table was measured on and projected rows for
/// chips this machine cannot run. A projected row is labelled `projected`; it is never reported as measured.
struct ChipTuning: Codable, Equatable, Sendable {
  enum Source: String, Codable, Sendable { case measured, projected }
  /// The JANGH prefill tile that chip takes (NativeJANGHPrefillKernels).
  enum JANGHPrefill: String, Codable, Sendable { case nax128Split, tile64HalfW, tile64F32 }
  /// Where the CPU-side worker count comes from.
  enum CPUThreads: String, Codable, Sendable { case performanceCores, libraryDefault }

  struct Sample: Codable, Equatable, Sendable {
    let model: String
    let decodeTokensPerSecond: Double
    let prefillTokensPerSecond: Double
    let taken: String
  }

  /// `m5.max` or `unknown`.
  let id: String
  let name: String
  let prefillChunk: Int
  let decodeTileRows: Int
  let decodeTileSimdgroups: Int
  let janghPrefill: JANGHPrefill
  let matrixUnitPrefill: Bool
  let cpuThreads: CPUThreads
  let source: Source
  let sample: Sample?
  let note: String
  /// The MacBook Neo row, by chip identity (row 3010) — never by an incidental tuning number.
  var isNeo: Bool { id == "a18pro.neo" }

  /// Row 3010: chip tuning can be switched off entirely; the loader and the power policy then
  /// behave as they did before the tuned defaults existed.
  static var isEnabled: Bool { ProcessInfo.processInfo.environment["ORVLET_CHIP_TUNING"] != "off" }

  /// Row 3010: a tuned in-situ quant choice for this chip, when the table names one. Derived from
  /// the tuned row, so it is never persisted on its own.
  var weightBits: Int? { isNeo ? 4 : nil }

  /// Row 3010: the thermal table for this chip. M1-M5 start at serious; the fanless Neo starts at fair.
  struct Thermal: Codable, Equatable, Sendable {
    var startsAtState: Int
    var fairDuty: Double
    var seriousDuty: Double
    var criticalDuty: Double
    var seriousSlots: Int
    var criticalSlots: Int
  }

  struct ThermalTuning: Equatable, Sendable {
    let dutyCycle: Double
    let decodeSlots: Int?
    let background: Bool
    let reason: String?
  }

  var thermal: Thermal {
    // The fanless Neo row yields from fair; M-series keeps the standard table.
    isNeo
      ? Thermal(startsAtState: 1, fairDuty: 0.85, seriousDuty: 0.6, criticalDuty: 0.35,
        seriousSlots: 1, criticalSlots: 1)
      : .standard
  }

  /// Row 3010: the thermal-aware duty cycle and slot limit for this chip at a thermal state.
  func thermalPolicy(mode: EnginePowerMode, thermalState: UInt32) -> ThermalTuning? {
    guard mode != .performance else { return nil }
    let startsAt = thermal.startsAtState
    guard Int(thermalState) >= startsAt else { return nil }
    switch thermalState {
    case 3...:
      return ThermalTuning(dutyCycle: thermal.criticalDuty, decodeSlots: thermal.criticalSlots,
        background: true, reason: "thermal-critical")
    case 2:
      return ThermalTuning(dutyCycle: thermal.seriousDuty, decodeSlots: thermal.seriousSlots,
        background: true, reason: "thermal-serious")
    default:
      return ThermalTuning(dutyCycle: thermal.fairDuty, decodeSlots: nil,
        background: true, reason: "thermal-fair")
    }
  }

  static func id(_ profile: ChipProfile) -> String {
    if profile.isMacBookNeo { return "a18pro.neo" }
    guard profile.family != .unknown else { return "unknown" }
    return "\(profile.familyCode).\(profile.tier.rawValue)"
  }

  /// The row for a profile. The M5 Max row is measured on this Mac; every other row is projected from it
  /// (same prefill ceiling and default tile, the family's prefill tile) and says so.
  static func resolve(_ profile: ChipProfile) -> ChipTuning {
    let identifier = id(profile)
    if let row = table.first(where: { $0.id == identifier }) { return row }
    if profile.family == .unknown {
      return ChipTuning(id: "unknown", name: profile.name.isEmpty ? "unknown" : profile.name, prefillChunk: 1024,
        decodeTileRows: 2, decodeTileSimdgroups: 2, janghPrefill: .tile64F32, matrixUnitPrefill: false,
        cpuThreads: .libraryDefault, source: .projected, sample: nil,
        note: "Unknown chip: the conservative path (1,024-token prefill, no tensor ops, library thread count).")
    }
    // A known family whose tier did not parse (for example "Apple M5 Turbo"): keep the family's prefill tile
    // and keep the inherited 2,048-token prefill chunk. Never let `.a18Pro` trigger M5/M6 tensor-op paths.
    let hasTensorFamily = profile.family == .m5 || profile.family == .m6
    let hasApple9OrNewer = profile.family >= .m3 && profile.family <= .m6
    return ChipTuning(id: identifier, name: profile.name, prefillChunk: 2048, decodeTileRows: 2, decodeTileSimdgroups: 2,
      janghPrefill: hasTensorFamily ? .nax128Split : (hasApple9OrNewer ? .tile64HalfW : .tile64F32),
      matrixUnitPrefill: hasTensorFamily, cpuThreads: .performanceCores, source: .projected, sample: nil,
      note: "Unparsed tier on a known family: family-level choices, not measured.")
  }

  /// Rows in `resolve` order. Only `m5.max` carries a measured sample; the rest are projected from its
  /// behaviour and the family's Metal capabilities (spec, "Per-chip numbers").
  static let table: [ChipTuning] = [
    ChipTuning(id: "a18pro.neo", name: "Apple A18 Pro", prefillChunk: 256, decodeTileRows: 2, decodeTileSimdgroups: 2,
      janghPrefill: .tile64F32, matrixUnitPrefill: false, cpuThreads: .performanceCores, source: .projected, sample: nil,
      note: "Apple A18 Pro: MacBook Neo (A18 Pro, 8 GB, fanless) tuned defaults — 4-bit load-time quantization, 8K context ceiling, one request at a time, 256-token prefill chunks, decode yields from fair thermal state. Simulated profile only; no Neo ran here."),
    ChipTuning(id: "m6.ultra", name: "Apple M6 Ultra (projected)", prefillChunk: 2048, decodeTileRows: 2, decodeTileSimdgroups: 2,
      janghPrefill: .nax128Split, matrixUnitPrefill: true, cpuThreads: .performanceCores, source: .projected, sample: nil,
      note: "Projected from M5 Max with native FP8 tensor ops and hybrid ANE+GPU support; no M6 Ultra ran here."),
    ChipTuning(id: "m6.max", name: "Apple M6 Max (projected)", prefillChunk: 2048, decodeTileRows: 2, decodeTileSimdgroups: 2,
      janghPrefill: .nax128Split, matrixUnitPrefill: true, cpuThreads: .performanceCores, source: .projected, sample: nil,
      note: "Projected from M5 Max with native FP8 tensor ops and hybrid ANE+GPU support; no M6 Max ran here."),
    ChipTuning(id: "m6.pro", name: "Apple M6 Pro (projected)", prefillChunk: 2048, decodeTileRows: 2, decodeTileSimdgroups: 2,
      janghPrefill: .nax128Split, matrixUnitPrefill: true, cpuThreads: .performanceCores, source: .projected, sample: nil,
      note: "Projected from M5 Max with native FP8 tensor ops and hybrid ANE+GPU support; no M6 Pro ran here."),
    ChipTuning(id: "m6.base", name: "Apple M6 (projected)", prefillChunk: 2048, decodeTileRows: 2, decodeTileSimdgroups: 2,
      janghPrefill: .nax128Split, matrixUnitPrefill: true, cpuThreads: .performanceCores, source: .projected, sample: nil,
      note: "Projected from M5 Max with native FP8 tensor ops and hybrid ANE+GPU support; no M6 base ran here."),
    ChipTuning(id: "m5.max", name: "Apple M5 Max", prefillChunk: 2048, decodeTileRows: 2, decodeTileSimdgroups: 2,
      janghPrefill: .nax128Split, matrixUnitPrefill: true, cpuThreads: .performanceCores, source: .measured,
      sample: Sample(model: "mlx-community/Phi-4-mini-instruct-4bit", decodeTokensPerSecond: 0, prefillTokensPerSecond: 0,
        taken: "see the row 2843 receipt"),
      note: "GPU Neural Accelerators (Metal 4 / 4.1 tensor ops), SME2/SME2.1 (512-bit SVL), 40-core Apple10 GPU, 6 Super / 12 Performance cores (0 efficiency)."),
    ChipTuning(id: "m5.ultra", name: "Apple M5 Ultra (projected)", prefillChunk: 2048, decodeTileRows: 2, decodeTileSimdgroups: 2,
      janghPrefill: .nax128Split, matrixUnitPrefill: true, cpuThreads: .performanceCores, source: .projected, sample: nil,
      note: "Projected from M5 Max; no M5 Ultra ran here. A two-die chip still passes the row 2185 parity check at load."),
    ChipTuning(id: "m5.pro", name: "Apple M5 Pro (projected)", prefillChunk: 2048, decodeTileRows: 2, decodeTileSimdgroups: 2,
      janghPrefill: .nax128Split, matrixUnitPrefill: true, cpuThreads: .performanceCores, source: .projected, sample: nil,
      note: "Projected from M5 Max; no M5 Pro ran here."),
    ChipTuning(id: "m5.base", name: "Apple M5 (projected)", prefillChunk: 2048, decodeTileRows: 2, decodeTileSimdgroups: 2,
      janghPrefill: .nax128Split, matrixUnitPrefill: true, cpuThreads: .performanceCores, source: .projected, sample: nil,
      note: "Projected from M5 Max; no M5 base ran here."),
    ChipTuning(id: "m4.ultra", name: "Apple M4 Ultra (projected)", prefillChunk: 2048, decodeTileRows: 2, decodeTileSimdgroups: 2,
      janghPrefill: .tile64HalfW, matrixUnitPrefill: false, cpuThreads: .performanceCores, source: .projected, sample: nil,
      note: "Projected: Apple9 GPU, SME, no Metal 4 tensor ops. No M4 ran here."),
    ChipTuning(id: "m4.max", name: "Apple M4 Max (projected)", prefillChunk: 2048, decodeTileRows: 2, decodeTileSimdgroups: 2,
      janghPrefill: .tile64HalfW, matrixUnitPrefill: false, cpuThreads: .performanceCores, source: .projected, sample: nil,
      note: "Projected: Apple9 GPU, SME, no Metal 4 tensor ops. No M4 ran here."),
    ChipTuning(id: "m4.pro", name: "Apple M4 Pro (projected)", prefillChunk: 2048, decodeTileRows: 2, decodeTileSimdgroups: 2,
      janghPrefill: .tile64HalfW, matrixUnitPrefill: false, cpuThreads: .performanceCores, source: .projected, sample: nil,
      note: "Projected: Apple9 GPU, SME, no Metal 4 tensor ops. No M4 ran here."),
    ChipTuning(id: "m4.base", name: "Apple M4 (projected)", prefillChunk: 2048, decodeTileRows: 2, decodeTileSimdgroups: 2,
      janghPrefill: .tile64HalfW, matrixUnitPrefill: false, cpuThreads: .performanceCores, source: .projected, sample: nil,
      note: "Projected: Apple9 GPU, SME, no Metal 4 tensor ops. No M4 ran here."),
    ChipTuning(id: "m3.ultra", name: "Apple M3 Ultra (projected)", prefillChunk: 2048, decodeTileRows: 2, decodeTileSimdgroups: 2,
      janghPrefill: .tile64HalfW, matrixUnitPrefill: false, cpuThreads: .performanceCores, source: .projected, sample: nil,
      note: "Projected: Apple9 GPU, AMX, no SME. No M3 ran here."),
    ChipTuning(id: "m3.max", name: "Apple M3 Max (projected)", prefillChunk: 2048, decodeTileRows: 2, decodeTileSimdgroups: 2,
      janghPrefill: .tile64HalfW, matrixUnitPrefill: false, cpuThreads: .performanceCores, source: .projected, sample: nil,
      note: "Projected: Apple9 GPU, AMX, no SME. No M3 ran here."),
    ChipTuning(id: "m3.pro", name: "Apple M3 Pro (projected)", prefillChunk: 2048, decodeTileRows: 2, decodeTileSimdgroups: 2,
      janghPrefill: .tile64HalfW, matrixUnitPrefill: false, cpuThreads: .performanceCores, source: .projected, sample: nil,
      note: "Projected: Apple9 GPU, AMX, no SME. No M3 ran here."),
    ChipTuning(id: "m3.base", name: "Apple M3 (projected)", prefillChunk: 2048, decodeTileRows: 2, decodeTileSimdgroups: 2,
      janghPrefill: .tile64HalfW, matrixUnitPrefill: false, cpuThreads: .performanceCores, source: .projected, sample: nil,
      note: "Projected: Apple9 GPU, AMX, no SME. No M3 ran here."),
    ChipTuning(id: "m2.ultra", name: "Apple M2 Ultra (projected)", prefillChunk: 1024, decodeTileRows: 2, decodeTileSimdgroups: 2,
      janghPrefill: .tile64F32, matrixUnitPrefill: false, cpuThreads: .performanceCores, source: .projected, sample: nil,
      note: "Projected: pre-Metal-4 GPU, AMX, no SME; 1,024-token prefill ceiling. No M2 ran here."),
    ChipTuning(id: "m2.max", name: "Apple M2 Max (projected)", prefillChunk: 1024, decodeTileRows: 2, decodeTileSimdgroups: 2,
      janghPrefill: .tile64F32, matrixUnitPrefill: false, cpuThreads: .performanceCores, source: .projected, sample: nil,
      note: "Projected: pre-Metal-4 GPU, AMX, no SME; 1,024-token prefill ceiling. No M2 ran here."),
    ChipTuning(id: "m2.pro", name: "Apple M2 Pro (projected)", prefillChunk: 1024, decodeTileRows: 2, decodeTileSimdgroups: 2,
      janghPrefill: .tile64F32, matrixUnitPrefill: false, cpuThreads: .performanceCores, source: .projected, sample: nil,
      note: "Projected: pre-Metal-4 GPU, AMX, no SME; 1,024-token prefill ceiling. No M2 ran here."),
    ChipTuning(id: "m2.base", name: "Apple M2 (projected)", prefillChunk: 1024, decodeTileRows: 2, decodeTileSimdgroups: 2,
      janghPrefill: .tile64F32, matrixUnitPrefill: false, cpuThreads: .performanceCores, source: .projected, sample: nil,
      note: "Projected: pre-Metal-4 GPU, AMX, no SME; 1,024-token prefill ceiling. No M2 ran here."),
    ChipTuning(id: "m1.ultra", name: "Apple M1 Ultra (projected)", prefillChunk: 1024, decodeTileRows: 2, decodeTileSimdgroups: 2,
      janghPrefill: .tile64F32, matrixUnitPrefill: false, cpuThreads: .performanceCores, source: .projected, sample: nil,
      note: "Projected: pre-Metal-4 GPU, AMX, no SME; 1,024-token prefill ceiling. No M1 ran here."),
    ChipTuning(id: "m1.max", name: "Apple M1 Max (projected)", prefillChunk: 1024, decodeTileRows: 2, decodeTileSimdgroups: 2,
      janghPrefill: .tile64F32, matrixUnitPrefill: false, cpuThreads: .performanceCores, source: .projected, sample: nil,
      note: "Projected: pre-Metal-4 GPU, AMX, no SME; 1,024-token prefill ceiling. No M1 ran here."),
    ChipTuning(id: "m1.pro", name: "Apple M1 Pro (projected)", prefillChunk: 1024, decodeTileRows: 2, decodeTileSimdgroups: 2,
      janghPrefill: .tile64F32, matrixUnitPrefill: false, cpuThreads: .performanceCores, source: .projected, sample: nil,
      note: "Projected: pre-Metal-4 GPU, AMX, no SME; 1,024-token prefill ceiling. No M1 ran here."),
    ChipTuning(id: "m1.base", name: "Apple M1 (projected)", prefillChunk: 1024, decodeTileRows: 2, decodeTileSimdgroups: 2,
      janghPrefill: .tile64F32, matrixUnitPrefill: false, cpuThreads: .performanceCores, source: .projected, sample: nil,
      note: "Projected: pre-Metal-4 GPU, AMX, no SME; 1,024-token prefill ceiling. No M1 ran here."),
  ]

  /// This Mac's row.
  static var current: ChipTuning { resolve(.current) }

  /// The CPU worker count this chip uses when the load names none. The performance cores are where a
  /// decode step's matvec and sampling run; the efficiency cores keep the rest of the app responsive.
  static func defaultCPUThreads(_ profile: ChipProfile = .current) -> Int? {
    switch resolve(profile).cpuThreads {
    case .performanceCores: return profile.performanceCores.map { max(1, $0) }
    case .libraryDefault: return nil
    }
  }

  /// One JSON document for the receipt and the CLI: the profile, its row, and the whole table.
  static func report(_ profile: ChipProfile = .current) -> [String: Any] {
    let row = resolve(profile)
    func object(_ row: ChipTuning) -> [String: Any] {
      var value: [String: Any] = ["id": row.id, "name": row.name, "prefillChunk": row.prefillChunk,
        "decodeTile": "\(row.decodeTileRows)x\(row.decodeTileSimdgroups)", "janghPrefill": row.janghPrefill.rawValue,
        "matrixUnitPrefill": row.matrixUnitPrefill, "cpuThreads": row.cpuThreads.rawValue,
        "source": row.source.rawValue, "note": row.note]
      if let sample = row.sample {
        value["sample"] = ["model": sample.model, "decodeTokensPerSecond": sample.decodeTokensPerSecond,
          "prefillTokensPerSecond": sample.prefillTokensPerSecond, "taken": sample.taken]
      }
      return value
    }
    let policy = ChipPolicy.for(profile, tensorOpsVerified: row.source == .measured && row.matrixUnitPrefill)
    let family = profile.familyCode
    var result: [String: Any] = ["object": "orvlet.chip-profile", "chip": profile.name, "family": family,
      "tier": profile.tier.rawValue, "gpuCores": profile.gpuCores ?? 0, "memoryBytes": profile.memoryBytes ?? 0,
      "performanceCores": profile.performanceCores ?? 0, "efficiencyCores": profile.efficiencyCores ?? 0,
      "osMajor": profile.osMajor, "hasGPUTensorOps": profile.hasGPUTensorOps,
      "hasNativeFP8TensorOps": profile.hasNativeFP8TensorOps, "hasAMX": profile.hasAMX,
      "hasSME": profile.hasSME, "hasNeuralEngine": profile.hasNeuralEngine,
      "supportsHybridANEGPU": profile.supportsHybridANEGPU, "densePrefill": policy.densePrefill.rawValue,
      "matrixUnit": policy.matrixUnit.rawValue, "row": object(row), "table": table.map(object)]
    if let perfLevel0Name = profile.perfLevel0Name { result["perfLevel0Name"] = perfLevel0Name }
    if let perfLevel1Name = profile.perfLevel1Name { result["perfLevel1Name"] = perfLevel1Name }
    if let hardwareCapabilities = profile.hardwareCapabilities {
      result["hardwareCapabilities"] = hardwareCapabilities.dictionary
    }
    return result
  }
}

extension ChipTuning {
  /// The explicit-profile form used by the `chip-profile` command.
  static func `for`(_ profile: ChipProfile) -> ChipTuning { resolve(profile) }

  /// Row 3010: the tuned quant choice the loader may apply, or nil. Load-time quantization is
  /// qualified only for a full-precision MLX text model without adapters, a draft, native MTP or
  /// the paged cache; anywhere else the tuned choice is dropped, never a refusal.
  static func tunedQuantizationBits(tuning: ChipTuning?, loader: NativeModelLoader, isQuantized: Bool,
    hasAdapter: Bool, hasDraft: Bool, hasMTP: Bool, paged: Bool) -> Int? {
    guard isEnabled, let bits = tuning?.weightBits, loader == .language, !isQuantized,
      !hasAdapter, !hasDraft, !hasMTP, !paged else { return nil }
    return bits
  }

  /// Row 3010: models whose measured Neo-tuned-versus-Generic comparison won. The Neo defaults
  /// are applied only to these; a model measured to lose keeps the generic profile. Evidence:
  /// docs/parity-workstreams/receipts/row3010-20261109-q-owner2/bench-phi-*.json (Phi-4-mini:
  /// 151.2 vs 46.7 decode tok/s, 2.39 vs 7.90 GB peak Metal) and bench-*.json (Qwen3.5-0.8B VLM:
  /// 227.0 vs 235.9 tok/s, 1.62 vs 1.60 GB — a loss, so it is not listed).
  static let measuredWinModels = ["microsoft--Phi-4-mini-instruct"]

  /// The measured-win rule: the model's catalog id names a winning checkpoint. No model, or one
  /// whose comparison was not a win, gets no tuned defaults.
  static func measuredWin(for model: String?) -> Bool {
    guard let model, !model.isEmpty else { return false }
    let normalized = model.lowercased()
    return measuredWinModels.contains { normalized.contains($0.lowercased()) }
  }

  /// Row 3010: apply the chip defaults to a load profile before explicit request fields override
  /// them. Every M-series row applies its table prefill chunk (1,024 on M1/M2, 2,048 on M3–M5)
  /// to every model. The Neo's low-memory knobs are applied only to a model whose measured
  /// tuned-vs-Generic comparison won (the row 1726 keep/reject gate): a measured loss, or an
  /// unknown model, keeps the generic profile.
  func apply(to profile: inout NativeLoadProfile, model: String? = nil) {
    guard Self.isEnabled else { return }
    if isNeo {
      guard Self.measuredWin(for: model) else { return }
    } else {
      profile.prefillChunk = prefillChunk
      return
    }
    profile.prefillChunk = prefillChunk
    profile.parallel = 1
    profile.context = .tokens(8_192)
    profile.kvPrecision = .float16
    profile.chipTuning = self
  }
}

extension ChipTuning.Thermal {
  /// The M-series thermal table: yield from serious state.
  static let standard = ChipTuning.Thermal(startsAtState: 2, fairDuty: 0.85, seriousDuty: 0.75,
    criticalDuty: 0.5, seriousSlots: 2, criticalSlots: 1)
  var fairDutyCycle: Double { fairDuty }
  var seriousDutyCycle: Double { seriousDuty }
  var criticalDutyCycle: Double { criticalDuty }
}

extension ChipTuning {
  /// The `chip-profile` command reports the same knobs the loader applies.
  var kvBits: Int? { isNeo ? 16 : nil }
  var kvGroupSize: Int? { nil }
  var contextTokens: Int? { isNeo ? 8_192 : nil }
  var parallel: Int? { isNeo ? 1 : nil }
  var reasons: [String] { [note] }

  /// The status wire carries the tuned defaults too (row 3010): the host schema requires the
  /// thermal table and the reasons, which are computed and so absent from synthesized encoding.
  /// Decoding stays synthesized over the stored fields; the extra keys are ignored on the way in.
  private enum WireKeys: String, CodingKey {
    case id, name, prefillChunk, decodeTileRows, decodeTileSimdgroups, janghPrefill,
      matrixUnitPrefill, cpuThreads, source, sample, note, weightBits, kvBits, kvGroupSize,
      contextTokens, parallel, thermalStartsAtState, fairDutyCycle, seriousDutyCycle,
      criticalDutyCycle, reasons
  }

  func encode(to encoder: any Encoder) throws {
    var container = encoder.container(keyedBy: WireKeys.self)
    try container.encode(id, forKey: .id)
    try container.encode(name, forKey: .name)
    try container.encode(prefillChunk, forKey: .prefillChunk)
    try container.encode(decodeTileRows, forKey: .decodeTileRows)
    try container.encode(decodeTileSimdgroups, forKey: .decodeTileSimdgroups)
    try container.encode(janghPrefill, forKey: .janghPrefill)
    try container.encode(matrixUnitPrefill, forKey: .matrixUnitPrefill)
    try container.encode(cpuThreads, forKey: .cpuThreads)
    try container.encode(source, forKey: .source)
    try container.encodeIfPresent(sample, forKey: .sample)
    try container.encode(note, forKey: .note)
    try container.encodeIfPresent(weightBits, forKey: .weightBits)
    try container.encodeIfPresent(kvBits, forKey: .kvBits)
    try container.encodeIfPresent(kvGroupSize, forKey: .kvGroupSize)
    try container.encodeIfPresent(contextTokens, forKey: .contextTokens)
    try container.encodeIfPresent(parallel, forKey: .parallel)
    try container.encode(thermal.startsAtState, forKey: .thermalStartsAtState)
    try container.encode(thermal.fairDutyCycle, forKey: .fairDutyCycle)
    try container.encode(thermal.seriousDutyCycle, forKey: .seriousDutyCycle)
    try container.encode(thermal.criticalDutyCycle, forKey: .criticalDutyCycle)
    try container.encode(reasons, forKey: .reasons)
  }
}
