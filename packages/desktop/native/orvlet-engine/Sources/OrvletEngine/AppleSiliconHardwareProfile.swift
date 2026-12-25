// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// End-to-end Apple Silicon (M1-M#) hardware-acceleration profile, M5 Max 128 GB flagship UMA
// co-residency budget, heterogeneous accelerator routing, and OrvletEngine environment tuner
// (specs/apple-silicon-hardware-acceleration-m5max.md).

import Darwin
import Foundation
#if canImport(Metal)
import Metal
#endif

public enum AppleSiliconChipGeneration: Sendable, Equatable, Hashable, Codable {
  case m1
  case m2
  case m3
  case m4
  case m5
  case mNext(Int)
  case unknown

  public var generationNumber: Int? {
    switch self {
    case .m1: return 1
    case .m2: return 2
    case .m3: return 3
    case .m4: return 4
    case .m5: return 5
    case .mNext(let n): return n >= 6 ? n : nil
    case .unknown: return nil
    }
  }

  public var identifier: String {
    switch self {
    case .m1: return "m1"
    case .m2: return "m2"
    case .m3: return "m3"
    case .m4: return "m4"
    case .m5: return "m5"
    case .mNext(let n): return n >= 6 ? "m\(n)" : "unknown"
    case .unknown: return "unknown"
    }
  }

  public var displayName: String {
    switch self {
    case .m1: return "M1"
    case .m2: return "M2"
    case .m3: return "M3"
    case .m4: return "M4"
    case .m5: return "M5"
    case .mNext(let n): return n >= 6 ? "M\(n)" : "Unknown"
    case .unknown: return "Unknown"
    }
  }

  public var isAppleSilicon: Bool { generationNumber != nil }
  public var isApple9OrNewer: Bool { (generationNumber ?? 0) >= 3 }
  public var isApple10OrNewer: Bool { (generationNumber ?? 0) >= 5 }

  public init(from decoder: any Decoder) throws {
    let raw = try decoder.singleValueContainer().decode(String.self)
      .trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    switch raw {
    case "m1": self = .m1
    case "m2": self = .m2
    case "m3": self = .m3
    case "m4": self = .m4
    case "m5": self = .m5
    default:
      if raw.hasPrefix("m"), let num = Int(raw.dropFirst()), (6...99).contains(num) {
        self = .mNext(num)
      } else {
        self = .unknown
      }
    }
  }

  public func encode(to encoder: any Encoder) throws {
    var container = encoder.singleValueContainer()
    try container.encode(identifier)
  }
}

public enum AppleSiliconChipTier: String, Sendable, Equatable, Hashable, Codable, CaseIterable {
  case base
  case pro
  case max
  case ultra
  case unknown

  public var displayName: String {
    switch self {
    case .base: return "Base"
    case .pro: return "Pro"
    case .max: return "Max"
    case .ultra: return "Ultra"
    case .unknown: return "Unknown"
    }
  }
}

public enum AppleSiliconMemoryTier: String, Sendable, Equatable, Hashable, Codable, CaseIterable {
  case gb16
  case gb24
  case gb32_36 = "gb32-36"
  case gb48_64 = "gb48-64"
  case gb96
  case gb128
  case gb192Plus = "gb192-plus"
}

public struct AppleSiliconAcceleratorRouting: Sendable, Equatable, Codable {
  public enum PrimaryGPUBackend: String, Sendable, Equatable, Codable {
    case metal4NAX = "metal4-nax"
    case metal4 = "metal4"
    case metal3 = "metal3"
    case cpu = "cpu"
  }

  public enum ANEComputeUnit: String, Sendable, Equatable, Codable {
    case cpuAndNeuralEngine
    case disabled
  }

  public enum CPUMatrixUnit: String, Sendable, Equatable, Codable {
    case sme2
    case sme
    case amx
    case none
  }

  public enum QoSClass: String, Sendable, Equatable, Codable {
    case userInteractive
    case utility
  }

  public let primaryLLMBackend: PrimaryGPUBackend
  public let aneComputeUnit: ANEComputeUnit
  public let aneOffloadEnabled: Bool
  public let cpuMatrixUnit: CPUMatrixUnit
  public let accelerateCPUEnabled: Bool
  public let videoToolboxDecodeEnabled: Bool
  public let proResHardwareDecodeSupported: Bool
  public let interactiveStreamQoS: QoSClass
  public let backgroundIndexingQoS: QoSClass

  public init(
    primaryLLMBackend: PrimaryGPUBackend,
    aneComputeUnit: ANEComputeUnit,
    aneOffloadEnabled: Bool,
    cpuMatrixUnit: CPUMatrixUnit,
    accelerateCPUEnabled: Bool,
    videoToolboxDecodeEnabled: Bool,
    proResHardwareDecodeSupported: Bool,
    interactiveStreamQoS: QoSClass,
    backgroundIndexingQoS: QoSClass
  ) {
    self.primaryLLMBackend = primaryLLMBackend
    self.aneComputeUnit = aneComputeUnit
    self.aneOffloadEnabled = aneOffloadEnabled
    self.cpuMatrixUnit = cpuMatrixUnit
    self.accelerateCPUEnabled = accelerateCPUEnabled
    self.videoToolboxDecodeEnabled = videoToolboxDecodeEnabled
    self.proResHardwareDecodeSupported = proResHardwareDecodeSupported
    self.interactiveStreamQoS = interactiveStreamQoS
    self.backgroundIndexingQoS = backgroundIndexingQoS
  }
}

public struct AppleSiliconHardwareProfile: Sendable, Equatable, Codable {
  public static let gib: UInt64 = 1 << 30

  public static let metalIOEnvKey = "ORVLET_ENGINE_METAL_IO"
  public static let residencyRefreshEnvKey = "MLX_METAL_RESIDENCY_REFRESH_INTERVAL_MS"
  public static let prefillChunkSizeEnvKey = "ORVLET_ENGINE_PREFILL_CHUNK_SIZE"
  public static let specMaxDraftTokensEnvKey = "ORVLET_ENGINE_SPEC_MAX_DRAFT_TOKENS"
  public static let keepCacheInRAMEnvKey = "ORVLET_ENGINE_KEEP_CACHE_IN_RAM"
  public static let aneOffloadEnvKey = "ORVLET_ENGINE_ANE_OFFLOAD"
  public static let wiredLimitBytesEnvKey = "ORVLET_ENGINE_WIRED_LIMIT_BYTES"
  public static let allowFM101MixedSharedExpertEnvKey = "ORVLET_ENGINE_ALLOW_FM101_MIXED_SHARED_EXPERT"

  public let brandString: String
  public let generation: AppleSiliconChipGeneration
  public let tier: AppleSiliconChipTier
  public let memoryTier: AppleSiliconMemoryTier
  public let physicalMemoryBytes: UInt64
  public let safeWorkingSetCeilingBytes: UInt64
  public let reservedSystemBytes: UInt64
  public let primaryModelSlotBytes: UInt64
  public let pinnedSidecarSlotBytes: UInt64
  public let warmPrefixCacheBytes: UInt64
  public let metalScratchReserveBytes: UInt64
  public let supportsApple10: Bool
  public let supportsMetal4: Bool
  public let supportsApple10NAX: Bool
  public let supportsMoE8EFastPath: Bool
  public let requiresFrozenQ4SharedExpertForMoE8E: Bool
  public let preferMetalIOByDefault: Bool
  public let keepCacheInRAM: Bool
  public let prefillChunkSize: Int
  public let speculativeDraftDefaultTokens: Int
  public let speculativeDraftMaxTokens: Int
  public let residencyRefreshIntervalMs: Int
  public let gpuCoreCount: Int?
  public let pCoreCount: Int?
  public let eCoreCount: Int?
  public let isM5Max128GBFlagship: Bool
  public let routing: AppleSiliconAcceleratorRouting

  /// Hardware default for `MTLIOCommandQueue` file-to-GPU DMA on this Mac (true on Apple9+ / M3+).
  public static var defaultPreferMetalIO: Bool {
    detectCurrent().preferMetalIOByDefault
  }

  /// Resolves `ORVLET_ENGINE_METAL_IO` preserving explicit `"0"` / `"1"` overrides and defaulting to
  /// `defaultPreferMetalIO` when unset or blank. Pure CPU.
  public static func resolvePreferMetalIO(
    environment: [String: String] = ProcessInfo.processInfo.environment,
    defaultPreferMetalIO: Bool = Self.defaultPreferMetalIO
  ) -> Bool {
    guard let raw = environment[metalIOEnvKey]?.trimmingCharacters(in: .whitespacesAndNewlines),
      !raw.isEmpty
    else {
      return defaultPreferMetalIO
    }
    if raw == "1" { return true }
    if raw == "0" { return false }
    return false
  }

  /// Parses an Apple Silicon brand string (`"Apple M1"` ... `"Apple M6 Max"`) without touching host I/O.
  public static func parseBrandString(
    _ brandString: String
  ) -> (generation: AppleSiliconChipGeneration, tier: AppleSiliconChipTier) {
    var cleaned = brandString.trimmingCharacters(in: .whitespacesAndNewlines)
    if let parenStart = cleaned.firstIndex(of: "("), cleaned.hasSuffix(")") {
      cleaned = cleaned[..<parenStart].trimmingCharacters(in: .whitespacesAndNewlines)
    }
    let words = cleaned.split(whereSeparator: \.isWhitespace).map(String.init)
    guard !words.isEmpty else { return (.unknown, .unknown) }

    let hasApplePrefix = words[0].caseInsensitiveCompare("Apple") == .orderedSame
    let chipWord: String
    let restWords: [String]
    if hasApplePrefix {
      guard words.count >= 2 else { return (.unknown, .unknown) }
      chipWord = words[1]
      restWords = Array(words.dropFirst(2))
    } else if words.count <= 2 {
      chipWord = words[0]
      restWords = Array(words.dropFirst(1))
    } else {
      return (.unknown, .unknown)
    }

    guard let firstChar = chipWord.first, (firstChar == "M" || firstChar == "m") else {
      return (.unknown, .unknown)
    }
    let digits = chipWord.dropFirst()
    guard !digits.isEmpty, digits.first != "0", digits.allSatisfy(\.isASCII), digits.allSatisfy(\.isNumber),
      let genNum = Int(digits), (1...99).contains(genNum)
    else {
      return (.unknown, .unknown)
    }

    let generation: AppleSiliconChipGeneration
    switch genNum {
    case 1: generation = .m1
    case 2: generation = .m2
    case 3: generation = .m3
    case 4: generation = .m4
    case 5: generation = .m5
    default: generation = .mNext(genNum)
    }

    if restWords.isEmpty {
      return (generation, .base)
    }
    if restWords.count == 1 {
      switch restWords[0].lowercased() {
      case "base": return (generation, .base)
      case "pro": return (generation, .pro)
      case "max": return (generation, .max)
      case "ultra": return (generation, .ultra)
      default:
        return hasApplePrefix ? (generation, .unknown) : (.unknown, .unknown)
      }
    }
    return hasApplePrefix ? (generation, .unknown) : (.unknown, .unknown)
  }

  public static func classifyMemoryTier(physicalMemoryBytes: UInt64) -> AppleSiliconMemoryTier {
    if physicalMemoryBytes <= 20 * gib { return .gb16 }
    if physicalMemoryBytes <= 28 * gib { return .gb24 }
    if physicalMemoryBytes <= 42 * gib { return .gb32_36 }
    if physicalMemoryBytes <= 80 * gib { return .gb48_64 }
    if physicalMemoryBytes <= 112 * gib { return .gb96 }
    if physicalMemoryBytes <= 160 * gib { return .gb128 }
    return .gb192Plus
  }

  /// Pure deterministic resolver across M1-M# and UMA sizes (0% GPU, 0 host I/O).
  public static func parse(
    brandString: String,
    physicalMemoryBytes: UInt64,
    recommendedWorkingSetBytes: UInt64? = nil,
    supportsApple10: Bool = false,
    supportsMetal4: Bool = false,
    gpuCoreCount: Int? = nil,
    pCoreCount: Int? = nil,
    eCoreCount: Int? = nil
  ) -> AppleSiliconHardwareProfile {
    let normalizedBrand = brandString.trimmingCharacters(in: .whitespacesAndNewlines)
    let (generation, tier) = parseBrandString(normalizedBrand)
    let memoryTier = classifyMemoryTier(physicalMemoryBytes: physicalMemoryBytes)
    let isApple = generation.isAppleSilicon

    // 75% UMA ceiling avoids overflows via `(bytes / 4) * 3 + ((bytes % 4) * 3) / 4`.
    let nominalCeiling = (physicalMemoryBytes / 4) * 3 + ((physicalMemoryBytes % 4) * 3) / 4
    let safeCeiling: UInt64
    if let recommended = recommendedWorkingSetBytes, recommended > 0 {
      safeCeiling = min(nominalCeiling, recommended)
    } else {
      safeCeiling = nominalCeiling
    }
    let reservedSystem = physicalMemoryBytes >= safeCeiling ? (physicalMemoryBytes - safeCeiling) : 0

    let (targetSidecar, targetCache, targetScratch): (UInt64, UInt64, UInt64)
    switch memoryTier {
    case .gb16:
      targetSidecar = 0
      targetCache = 0
      targetScratch = 1 * gib
    case .gb24:
      targetSidecar = 2 * gib
      targetCache = 2 * gib
      targetScratch = 1 * gib
    case .gb32_36:
      targetSidecar = 3 * gib
      targetCache = safeCeiling >= 27 * gib ? 4 * gib : 3 * gib
      targetScratch = 2 * gib
    case .gb48_64:
      targetSidecar = 4 * gib
      targetCache = safeCeiling >= 44 * gib ? 8 * gib : 4 * gib
      targetScratch = 2 * gib
    case .gb96:
      targetSidecar = 4 * gib
      targetCache = 12 * gib
      targetScratch = 4 * gib
    case .gb128:
      targetSidecar = 4 * gib
      targetCache = 16 * gib
      targetScratch = 4 * gib
    case .gb192Plus:
      targetSidecar = 4 * gib
      targetCache = safeCeiling >= 180 * gib ? 32 * gib : 24 * gib
      targetScratch = safeCeiling >= 180 * gib ? 8 * gib : 4 * gib
    }

    let fixedNonPrimary = targetSidecar + targetCache + targetScratch
    let primarySlot: UInt64
    let sidecarSlot: UInt64
    let prefixCache: UInt64
    let scratchReserve: UInt64
    if isApple, safeCeiling >= fixedNonPrimary + 1 * gib {
      sidecarSlot = targetSidecar
      prefixCache = targetCache
      scratchReserve = targetScratch
      primarySlot = safeCeiling - fixedNonPrimary
    } else {
      scratchReserve = min(1 * gib, safeCeiling / 8)
      sidecarSlot = 0
      prefixCache = 0
      primarySlot = safeCeiling >= scratchReserve ? (safeCeiling - scratchReserve) : 0
    }

    let effectiveApple10 = isApple && generation.isApple10OrNewer && supportsApple10
    let effectiveMetal4 = isApple && generation.isApple9OrNewer && supportsMetal4
    let apple10NAX = effectiveApple10 && effectiveMetal4
    let moe8eFastPath = apple10NAX
    let frozenQ4SharedGuard = isApple && generation.isApple10OrNewer
    let preferMetalIO = isApple && generation.isApple9OrNewer
    let keepCacheInRAM = isApple && prefixCache > 0

    let prefillChunk: Int = (isApple && physicalMemoryBytes >= 28 * gib) ? 1024 : 512
    let (draftDefault, draftMax) = resolveSpeculativeDraftCaps(
      generation: generation,
      tier: tier,
      memoryTier: memoryTier
    )

    let primaryBackend: AppleSiliconAcceleratorRouting.PrimaryGPUBackend
    if !isApple {
      primaryBackend = .cpu
    } else if apple10NAX {
      primaryBackend = .metal4NAX
    } else if effectiveMetal4 {
      primaryBackend = .metal4
    } else {
      primaryBackend = .metal3
    }

    let matrixUnit: AppleSiliconAcceleratorRouting.CPUMatrixUnit
    switch generation {
    case .m1, .m2, .m3: matrixUnit = .amx
    case .m4: matrixUnit = .sme
    case .m5, .mNext: matrixUnit = .sme2
    case .unknown: matrixUnit = .none
    }

    let proResSupported: Bool
    switch generation {
    case .unknown:
      proResSupported = false
    case .m1:
      proResSupported = (tier == .pro || tier == .max || tier == .ultra)
    case .m2, .m3, .m4, .m5, .mNext:
      proResSupported = true
    }

    let routing = AppleSiliconAcceleratorRouting(
      primaryLLMBackend: primaryBackend,
      aneComputeUnit: isApple ? .cpuAndNeuralEngine : .disabled,
      aneOffloadEnabled: isApple,
      cpuMatrixUnit: matrixUnit,
      accelerateCPUEnabled: isApple,
      videoToolboxDecodeEnabled: isApple,
      proResHardwareDecodeSupported: proResSupported,
      interactiveStreamQoS: .userInteractive,
      backgroundIndexingQoS: .utility
    )

    let flagshipM5Max128 = (generation == .m5 && tier == .max && memoryTier == .gb128)

    return AppleSiliconHardwareProfile(
      brandString: normalizedBrand,
      generation: generation,
      tier: tier,
      memoryTier: memoryTier,
      physicalMemoryBytes: physicalMemoryBytes,
      safeWorkingSetCeilingBytes: safeCeiling,
      reservedSystemBytes: reservedSystem,
      primaryModelSlotBytes: primarySlot,
      pinnedSidecarSlotBytes: sidecarSlot,
      warmPrefixCacheBytes: prefixCache,
      metalScratchReserveBytes: scratchReserve,
      supportsApple10: effectiveApple10,
      supportsMetal4: effectiveMetal4,
      supportsApple10NAX: apple10NAX,
      supportsMoE8EFastPath: moe8eFastPath,
      requiresFrozenQ4SharedExpertForMoE8E: frozenQ4SharedGuard,
      preferMetalIOByDefault: preferMetalIO,
      keepCacheInRAM: keepCacheInRAM,
      prefillChunkSize: prefillChunk,
      speculativeDraftDefaultTokens: draftDefault,
      speculativeDraftMaxTokens: draftMax,
      residencyRefreshIntervalMs: 1000,
      gpuCoreCount: gpuCoreCount.flatMap { $0 > 0 ? $0 : nil },
      pCoreCount: pCoreCount.flatMap { $0 >= 0 ? $0 : nil },
      eCoreCount: eCoreCount.flatMap { $0 >= 0 ? $0 : nil },
      isM5Max128GBFlagship: flagshipM5Max128,
      routing: routing
    )
  }

  /// Live read-only host hardware detection (sysctl + ProcessInfo + lightweight Metal capability flags,
  /// strictly 0% GPU shader/buffer execution and compatible with `.macOS(.v15)`).
  public static func detectCurrent() -> AppleSiliconHardwareProfile {
    let brand = sysctlString("machdep.cpu.brand_string") ?? ""
    let physicalMemory = ProcessInfo.processInfo.physicalMemory
    let pCores = sysctlInt("hw.perflevel0.physicalcpu")
    let eCores = sysctlInt("hw.perflevel1.physicalcpu")
    let gpuCores = EngineBandwidthEstimate.gpuCoreCount

    var recommendedWorkingSet: UInt64? = nil
    var supportsApple10 = false
    var supportsMetal4 = false
    #if canImport(Metal)
    if let device = MTLCreateSystemDefaultDevice() {
      let maxWS = device.recommendedMaxWorkingSetSize
      if maxWS > 0 { recommendedWorkingSet = maxWS }
      supportsApple10 = device.supportsFamily(.apple10)
      if #available(macOS 26.0, *) {
        supportsMetal4 = device.supportsFamily(.metal4)
      }
    }
    #endif

    return parse(
      brandString: brand,
      physicalMemoryBytes: physicalMemory,
      recommendedWorkingSetBytes: recommendedWorkingSet,
      supportsApple10: supportsApple10,
      supportsMetal4: supportsMetal4,
      gpuCoreCount: gpuCores,
      pCoreCount: pCores,
      eCoreCount: eCores
    )
  }

  /// Synthesizes recommended `OrvletEngine` environment defaults, honoring non-empty caller overrides.
  public func recommendedEngineEnvironment(
    preserving existingEnvironment: [String: String] = [:]
  ) -> [String: String] {
    let defaults: [String: String] = [
      Self.metalIOEnvKey: preferMetalIOByDefault ? "1" : "0",
      Self.residencyRefreshEnvKey: String(residencyRefreshIntervalMs),
      Self.prefillChunkSizeEnvKey: String(prefillChunkSize),
      Self.specMaxDraftTokensEnvKey: String(speculativeDraftMaxTokens),
      Self.keepCacheInRAMEnvKey: keepCacheInRAM ? "1" : "0",
      Self.aneOffloadEnvKey: routing.aneOffloadEnabled ? "1" : "0",
      Self.wiredLimitBytesEnvKey: String(safeWorkingSetCeilingBytes),
    ]
    var merged = defaults
    for key in defaults.keys {
      if let override = existingEnvironment[key]?.trimmingCharacters(in: .whitespacesAndNewlines),
        !override.isEmpty
      {
        merged[key] = override
      }
    }
    return merged
  }

  /// Clamps a requested speculative draft token count against the FM #56 QMV cliff cap.
  public func clampSpeculativeDraftTokens(_ requested: Int?) -> Int {
    guard let requested else { return speculativeDraftDefaultTokens }
    if requested <= 0 { return 0 }
    return min(requested, speculativeDraftMaxTokens)
  }

  /// Evaluates FM #101: Apple10 `moe8e`/`moe4` fast path requires both routed and `shared_expert`
  /// weights to stay frozen at 4-bit (`Q4`), refusing `Q8`/`BF16` shared-expert promotions.
  public func isMoE8EFastPathPreserved(routedBits: Int, sharedExpertBits: Int) -> Bool {
    supportsMoE8EFastPath && routedBits == 4 && sharedExpertBits == 4
  }

  /// Load-time FM #101 enforcement: on Apple10+ hardware with `moe8e` fast-path support, refuses
  /// checkpoints that mix Q4 routed experts with non-Q4 (Q8/BF16) `shared_expert` weights unless
  /// `ORVLET_ENGINE_ALLOW_FM101_MIXED_SHARED_EXPERT=1` is explicitly set.
  func validateMoE8ELoadCompatibility(
    routedBits: Int,
    sharedExpertBits: Int,
    environment: [String: String] = ProcessInfo.processInfo.environment
  ) throws {
    guard supportsMoE8EFastPath, routedBits == 4, sharedExpertBits != 4 else { return }
    let override = environment[Self.allowFM101MixedSharedExpertEnvKey]?
      .trimmingCharacters(in: .whitespacesAndNewlines)
    if override == "1" { return }
    throw CoreFailure(
      code: "invalid_model",
      message: "FM #101: Apple10 moe8e/moe4 fast path requires shared_expert weights to stay frozen at 4-bit alongside 4-bit routed experts (got \(sharedExpertBits)-bit shared_expert, which downgrades all MoE layers off moe8e for -20% decode tok/s). Re-quantize uniformly at Q4 or set \(Self.allowFM101MixedSharedExpertEnvKey)=1 to override."
    )
  }

  /// Resolves the effective wired-memory ceiling in bytes: explicit hello/configure option wins,
  /// followed by `ORVLET_ENGINE_WIRED_LIMIT_BYTES`, followed by `safeWorkingSetCeilingBytes` (75% UMA).
  public func resolvedWiredLimitBytes(
    explicitOptionBytes: Int?,
    environment: [String: String] = ProcessInfo.processInfo.environment
  ) -> Int? {
    if let explicitOptionBytes { return explicitOptionBytes }
    if let raw = environment[Self.wiredLimitBytesEnvKey]?.trimmingCharacters(in: .whitespacesAndNewlines),
      let parsed = Int(raw), parsed > 0 {
      return parsed
    }
    guard generation.isAppleSilicon, safeWorkingSetCeilingBytes > 0,
      safeWorkingSetCeilingBytes <= UInt64(Int.max) else {
      return nil
    }
    return Int(safeWorkingSetCeilingBytes)
  }

  /// Applies recommended environment defaults for any unset keys without overwriting caller overrides.
  @discardableResult
  public func applyRecommendedEnvironmentIfUnset() -> [String: String] {
    let resolved = recommendedEngineEnvironment(preserving: ProcessInfo.processInfo.environment)
    for (key, value) in resolved {
      if getenv(key) == nil {
        _ = setenv(key, value, 0)
      }
    }
    return resolved
  }

  public var summaryDescription: String {
    let totalGiB = physicalMemoryBytes / Self.gib
    guard generation.isAppleSilicon else {
      return "\(brandString.isEmpty ? "Unknown CPU" : brandString) (\(totalGiB) GB): CPU fallback profile."
    }
    let ceilingGiB = safeWorkingSetCeilingBytes / Self.gib
    let primaryGiB = primaryModelSlotBytes / Self.gib
    let sidecarGiB = pinnedSidecarSlotBytes / Self.gib
    let cacheGiB = warmPrefixCacheBytes / Self.gib
    let label = isM5Max128GBFlagship ? "\(brandString) (128 GB Flagship UMA)" : "\(brandString) (\(totalGiB) GB UMA)"
    return "\(label): \(ceilingGiB) GB Metal ceiling (\(primaryGiB) GB primary, \(sidecarGiB) GB FIM sidecar, \(cacheGiB) GB RAM prefix cache); GPU=\(routing.primaryLLMBackend.rawValue), MetalIO=\(preferMetalIOByDefault ? "on" : "off"), ANE=\(routing.aneComputeUnit.rawValue), CPU=\(routing.cpuMatrixUnit.rawValue)."
  }

  private static func resolveSpeculativeDraftCaps(
    generation: AppleSiliconChipGeneration,
    tier: AppleSiliconChipTier,
    memoryTier: AppleSiliconMemoryTier
  ) -> (defaultTokens: Int, maxTokens: Int) {
    guard generation.isAppleSilicon else { return (0, 0) }
    let isMaxOrUltra = (tier == .max || tier == .ultra)
    if generation.isApple10OrNewer {
      if memoryTier == .gb16 { return (4, 8) }
      if isMaxOrUltra && memoryTier != .gb24 && memoryTier != .gb32_36 {
        // FM #56 M5 Max / Ultra / M6+ QMV T=1..16 cliff regime: default 6, hard cap 12.
        return (6, 12)
      }
      return (5, 10)
    }
    if generation.isApple9OrNewer {
      if memoryTier == .gb16 { return (4, 6) }
      return isMaxOrUltra ? (5, 8) : (4, 8)
    }
    // M1 / M2 (Apple7 / Apple8)
    if isMaxOrUltra && memoryTier != .gb16 && memoryTier != .gb24 {
      return (4, 8)
    }
    return (4, 6)
  }

  private static func sysctlInt(_ name: String) -> Int? {
    var value: Int64 = 0
    var size = MemoryLayout<Int64>.size
    guard sysctlbyname(name, &value, &size, nil, 0) == 0 else { return nil }
    return Int(value)
  }

  private static func sysctlString(_ name: String) -> String? {
    var size = 0
    guard sysctlbyname(name, nil, &size, nil, 0) == 0, size > 1 else { return nil }
    var buffer = [UInt8](repeating: 0, count: size)
    guard sysctlbyname(name, &buffer, &size, nil, 0) == 0 else { return nil }
    let trimmed = String(decoding: buffer.prefix { $0 != 0 }, as: UTF8.self)
      .trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? nil : trimmed
  }
}
