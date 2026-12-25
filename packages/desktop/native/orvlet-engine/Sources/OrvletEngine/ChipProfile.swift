// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CLabGGUF
import Darwin
import Foundation
import Metal
import MLX

/// The Apple silicon this engine runs on (specs/orvlet-engine-chip-profile-row-2843.md). Parsing is a pure function of the
/// brand string, so every family is tested without owning the chip.
struct ChipProfile: Equatable, Sendable {
  enum Family: Int, Comparable, Sendable {
    case unknown = 0, m1 = 1, m2 = 2, m3 = 3, m4 = 4, m5 = 5, m6 = 6
    /// The MacBook Neo's A-series chip (Apple A18 Pro; row 3010). It is not an M-series chip and has
    /// no M-series matrix unit or Metal 4 tensor-op path. Kept outside the M-series rawValue range.
    case a18Pro = 100
    static func < (lhs: Family, rhs: Family) -> Bool { lhs.rawValue < rhs.rawValue }
  }
  enum Tier: String, Sendable { case unknown, base, pro, max, ultra }

  /// Live hardware capability probe (specs/m5-neural-accelerators.md,
  /// specs/orvlet-engine-chip-profile-row-2843.md). Populated only for non-simulated host profiles so
  /// brand-only tests and simulated chips never leak host silicon probes.
  struct HardwareCapabilities: Codable, Equatable, Sendable {
    let perfLevel0Name: String?
    let perfLevel1Name: String?
    let superCores: Int
    let performanceClusterCores: Int
    let efficiencyClusterCores: Int
    let sme: Bool
    let sme2: Bool
    let sme2p1: Bool
    let smeB16B16: Bool
    let smeF16F16: Bool
    let smeF64F64: Bool
    let smeI16I64: Bool
    let smeMaxSVLBytes: Int
    let bf16: Bool
    let fp16: Bool
    let i8mm: Bool
    let dotProd: Bool
    let fhm: Bool
    let lse2: Bool
    let wfxt: Bool
    let mte4: Bool
    let cpuFP8: Bool
    let smeF8F16: Bool
    let smeF8F32: Bool
    let smeLUTv2: Bool
    let gpuArchitecture: String
    let metalDeviceName: String?
    let supportsApple10: Bool
    let supportsMetal4: Bool
    let metal41TensorFormats: [String]
    let mlxNAXActive: Bool
    let llamaMetalAvailable: Bool
    let llamaMetalTensorOps: Bool
    let tf32Enabled: Bool
    let maxRecommendedWorkingSetBytes: UInt64
    let maxBufferLengthBytes: UInt64

    var dictionary: [String: Any] {
      var result: [String: Any] = [
        "superCores": superCores,
        "performanceClusterCores": performanceClusterCores,
        "efficiencyClusterCores": efficiencyClusterCores,
        "sme": sme,
        "sme2": sme2,
        "sme2p1": sme2p1,
        "smeB16B16": smeB16B16,
        "smeF16F16": smeF16F16,
        "smeF64F64": smeF64F64,
        "smeI16I64": smeI16I64,
        "smeMaxSVLBytes": smeMaxSVLBytes,
        "bf16": bf16,
        "fp16": fp16,
        "i8mm": i8mm,
        "dotProd": dotProd,
        "fhm": fhm,
        "lse2": lse2,
        "wfxt": wfxt,
        "mte4": mte4,
        "cpuFP8": cpuFP8,
        "smeF8F16": smeF8F16,
        "smeF8F32": smeF8F32,
        "smeLUTv2": smeLUTv2,
        "gpuArchitecture": gpuArchitecture,
        "supportsApple10": supportsApple10,
        "supportsMetal4": supportsMetal4,
        "metal41TensorFormats": metal41TensorFormats,
        "mlxNAXActive": mlxNAXActive,
        "llamaMetalAvailable": llamaMetalAvailable,
        "llamaMetalTensorOps": llamaMetalTensorOps,
        "tf32Enabled": tf32Enabled,
        "maxRecommendedWorkingSetBytes": maxRecommendedWorkingSetBytes,
        "maxBufferLengthBytes": maxBufferLengthBytes,
      ]
      if let perfLevel0Name { result["perfLevel0Name"] = perfLevel0Name }
      if let perfLevel1Name { result["perfLevel1Name"] = perfLevel1Name }
      if let metalDeviceName { result["metalDeviceName"] = metalDeviceName }
      return result
    }
  }

  var family: Family
  var tier: Tier
  var name: String
  var gpuCores: Int?
  var memoryBytes: UInt64?
  var performanceCores: Int?
  var efficiencyCores: Int?
  var osMajor: Int
  /// True when this profile came from `ORVLET_SIMULATED_CHIP` rather than this Mac (row 3010). The
  /// engine status and the CLI label it, so a simulation is never read as a measurement.
  var simulated: Bool = false
  /// Live `hw.perflevel0.name` / `hw.perflevel1.name` labels on this Mac (e.g. "Super" and
  /// "Performance" on M5 Max); nil for brand-only or simulated profiles.
  var perfLevel0Name: String? = nil
  var perfLevel1Name: String? = nil
  /// Live silicon capability probe on this Mac; nil for brand-only or simulated profiles.
  var hardwareCapabilities: HardwareCapabilities? = nil

  /// Short lowercase family token (`m1`..`m6`, `a18pro`, or `unknown`).
  var familyCode: String {
    switch family {
    case .unknown: "unknown"
    case .m1: "m1"
    case .m2: "m2"
    case .m3: "m3"
    case .m4: "m4"
    case .m5: "m5"
    case .m6: "m6"
    case .a18Pro: "a18pro"
    }
  }

  /// Apple Silicon M-series generation (`1` for M1 ... `6` for M6, `0` for unknown or A-series).
  /// Excludes `.a18Pro` (whose `rawValue` is 100) so `generation >= 5` safely gates M5+ matrix units.
  var generation: Int {
    guard family != .a18Pro else { return 0 }
    return family.rawValue
  }

  /// The Metal 4 tensor API on the GPU Neural Accelerators: M5 and M6, macOS 26 or newer. An A-series
  /// chip is never treated as M5/M6, whatever its raw value.
  var hasGPUTensorOps: Bool { (family == .m5 || family == .m6) && osMajor >= 26 }
  /// Native hardware FP8 tensor ops on Apple M6 (macOS 26 or newer).
  var hasNativeFP8TensorOps: Bool { family == .m6 && osMajor >= 26 }
  /// The matrix coprocessor behind Accelerate on M1-M3 (M4 and newer expose SME instead).
  var hasAMX: Bool { family >= .m1 && family <= .m3 }
  var hasSME: Bool { family == .m4 || family == .m5 || family == .m6 }
  /// Reached through Core ML or Vision only.
  var hasNeuralEngine: Bool { family != .unknown }
  /// Whether this Mac qualifies for the contention-gated hybrid ANE + GPU accelerator pipeline
  /// (`specs/hybrid-ane-gpu-acceleration.md`). M1-M6 qualify; MacBook Neo stays on its low-memory GPU path.
  var supportsHybridANEGPU: Bool { hasNeuralEngine && !isMacBookNeo }
  /// Apple A18 Pro is the MacBook Neo's chip (Apple's MacBook Neo technical specifications).
  var isMacBookNeo: Bool { family == .a18Pro }

  /// `Apple M5 Max` -> (.m5, .max), `Apple M6 Max` -> (.m6, .max). Anything else is `.unknown`; a newer number is never guessed.
  /// `Apple A18 Pro` is the one A-series Mac chip (MacBook Neo); `Apple A18` alone is not a Mac.
  static func parse(brand: String) -> (family: Family, tier: Tier) {
    let words = brand.split(separator: " ").map(String.init)
    guard words.count >= 2, words[0] == "Apple" else { return (.unknown, .unknown) }
    let model = words[1]
    if model == "A18", words.count == 3, words[2] == "Pro" { return (.a18Pro, .pro) }
    guard model.count == 2, model.first == "M", let digit = Int(model.dropFirst()), (1...6).contains(digit),
      let family = Family(rawValue: digit), family != .unknown else {
      return (.unknown, .unknown)
    }
    guard words.count >= 3 else { return (family, .base) }
    switch words[2] {
    case "Pro": return (family, .pro)
    case "Max": return (family, .max)
    case "Ultra": return (family, .ultra)
    default: return (family, .unknown)
    }
  }

  static func make(brand: String, gpuCores: Int? = nil, memoryBytes: UInt64? = nil, performanceCores: Int? = nil,
    efficiencyCores: Int? = nil, osMajor: Int, simulated: Bool = false) -> ChipProfile {
    let parsed = parse(brand: brand)
    return ChipProfile(family: parsed.family, tier: parsed.tier, name: brand, gpuCores: gpuCores, memoryBytes: memoryBytes,
      performanceCores: performanceCores, efficiencyCores: efficiencyCores, osMajor: osMajor, simulated: simulated)
  }

  /// A simulated profile from environment overrides (row 3010), or nil when no brand is set. Only
  /// `ORVLET_SIMULATED_CHIP` starts a simulation; the other values refine it. An unparsable name
  /// stays `.unknown` so a typo cannot quietly pick tuned defaults for the wrong chip.
  static func simulated(from environment: [String: String]) -> ChipProfile? {
    guard let brand = environment["ORVLET_SIMULATED_CHIP"]?.trimmingCharacters(in: .whitespaces), !brand.isEmpty else {
      return nil
    }
    func int(_ key: String) -> Int? { environment[key].flatMap { Int($0) } }
    return make(brand: brand, gpuCores: int("ORVLET_SIMULATED_GPU_CORES"),
      memoryBytes: int("ORVLET_SIMULATED_MEMORY_BYTES").map { UInt64(max(0, $0)) },
      performanceCores: int("ORVLET_SIMULATED_PERFORMANCE_CORES"), efficiencyCores: int("ORVLET_SIMULATED_EFFICIENCY_CORES"),
      osMajor: int("ORVLET_SIMULATED_OS_MAJOR") ?? ProcessInfo.processInfo.operatingSystemVersion.majorVersion,
      simulated: true)
  }

  private static func sysctlInt(_ name: String) -> Int? {
    var value: Int64 = 0
    var size = MemoryLayout<Int64>.size
    guard sysctlbyname(name, &value, &size, nil, 0) == 0 else { return nil }
    return Int(value)
  }

  private static func sysctlBool(_ name: String) -> Bool {
    var value: Int32 = 0
    var size = MemoryLayout<Int32>.size
    guard sysctlbyname(name, &value, &size, nil, 0) == 0 else { return false }
    return value != 0
  }

  private static func sysctlString(_ name: String) -> String? {
    var size = 0
    guard sysctlbyname(name, nil, &size, nil, 0) == 0, size > 1 else { return nil }
    var buffer = [UInt8](repeating: 0, count: size)
    guard sysctlbyname(name, &buffer, &size, nil, 0) == 0 else { return nil }
    let bytes = buffer.prefix { $0 != 0 }
    let trimmed = String(decoding: bytes, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? nil : trimmed
  }

  /// Parses the Apple GPU generation number from MLX's `applegpu_g17s` architecture string.
  static func parseGPUArchitectureGeneration(_ architecture: String) -> (gen: Int, suffix: Character?)? {
    guard let gIndex = architecture.lastIndex(of: "g") else { return nil }
    let tail = architecture[architecture.index(after: gIndex)...]
    var digits = ""
    var suffix: Character? = nil
    for ch in tail {
      if ch.isNumber && suffix == nil {
        digits.append(ch)
      } else if suffix == nil {
        suffix = ch
      }
    }
    guard let gen = Int(digits) else { return nil }
    return (gen, suffix)
  }

  /// Probes live CPU topology/ISA, Metal 4 / 4.1 GPU capabilities, MLX NAX status, and llama.cpp
  /// Metal 4 tensor API availability on this host Mac.
  static func probeLiveHardwareCapabilities(
    perfLevel0Name: String?,
    perfLevel1Name: String?,
    perfLevel0Cores: Int?,
    perfLevel1Cores: Int?,
    osMajor: Int
  ) -> HardwareCapabilities {
    var superCores = 0
    var performanceClusterCores = 0
    var efficiencyClusterCores = 0
    for (level, label, count) in [(0, perfLevel0Name, perfLevel0Cores), (1, perfLevel1Name, perfLevel1Cores)] {
      guard let count, count > 0 else { continue }
      switch label?.lowercased() {
      case "super": superCores += count
      case "performance": performanceClusterCores += count
      case "efficiency": efficiencyClusterCores += count
      default:
        if level == 0 { performanceClusterCores += count } else { efficiencyClusterCores += count }
      }
    }

    let device = MTLCopyAllDevices().first ?? MTLCreateSystemDefaultDevice()
    let supportsApple10 = device?.supportsFamily(.apple10) ?? false
    let metal4Family = MTLGPUFamily(rawValue: 5002)
    let supportsMetal4 = metal4Family.map { device?.supportsFamily($0) ?? false } ?? false
    let metal41TensorFormats: [String]
    if supportsApple10 && supportsMetal4 && osMajor >= 27 {
      metal41TensorFormats = ["f16", "bf16", "i8", "int4", "int2", "fp4_e2m1", "fp8_e4m3", "fp8_e5m2"]
    } else if supportsApple10 && supportsMetal4 && osMajor >= 26 {
      metal41TensorFormats = ["f16", "bf16", "i8", "int4"]
    } else {
      metal41TensorFormats = []
    }

    let gpuInfo = MLX.GPU.deviceInfo()
    let gpuArchitecture = gpuInfo.architecture
    let env = ProcessInfo.processInfo.environment
    // Mirrors MLX v0.32.4 device.cpp `is_nax_available()`: macOS >= 26.2 and gen >= (arch=='p' ? 18 : 17).
    let mlxNAXActive: Bool = {
      guard #available(macOS 26.2, *), supportsApple10, supportsMetal4 else { return false }
      guard let parsed = parseGPUArchitectureGeneration(gpuArchitecture) else { return false }
      let minGen = parsed.suffix == "p" ? 18 : 17
      return parsed.gen >= minGen
    }()

    var llamaApple10 = false
    var llamaMetal4 = false
    var llamaTensorOps = false
    var llamaDesc = [CChar](repeating: 0, count: 256)
    let llamaMetalAvailable = lab_gguf_metal_capabilities(
      &llamaApple10, &llamaMetal4, &llamaTensorOps, &llamaDesc, llamaDesc.count)

    let tf32Enabled = (env["MLX_ENABLE_TF32"] ?? "1") != "0"

    return HardwareCapabilities(
      perfLevel0Name: perfLevel0Name,
      perfLevel1Name: perfLevel1Name,
      superCores: superCores,
      performanceClusterCores: performanceClusterCores,
      efficiencyClusterCores: efficiencyClusterCores,
      sme: sysctlBool("hw.optional.arm.FEAT_SME"),
      sme2: sysctlBool("hw.optional.arm.FEAT_SME2"),
      sme2p1: sysctlBool("hw.optional.arm.FEAT_SME2p1"),
      smeB16B16: sysctlBool("hw.optional.arm.FEAT_SME_B16B16"),
      smeF16F16: sysctlBool("hw.optional.arm.FEAT_SME_F16F16"),
      smeF64F64: sysctlBool("hw.optional.arm.FEAT_SME_F64F64"),
      smeI16I64: sysctlBool("hw.optional.arm.FEAT_SME_I16I64"),
      smeMaxSVLBytes: sysctlInt("hw.optional.arm.sme_max_svl_b") ?? 0,
      bf16: sysctlBool("hw.optional.arm.FEAT_BF16"),
      fp16: sysctlBool("hw.optional.arm.FEAT_FP16"),
      i8mm: sysctlBool("hw.optional.arm.FEAT_I8MM"),
      dotProd: sysctlBool("hw.optional.arm.FEAT_DotProd"),
      fhm: sysctlBool("hw.optional.arm.FEAT_FHM"),
      lse2: sysctlBool("hw.optional.arm.FEAT_LSE2"),
      wfxt: sysctlBool("hw.optional.arm.FEAT_WFxT"),
      mte4: sysctlBool("hw.optional.arm.FEAT_MTE4"),
      cpuFP8: sysctlBool("hw.optional.arm.FEAT_FP8"),
      smeF8F16: sysctlBool("hw.optional.arm.FEAT_SME_F8F16"),
      smeF8F32: sysctlBool("hw.optional.arm.FEAT_SME_F8F32"),
      smeLUTv2: sysctlBool("hw.optional.arm.FEAT_SME_LUTv2"),
      gpuArchitecture: gpuArchitecture,
      metalDeviceName: device?.name,
      supportsApple10: supportsApple10,
      supportsMetal4: supportsMetal4,
      metal41TensorFormats: metal41TensorFormats,
      mlxNAXActive: mlxNAXActive,
      llamaMetalAvailable: llamaMetalAvailable,
      llamaMetalTensorOps: llamaMetalAvailable && llamaTensorOps,
      tf32Enabled: tf32Enabled,
      maxRecommendedWorkingSetBytes: device?.recommendedMaxWorkingSetSize ?? 0,
      maxBufferLengthBytes: UInt64(device?.maxBufferLength ?? 0)
    )
  }

  /// This Mac, or the simulated profile from the environment (row 3010).
  static let current: ChipProfile = {
    if let simulated = simulated(from: ProcessInfo.processInfo.environment) { return simulated }
    let perf0Cores = sysctlInt("hw.perflevel0.logicalcpu")
    let perf1Cores = sysctlInt("hw.perflevel1.logicalcpu")
    let perf0Name = sysctlString("hw.perflevel0.name")
    let perf1Name = sysctlString("hw.perflevel1.name")
    let osMajor = ProcessInfo.processInfo.operatingSystemVersion.majorVersion
    var profile = make(
      brand: EngineBandwidthEstimate.chipName ?? "",
      gpuCores: EngineBandwidthEstimate.gpuCoreCount,
      memoryBytes: sysctlInt("hw.memsize").map { UInt64($0) },
      performanceCores: perf0Cores,
      efficiencyCores: perf1Cores,
      osMajor: osMajor)
    profile.perfLevel0Name = perf0Name
    profile.perfLevel1Name = perf1Name
    profile.hardwareCapabilities = probeLiveHardwareCapabilities(
      perfLevel0Name: perf0Name,
      perfLevel1Name: perf1Name,
      perfLevel0Cores: perf0Cores,
      perfLevel1Cores: perf1Cores,
      osMajor: osMajor)
    return profile
  }()
}

/// What the engine chooses from a profile, each choice with its reason.
struct ChipPolicy: Equatable, Sendable {
  enum DensePrefill: String, Sendable { case tensorOps, shared }
  enum MatrixUnit: String, Sendable { case amx, sme, none }

  var densePrefill: DensePrefill
  var matrixUnit: MatrixUnit
  var reasons: [String]

  /// `tensorOpsVerified`: a tensor-op kernel exists, is enabled and agreed with the shared path on this chip (row 2185 rule).
  static func `for`(_ profile: ChipProfile, tensorOpsVerified: Bool = false) -> ChipPolicy {
    var reasons: [String] = []
    let prefill: DensePrefill
    if profile.hasGPUTensorOps && tensorOpsVerified {
      prefill = .tensorOps
      reasons.append("\(profile.name): GPU tensor ops verified against the shared path")
    } else {
      prefill = .shared
      reasons.append(profile.hasGPUTensorOps ? "\(profile.name): tensor-op kernels not verified here, shared path" : "\(profile.name): no GPU tensor ops, shared path")
    }
    let unit: MatrixUnit = profile.hasSME ? .sme : profile.hasAMX ? .amx : .none
    if unit != .none { reasons.append("CPU matmuls through Accelerate on \(unit.rawValue.uppercased())") }
    if profile.isMacBookNeo { reasons.append("\(profile.name): MacBook Neo, tuned low-memory defaults") }
    return ChipPolicy(densePrefill: prefill, matrixUnit: unit, reasons: reasons)
  }
}
